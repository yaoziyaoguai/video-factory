import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type {
  MediaContent,
  RenderParameters,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  aggregateExplicitCutConstraints,
  extractMessageCutConstraints,
  validateExplicitCutConstraintsForRenderOp,
} from "../src/server/agent/cut-point-constraints.js";
import { auditMixedCutSelection } from "../src/server/agent/director/shot-selection.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { aggregateTurnRenderInstructionFacts, buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import {
  hasUserExplicitCutPoints,
  userForbidsAutoWindowAdjust,
  wantsNarratedAutoPolish,
} from "../src/server/agent/mixed-cut-planner.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { snapshotFor } from "../src/server/agent/production-store.js";
import {
  inspectDecodedFinalCut,
  resolveDeliveryQcConstraints,
  validateQcPatchRequest,
} from "../src/server/agent/qc/delivery-qc.js";
import { newAgentId } from "../src/server/agent/util.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);

const DELEGATION_LOCK_TEXT = "全权委托你剪成完整成片并交付，第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。";
const ORAL_SCRIPT_MULTILINE =
  "全权委托你自动精剪成完整成片并配音。\n\n口播稿：\n大家好，下面演示剪辑规则：第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗，锁定 00:05-00:08，第 1 镜不要动。";
const ORAL_SCRIPT_QUOTED =
  "全权委托你自动精剪成完整成片并配音，口播稿是“第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗”。";
const ORAL_SCRIPT_INLINE =
  "全权委托你自动精剪成完整成片并配音。口播稿：第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。";
const REAL_INSTRUCTION_PLUS_ORAL_SCRIPT =
  "口播稿：“欢迎来到展厅”，第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗，请剪成完整成片。";

async function synthesizeSilentVideo(
  outFile: string,
  options: { durationSec: number; fps: number; width: number; height: number; filter: string },
): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `${options.filter}=s=${options.width}x${options.height}:r=${options.fps}:d=${options.durationSec.toFixed(3)}`,
    "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    outFile,
  ]);
}

async function synthesizeBlackLeadSilentVideo(outFile: string): Promise<void> {
  // 0..2.5s 纯黑 + 2.5..6.0s 亮色画面 + 6.0..8.0s 纯黑（总 8s）：
  // 严格取源 2.0..6.0s 拼接亮色第 2 段（0..4s）时，成片 0.2s 应为黑（<25）、0.8s 应转亮（>60，证实 0.5s 边界）、
  // 3.7s 仍亮、4.3s 进第 2 段仍亮（未滑入源 6.0..8.0s 黑尾）。
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=black:s=640x360:r=24:d=2.5",
    "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=3.5",
    "-f", "lavfi", "-i", "color=c=black:s=640x360:r=24:d=2.0",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-an",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    outFile,
  ]);
}

async function decodeMeanLumaAtSec(videoPath: string, sec: number): Promise<number> {
  const { stdout } = await runExec("ffmpeg", [
    "-nostdin", "-v", "error",
    "-ss", sec.toFixed(3),
    "-i", videoPath,
    "-frames:v", "1",
    "-vf", "scale=32:18,format=gray",
    "-f", "rawvideo", "pipe:1",
  ], { encoding: "buffer" });
  assert.ok(stdout.length >= 32 * 18, `解码 t=${sec}s 灰度帧字节不足（${stdout.length}）`);
  let sum = 0;
  for (let i = 0; i < 32 * 18; i++) sum += stdout[i]!;
  return sum / (32 * 18);
}

async function synthesizeImagePng(outFile: string, width = 640, height = 360, color = "0x224466"): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${width}x${height}:d=0.1`,
    "-frames:v", "1", outFile,
  ]);
}

async function registerLocalMedia(
  runtime: Awaited<ReturnType<typeof buildLocalRuntime>>,
  owner: string,
  conversationId: string,
  workId: string | null,
  filePath: string,
  options: { title: string; kind: "video" | "audio" | "image"; mimeType: "video/mp4" | "audio/mpeg" | "image/png"; durationMs: number | null },
) {
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-22T05:00:00.000Z";
  const prepared = await blobs.prepareFile(filePath);
  const blob = blobs.withRegistration(owner, conversationId, register =>
    register(prepared, options.mimeType, options.durationMs),
  );
  const artifactId = newAgentId("art");
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,NULL,0,?,?,?)`,
  ).run(artifactId, conversationId, owner, options.title, options.kind, workId, nextSeq(db, "artifacts", conversationId), now, now);
  const art = getArtifactRow(db, owner, artifactId)!;
  const content: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType: options.mimeType,
    durationMs: options.durationMs,
  };
  const rev = insertRevision(db, now, art, null, { title: options.title, kind: options.kind, content }, null, "user_upload");
  return {
    artifactId,
    revisionId: rev.id,
    digest: rev.digest,
    blobId: blob.id,
    blobDigest: blob.digest,
    ref: { kind: "artifact_revision" as const, artifactId, revisionId: rev.id, digest: rev.digest },
  };
}

function createRunningTurn(
  runtime: Awaited<ReturnType<typeof buildLocalRuntime>>,
  owner: string,
  conversationId: string,
  text: string,
) {
  const db = runtime.database;
  const now = "2026-12-22T05:00:00.000Z";
  const messageId = newAgentId("msg");
  const requestId = newAgentId("req");
  insertMessage(db, now, {
    id: messageId,
    conversationId,
    ownerId: owner,
    requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text,
    target: null,
    references: emptyReferences(),
    createdSeq: nextSeq(db, "messages", conversationId),
  });
  insertQueuedRequest(db, now, {
    id: requestId,
    conversationId,
    ownerId: owner,
    commandId: newAgentId("cmd"),
    text,
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, conversationId),
    messageId,
  });
  db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1, updated_at = ? WHERE id = ?").run(now, requestId);
  const ctx = {
    actorId: owner,
    conversationId,
    requestId,
    actionSourceMessageId: messageId,
    toolCallId: newAgentId("tc"),
    executionEpoch: 1,
    target: null,
  } as unknown as RequestContext;
  return { ctx, requestId, messageId };
}

function appendSteerMessage(
  runtime: Awaited<ReturnType<typeof buildLocalRuntime>>,
  owner: string,
  conversationId: string,
  requestId: string,
  text: string,
): string {
  const db = runtime.database;
  const now = "2026-12-22T05:01:00.000Z";
  const steerId = newAgentId("msg");
  insertMessage(db, now, {
    id: steerId,
    conversationId,
    ownerId: owner,
    requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text,
    target: null,
    references: emptyReferences(),
    createdSeq: nextSeq(db, "messages", conversationId),
  });
  return steerId;
}

test("1) 纯语义边界：真实委托/占位/口播稿区分，锁点与禁自动调窗分离，不吞掉真实指令，未消费新插话仅收窄不授权", () => {
  assert.equal(hasUserExplicitCutPoints(DELEGATION_LOCK_TEXT), true, "真实委托必须识别显式切点");
  assert.equal(userForbidsAutoWindowAdjust(DELEGATION_LOCK_TEXT), true, "真实委托必须识别禁止自动调窗");
  assert.equal(hasUserExplicitCutPoints("按原目标"), false, "占位文本“按原目标”不是用户切点");
  assert.equal(userForbidsAutoWindowAdjust("按原目标"), false, "占位文本“按原目标”不触发禁自动调窗");

  // 反例：相同字句只在口播稿（多行/引号/单行无引号）中出现时，不得触发锁点或禁自动调窗
  assert.equal(hasUserExplicitCutPoints(ORAL_SCRIPT_MULTILINE), false, "多行口播稿内同句不得误锁");
  assert.equal(userForbidsAutoWindowAdjust(ORAL_SCRIPT_MULTILINE), false, "多行口播稿内同句不得误禁自动调窗");
  assert.equal(wantsNarratedAutoPolish(ORAL_SCRIPT_MULTILINE), true, "口播稿内字句不得误杀真实自动精剪委托");

  assert.equal(hasUserExplicitCutPoints(ORAL_SCRIPT_QUOTED), false, "引号内口播词不得误锁");
  assert.equal(userForbidsAutoWindowAdjust(ORAL_SCRIPT_QUOTED), false, "引号内口播词不得误禁自动调窗");

  assert.equal(hasUserExplicitCutPoints(ORAL_SCRIPT_INLINE), false, "单行无引号口播稿内同句不得误锁");
  assert.equal(userForbidsAutoWindowAdjust(ORAL_SCRIPT_INLINE), false, "单行无引号口播稿内同句不得误禁自动调窗");

  // 正例：引用口播词后紧跟真实指令时，真实指令绝不可被吞掉
  assert.equal(hasUserExplicitCutPoints(REAL_INSTRUCTION_PLUS_ORAL_SCRIPT), true, "引号口播后的真实锁点指令不得被吞");
  assert.equal(userForbidsAutoWindowAdjust(REAL_INSTRUCTION_PLUS_ORAL_SCRIPT), true, "引号口播后的真实不自动调窗指令不得被吞");

  // 锁点与禁止自动调窗分离：仅禁止自动调窗不等于锁点；仅锁第 1 段不等于禁止自动调窗
  assert.equal(hasUserExplicitCutPoints("不自动调窗，请直接拼接"), false, "仅不自动调窗不等于显式切点锁");
  assert.equal(userForbidsAutoWindowAdjust("不自动调窗，请直接拼接"), true, "“不自动调窗”必须命中禁止自动调窗");
  assert.equal(hasUserExplicitCutPoints("第 1 段严格取 0:02 至 0:06，其余镜头请自动精剪"), true);
  assert.equal(userForbidsAutoWindowAdjust("第 1 段严格取 0:02 至 0:06，其余镜头请自动精剪"), false);

  // 未消费新插话只能收窄，绝不放权或解锁
  const row = (text: string) => ({ text, instruction_facts_json: JSON.stringify(buildInstructionFacts(text)) });
  const narrowed = aggregateTurnRenderInstructionFacts(
    [row("全权委托你自动精剪成完整成片。")],
    [row("第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。")],
  );
  assert.equal(narrowed.cutConstraints.hasExplicitCutPoints, true, "未消费新插话必须收窄：加上第 1 段锁点");
  assert.equal(narrowed.cutConstraints.forbidsAutoWindow, true, "未消费新插话必须收窄：加上禁自动调窗");
  assert.deepEqual(narrowed.cutConstraints.lockedShotIndices, [1]);

  const noGrant = aggregateTurnRenderInstructionFacts(
    [row("先只做草稿，第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。")],
    [row("全权委托你自动精剪成完整成片，第 1 段不用锁了。")],
  );
  assert.equal(noGrant.delegatedFullFilm, false, "未消费新插话不得新授全片委托");
  assert.equal(noGrant.cutConstraints.hasExplicitCutPoints, true, "未消费新插话不得解除既有锁点");
  assert.equal(noGrant.cutConstraints.forbidsAutoWindow, true, "未消费新插话不得解除禁自动调窗");

  // 否定绝不得转成正向硬锁，且绝不吞掉其他段的肯定锁
  const neg1 = extractMessageCutConstraints("第1段不要取0:02至0:06，按情节自由剪");
  assert.equal(neg1.hasExplicitCutPoints, false, "“第1段不要取0:02至0:06”不得生成正向硬锁");
  assert.deepEqual(neg1.shotLocks, []);
  assert.deepEqual(neg1.lockedShotIndices, []);

  const neg2 = extractMessageCutConstraints("不按第1段取0:02至0:06");
  assert.equal(neg2.hasExplicitCutPoints, false, "“不按第1段取0:02至0:06”不得生成正向硬锁");
  assert.deepEqual(neg2.shotLocks, []);

  const negThenPos = extractMessageCutConstraints("第1段不要取0:02至0:06，第2段严格取0:01至0:04");
  assert.deepEqual(negThenPos.lockedShotIndices, [2], "否定第1段时不得吞掉第2段的肯定锁");
  assert.equal(negThenPos.shotLocks.length, 1);
  assert.equal(negThenPos.shotLocks[0]!.shotIndex, 2);
  assert.equal(negThenPos.shotLocks[0]!.sourceStartMs, 1000);
  assert.equal(negThenPos.shotLocks[0]!.sourceEndMs, 4000);

  // 同段冲突无明示更正：单条内与多条已消费间均不得静默让最后值胜
  const singleConflict = extractMessageCutConstraints("第 1 段严格取 0:02 至 0:06，第 1 段严格取 0:03 至 0:07");
  assert.ok(singleConflict.invalidCutSpecs.length > 0, "单条消息内无明示更正的同段冲突必须记为冲突拒单");

  const multiConflict = aggregateExplicitCutConstraints([
    "第 1 段严格取 0:02 至 0:06",
    "第 1 段严格取 0:03 至 0:07",
  ]);
  assert.ok(multiConflict.invalidCutSpecs.length > 0, "多条消息间无明示更正的同段冲突不得静默采用后值");

  const multiExplicitFix = aggregateExplicitCutConstraints([
    "第 1 段严格取 0:02 至 0:06",
    "改一下，第 1 段改为 0:03 至 0:07",
  ]);
  assert.equal(multiExplicitFix.invalidCutSpecs.length, 0, "明确更正剪点应更新为新区间");
  assert.equal(multiExplicitFix.shotLocks[0]?.sourceStartMs, 3000);
  assert.equal(multiExplicitFix.shotLocks[0]?.sourceEndMs, 7000);

  // 两步叠层：仅校验真正源步，不拿原片切点误校验最终全长 operation_output，但仍拦截下游裁切/偏移已锁上游
  const twoStepConstraints = extractMessageCutConstraints(DELEGATION_LOCK_TEXT);
  const srcRefA = { kind: "artifact_revision" as const, artifactId: "a1", revisionId: "r1", digest: "d1" };
  const srcRefB = { kind: "artifact_revision" as const, artifactId: "a2", revisionId: "r2", digest: "d2" };
  const bgmRef = { kind: "artifact_revision" as const, artifactId: "a3", revisionId: "r3", digest: "d3" };
  const stage1Op: ToolRenderProject["operations"][number] = {
    operationId: "cut-stage",
    outputSlot: "stage1",
    inputs: [srcRefA, srcRefB],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["s1", "s2"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 4000, originalGain: 1 },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 1 },
      ],
    },
    target: {
      group: { mode: "create", key: "g1", title: "源步", nextIntent: null },
      item: { mode: "create", key: "i1", label: "源步", role: "video", required: false },
    },
  };
  const stage2FullOverlayOp: ToolRenderProject["operations"][number] = {
    operationId: "overlay-stage",
    outputSlot: "final",
    inputs: [{ kind: "operation_output", producerOperationId: "cut-stage", outputSlot: "stage1" }, bgmRef],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["full"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 8000, originalGain: 1 },
      ],
    },
    target: {
      group: { mode: "create", key: "g2", title: "叠层", nextIntent: null },
      item: { mode: "create", key: "i2", label: "终片", role: "video", required: false },
    },
  };
  const twoStepOps: ToolRenderProject["operations"] = [stage1Op, stage2FullOverlayOp];
  assert.doesNotThrow(
    () => {
      for (const op of twoStepOps) validateExplicitCutConstraintsForRenderOp(twoStepConstraints, op, twoStepOps);
    },
    "两步叠层合法源步 + 全长 operation_output 叠层必须放行，不可拿原片 2..6s 误校验最终全长 0..8s",
  );
  const stage2CroppedOp: ToolRenderProject["operations"][number] = {
    ...stage2FullOverlayOp,
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["full"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 1000, durationMs: 7000, originalGain: 1 }],
    },
  };
  assert.throws(
    () => validateExplicitCutConstraintsForRenderOp(twoStepConstraints, stage2CroppedOp, [stage1Op, stage2CroppedOp]),
    /下游叠层|偏移|裁切/,
    "下游叠层若偏移或裁短已锁上游成片必须拒绝",
  );
});

test("2) 计划/首次渲染/异步续剪/重启与去重命中：严格校验第 1 段真实源入出点 0:02–0:06，错则拒绝、对则保真；口播反例不误锁", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-cut-lock-"));
  const runtime = await buildLocalRuntime(
    dir,
    (blobs, db) => new LocalRenderPort(db, blobs, () => "2026-12-22T05:00:00.000Z", { workRoot: path.join(dir, "media-work") }),
  );
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const production = runtime.production!;
  const owner = "cut-lock-owner";
  const now = () => "2026-12-22T05:00:00.000Z";
  const convId = runtime.service.createConversation(owner, { commandId: "conv-lock", title: "人工锁点回归" }).conversation.id;
  const work = createWork(db, now(), { ownerId: owner, conversationId: convId }, "锁点作品");
  const hub = new EventHub();
  const edits = new EditService(db, now, hub, production);
  t.after(async () => {
    await edits.close();
    hub.close();
  });
  const catalog = () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() });
  const tools = new BusinessTools(db, now, catalog, undefined, production.blobs, undefined, production, undefined, false, undefined, edits);

  const clip1Path = path.join(dir, "clip1.mp4");
  const clip2Path = path.join(dir, "clip2.mp4");
  const refImgPath = path.join(dir, "ref.png");
  await synthesizeBlackLeadSilentVideo(clip1Path);
  await synthesizeSilentVideo(clip2Path, { durationSec: 8, fps: 24, width: 640, height: 360, filter: "testsrc2" });
  await synthesizeImagePng(refImgPath);

  const clip1 = await registerLocalMedia(runtime, owner, convId, work.id, clip1Path, {
    title: "素材1", kind: "video", mimeType: "video/mp4", durationMs: 8000,
  });
  const clip2 = await registerLocalMedia(runtime, owner, convId, work.id, clip2Path, {
    title: "素材2", kind: "video", mimeType: "video/mp4", durationMs: 8000,
  });
  const refImg = await registerLocalMedia(runtime, owner, convId, work.id, refImgPath, {
    title: "参考图", kind: "image", mimeType: "image/png", durationMs: null,
  });

  const verifyRealRenderedCut2To6 = async (runId: string, label: string) => {
    await runtime.worker!.pollOnce();
    const runAfter = db.prepare("SELECT state FROM production_runs WHERE id=?").get(runId) as { state: string } | undefined;
    assert.equal(runAfter?.state, "succeeded", `${label}：本地渲染 worker 必须真实完成并落成 succeeded`);
    const opRow = db.prepare("SELECT output_blob_id FROM production_operations WHERE run_id=?").get(runId) as { output_blob_id: string | null } | undefined;
    assert.ok(opRow?.output_blob_id, `${label}：必须产出真实 MP4 blob`);
    const outBlob = production.blobs.get(owner, opRow.output_blob_id);
    const outPath = production.blobs.filePath(outBlob.digest);
    const probed = await probeVideoFile(outPath);
    assert.ok(
      Math.abs(probed.videoDurationMs - 8000) <= 250,
      `${label}：真实 MP4 成片时长应约 8000ms（4s+4s），实际 ${probed.videoDurationMs}ms`,
    );
    const luma02 = await decodeMeanLumaAtSec(outPath, 0.2);
    const luma08 = await decodeMeanLumaAtSec(outPath, 0.8);
    const luma37 = await decodeMeanLumaAtSec(outPath, 3.7);
    const luma43 = await decodeMeanLumaAtSec(outPath, 4.3);
    assert.ok(luma02 < 25, `${label}：成片 0.2s（源 2.2s 黑头内）应保持暗帧，实际均值 ${luma02.toFixed(1)}`);
    assert.ok(luma08 > 60, `${label}：成片 0.8s（过 0.5s 黑转亮界，源 2.8s）应为亮帧，实际均值 ${luma08.toFixed(1)}`);
    assert.ok(luma37 > 60, `${label}：成片 3.7s（源 5.7s 出点前）应仍为亮帧，实际均值 ${luma37.toFixed(1)}`);
    assert.ok(luma43 > 60, `${label}：成片 4.3s（应已切入亮色第 2 段而非滑入源 6..8s 黑尾）应为亮帧，实际均值 ${luma43.toFixed(1)}`);
  };

  // (2a) plan_mixed_cut：错误源入出点（0..4000ms）必须清晰拒绝；精确 2000..6000ms 必须通过且原样保真不调窗
  const turnLock = createRunningTurn(runtime, owner, convId, DELEGATION_LOCK_TEXT);
  await assert.rejects(
    tools.planMixedCut(turnLock.ctx, {
      workId: work.id,
      inputs: [clip1.ref, clip2.ref],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
      ],
      fps: 24,
    }),
    (err: unknown) => (err as { code?: string; message?: string }).code === "INVALID_INPUT" && /第 1 段|0:02|2000/.test((err as Error).message),
    "planMixedCut 对第 1 段错误源入出点必须清晰拒绝，绝不可猜测或静默调窗",
  );

  const validPlan = await tools.planMixedCut(turnLock.ctx, {
    workId: work.id,
    inputs: [clip1.ref, clip2.ref],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 4000, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
    ],
    fps: 24,
  });
  const planSeg0 = validPlan.recommendedParameters.segments[0]!;
  assert.equal(planSeg0.kind, "video");
  assert.equal(planSeg0.startMs, 2000, "planMixedCut 必须保住第 1 段真实源入点 2000ms");
  assert.equal(planSeg0.durationMs, 4000, "planMixedCut 必须保住第 1 段真实源时长 4000ms");

  // (2b) 首次渲染：错入出点拒绝；精确 2000..6000ms 落库冻结保真
  const buildProject = (seg0StartMs: number, seg0DurMs: number, keySuffix: string): ToolRenderProject => ({
    workId: work.id,
    title: `渲染-${keySuffix}`,
    scope: `锁点测试-${keySuffix}`,
    purpose: "draft",
    inputSources: [clip1.ref, clip2.ref],
    reviewInputs: [],
    operations: [{
      operationId: `op-${keySuffix}`,
      outputSlot: "final",
      inputs: [clip1.ref, clip2.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["s1", "s2"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: seg0StartMs, durationMs: seg0DurMs, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
        ],
      },
      target: {
        group: { mode: "create", key: `g-${keySuffix}`, title: `组-${keySuffix}`, nextIntent: null },
        item: { mode: "create", key: `i-${keySuffix}`, label: `片-${keySuffix}`, role: "video", required: false },
      },
    }],
  });

  await assert.rejects(
    tools.renderProject(turnLock.ctx, buildProject(0, 4000, "bad-first")),
    (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    "首次渲染第 1 段源入出点不符时必须清晰拒绝",
  );
  const firstRes = await tools.renderProject(turnLock.ctx, buildProject(2000, 4000, "ok-first"));
  const firstFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(firstRes.run.id) as never)
    .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  assert.equal(firstFrozen.segments[0]!.kind === "video" ? firstFrozen.segments[0]!.startMs : -1, 2000);
  assert.equal(firstFrozen.segments[0]!.durationMs, 4000);
  await verifyRealRenderedCut2To6(firstRes.run.id, "首次渲染");

  // (2c) 去重命中（plannedMixedCutKeys 命中）+ 未消费新插话收窄 -> 落库前必须复核并拒绝旧计划！
  const turnSteer = createRunningTurn(runtime, owner, convId, "帮我把两段素材自动精剪成完整成片。");
  await tools.planMixedCut(turnSteer.ctx, {
    workId: work.id,
    inputs: [clip1.ref, clip2.ref],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
    ],
    fps: 24,
  });
  // 新插话尚未被消费（actionSourceMessageId 仍指初始消息），要求收窄第 1 段为 0:02..0:06
  appendSteerMessage(runtime, owner, convId, turnSteer.requestId, "第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。");
  await assert.rejects(
    tools.renderProject(turnSteer.ctx, buildProject(0, 4000, "dedup-hit-narrowed")),
    (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    "即使命中 plannedMixedCutKeys 去重缓存，落库前复核也必须拦住违反新收窄切点约束的工程",
  );

  // (2d) 模拟进程重启恢复（全新 BusinessTools，plannedMixedCutKeys 为空）+ 异步续剪（activeContinuation，唤醒词为“按原目标”）
  const restartedTools = new BusinessTools(db, now, catalog, undefined, production.blobs, undefined, production);
  const contPropId = newAgentId("prop");
  const contSnapId = newAgentId("snap");
  const contTriggerRunId = newAgentId("run");
  db.prepare(
    `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
     VALUES(?,?,?,?,?,'accepted','0','2026-12-23T00:00:00.000Z',?,1,?,?,?)`,
  ).run(contPropId, convId, owner, newAgentId("dig"), "{}", contTriggerRunId, nextSeq(db, "proposals", convId), now(), now());
  db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?,?,?,?)")
    .run(contSnapId, "{}", newAgentId("dig"), now());
  const contRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS seq FROM production_runs WHERE conversation_id=?").get(convId) as { seq: number }).seq;
  db.prepare(
    `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, title, state, revision, created_seq, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)`,
  ).run(contTriggerRunId, owner, convId, work.id, contSnapId, contPropId, "续剪触发", contRunSeq, now(), now());

  const contWakeRequestId = newAgentId("req");
  insertQueuedRequest(db, now(), {
    id: contWakeRequestId,
    ownerId: owner,
    conversationId: convId,
    commandId: newAgentId("cmd"),
    messageId: turnLock.messageId,
    text: "生产已完成，请按原目标自动精剪成完整成片并交付。",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, convId),
  });
  db.prepare("UPDATE requests SET state='running', execution_epoch=1, updated_at=? WHERE id=?").run(now(), contWakeRequestId);
  const contWakeCtx = {
    actorId: owner,
    conversationId: convId,
    requestId: contWakeRequestId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: turnLock.messageId,
    toolCallId: newAgentId("tc"),
  } as unknown as RequestContext;
  const turnLockMsgSeq = (db.prepare("SELECT created_seq FROM messages WHERE id=?").get(turnLock.messageId) as { created_seq: number }).created_seq;
  const contId = newAgentId("cont");
  db.prepare(
    `INSERT INTO director_continuations(
       id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
       proposal_id, run_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,'running',1,1,?,?,?)`,
  ).run(
    contId,
    owner,
    convId,
    work.id,
    turnLock.requestId,
    turnLock.messageId,
    turnLockMsgSeq,
    contPropId,
    contTriggerRunId,
    contWakeRequestId,
    JSON.stringify({
      mode: "full_film_after_approval",
      sourceText: DELEGATION_LOCK_TEXT,
      workId: work.id,
      allowedRevisionIds: [clip1.revisionId, clip2.revisionId],
      allowedBlobIds: [clip1.blobId, clip2.blobId],
      allowedMusicCandidateIds: [],
    }),
    now(),
    now(),
  );
  await assert.rejects(
    restartedTools.renderProject(contWakeCtx, buildProject(0, 4000, "cont-bad")),
    (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    "重启后异步续剪（即使唤醒文本说“按原目标”）对第 1 段错切点仍必须拒绝",
  );
  const contOk = await restartedTools.renderProject(contWakeCtx, buildProject(2000, 4000, "cont-ok"));
  const contFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(contOk.run.id) as never)
    .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  assert.equal(contFrozen.segments[0]!.kind === "video" ? contFrozen.segments[0]!.startMs : -1, 2000, "异步续剪必须保住真实源入点 2000ms");
  assert.equal(contFrozen.segments[0]!.durationMs, 4000, "异步续剪必须保住真实源时长 4000ms");
  await verifyRealRenderedCut2To6(contOk.run.id, "重启后异步续剪");

  // (2e) 选镜审计：显式第 1 段锁点不得让第 2 段跳过视觉验镜；口播反例不得豁免第 1 段验镜
  const visualLockTurn = createRunningTurn(
    runtime,
    owner,
    convId,
    "请查看素材画面核对人物并剪成完整成片，第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。",
  );
  const auditPartial = auditMixedCutSelection(
    db,
    production.blobs,
    visualLockTurn.ctx,
    {
      workId: work.id,
      inputs: [clip1.ref, clip2.ref, refImg.ref],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 4000, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
      ],
    },
    { userText: "请查看素材画面核对人物并剪成完整成片，第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。" },
  );
  assert.equal(auditPartial.status, "blocked", "显式锁第 1 段时，未验镜的第 2 段必须仍被拦截");
  assert.equal(
    auditPartial.blockingIssues.some(issue => issue.segmentIndex === 0),
    false,
    "已显式锁点的第 1 段不得被误拦",
  );
  assert.equal(
    auditPartial.blockingIssues.some(issue => issue.segmentIndex === 1 && issue.code === "unverified_visual"),
    true,
    "未锁点的第 2 段必须要求真实视觉取帧核验",
  );

  const auditOralOnly = auditMixedCutSelection(
    db,
    production.blobs,
    visualLockTurn.ctx,
    {
      workId: work.id,
      inputs: [clip1.ref, clip2.ref, refImg.ref],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
      ],
    },
    { userText: `请查看素材画面核对人物并剪成完整成片。\n\n口播稿：\n第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。` },
  );
  assert.equal(
    auditOralOnly.blockingIssues.some(issue => issue.segmentIndex === 0 && issue.code === "unverified_visual"),
    true,
    "仅在口播稿中出现同句时，第 1 段不得被错误豁免验镜",
  );

  // (2f) 人工明确后来改剪点（同轮已消费 steer 改第 1 段为 0:03 至 0:07）
  const editLaterTurn = createRunningTurn(runtime, owner, convId, "第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗。");
  const laterSteerId = appendSteerMessage(runtime, owner, convId, editLaterTurn.requestId, "改一下，第 1 段改为 0:03 至 0:07。");
  const laterCtx: RequestContext = { ...editLaterTurn.ctx, actionSourceMessageId: laterSteerId };
  const laterOk = await tools.renderProject(laterCtx, buildProject(3000, 4000, "later-change"));
  const laterFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(laterOk.run.id) as never)
    .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  assert.equal(laterFrozen.segments[0]!.kind === "video" ? laterFrozen.segments[0]!.startMs : -1, 3000, "人工明确后来改剪点后必须按新源入点 3000ms 放行");
  await runtime.worker!.pollOnce();

  // (2g) 口播反例提交 renderProject：不误当锁点拒绝 0..4000
  const oralTurn = createRunningTurn(runtime, owner, convId, ORAL_SCRIPT_MULTILINE);
  const oralOk = await tools.renderProject(oralTurn.ctx, buildProject(0, 4000, "oral-not-locked"));
  assert.ok(oralOk.run.id, "只在口播稿中说 0:02..0:06 时，不得误当真实源切点锁拒绝正常渲染");

  // (2h) 普通非 QC 回合局改/重剪/恢复锁点防绕过（隔离在 2d 异步续剪之后，基于 firstRes 真实渲染后的 baseRevisionId）
  await runtime.worker!.pollOnce();
  const firstOpRow = db.prepare("SELECT output_revision_id FROM production_operations WHERE run_id=?").get(firstRes.run.id) as { output_revision_id: string | null } | undefined;
  assert.ok(firstOpRow?.output_revision_id, "首次渲染必须产生真实 output_revision_id");
  const firstRevId = firstOpRow.output_revision_id;
  const countRuns = () => (db.prepare("SELECT COUNT(*) AS c FROM production_runs WHERE conversation_id=?").get(convId) as { c: number }).c;
  const editRunIdOf = (res: unknown, label: string): string => {
    const id = typeof res === "object" && res !== null && !Array.isArray(res) && "runId" in res && typeof (res as { runId?: unknown }).runId === "string"
      ? (res as { runId: string }).runId
      : "";
    assert.ok(id, `${label} 必须返回有效 runId`);
    return id;
  };

  // 同轮与新指令（显式切点锁 / “第 1 段不要动”）调 tools.editVideo(patch/recut) 触碰第 1 段均必拒且零新单
  const newExplicitLockTurn = createRunningTurn(
    runtime,
    owner,
    convId,
    "第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗，只把第 2 段改一下。",
  );
  const newHoldLockTurn = createRunningTurn(
    runtime,
    owner,
    convId,
    "第 1 段不要动，只把第 2 段改一下。",
  );

  for (const [label, ctx, payload] of [
    ["同轮 patch shotIndex:1 换源", turnLock.ctx, { action: "patch" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, pictureReplacements: [{ shotIndex: 1, source: clip2.ref }] }],
    ["新指令 patch shotIndex:1 换源", newExplicitLockTurn.ctx, { action: "patch" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, pictureReplacements: [{ shotIndex: 1, source: clip2.ref }] }],
    ["第1段不要动 patch shotIndex:1 换源", newHoldLockTurn.ctx, { action: "patch" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, pictureReplacements: [{ shotIndex: 1, source: clip2.ref }] }],
    ["同轮 patch segmentId:s1 换源", turnLock.ctx, { action: "patch" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, pictureReplacements: [{ segmentId: "s1", source: clip2.ref }] }],
    ["同轮 patch 跨段 3.5..5.5s 换源", turnLock.ctx, { action: "patch" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, pictureReplacements: [{ startMs: 3500, endMs: 5500, source: clip2.ref }] }],
    ["同轮 patch segmentTransforms shotIndex:1", turnLock.ctx, { action: "patch" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, segmentTransforms: [{ shotIndex: 1, flipHorizontal: true }] }],
    ["同轮 patch segmentTransforms 跨段 3.5..5.5s", turnLock.ctx, { action: "patch" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, segmentTransforms: [{ startMs: 3500, endMs: 5500, flipHorizontal: true }] }],
    ["同轮 recut 裁切第 1 段头部", turnLock.ctx, { action: "recut" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, keep: [{ startMs: 500, endMs: 8000 }] }],
    ["新指令 recut 删掉第 1 段", newHoldLockTurn.ctx, { action: "recut" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, keep: [{ startMs: 4000, endMs: 8000 }] }],
    ["同轮 recut restoreHeadMs 回推第 1 段", turnLock.ctx, { action: "recut" as const, runId: firstRes.run.id, baseRevisionId: firstRevId, keep: [{ startMs: 0, endMs: 8000 }], restoreHeadMs: 500 }],
  ] as const) {
    const runsBefore = countRuns();
    await assert.rejects(
      tools.editVideo(ctx, payload as never),
      (err: unknown) => {
        const code = (err as { code?: string }).code;
        return code === "INVALID_INPUT" || code === "AUTHORIZATION_REQUIRED";
      },
      `${label} 必须拒绝`,
    );
    assert.equal(countRuns(), runsBefore, `${label} 被拒后绝不得产生新运行单`);
  }

  // 合法放行：改未锁第 2 段（4.2..5.8s）、仅调音量、以及仅裁未锁第 2 段的 recut 均应放行并保住第 1 段
  const seg2PatchRunId = editRunIdOf(
    await tools.editVideo(newExplicitLockTurn.ctx, {
      action: "patch",
      runId: firstRes.run.id,
      baseRevisionId: firstRevId,
      pictureReplacements: [{ startMs: 4200, endMs: 5800, source: clip1.ref, sourceStartMs: 0 }],
    }),
    "合法改第 2 段",
  );
  const seg2PatchFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(seg2PatchRunId) as never)
    .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  assert.equal(seg2PatchFrozen.segments[0]!.kind === "video" ? seg2PatchFrozen.segments[0]!.startMs : -1, 2000, "合法改第 2 段后第 1 段源入点必须保持 2000ms");
  assert.equal(seg2PatchFrozen.segments[0]!.durationMs, 4000, "合法改第 2 段后第 1 段时长必须保持 4000ms");
  await runtime.worker!.pollOnce();
  const seg2PatchRevId = (db.prepare("SELECT output_revision_id FROM production_operations WHERE run_id=?").get(seg2PatchRunId) as { output_revision_id: string }).output_revision_id;
  assert.ok(seg2PatchRevId, "第 2 段局改续版必须产生真实修订");

  // 音量调整在锁点回合内保留放行（沿当前最新修订续版）
  const gainOnlyRunId = editRunIdOf(
    await tools.editVideo(newExplicitLockTurn.ctx, {
      action: "patch",
      runId: seg2PatchRunId,
      baseRevisionId: seg2PatchRevId,
      segmentGains: [{ shotIndex: 1, gain: 0.5 }],
    }),
    "仅调整音量",
  );
  await runtime.worker!.pollOnce();
  const gainOnlyRevId = (db.prepare("SELECT output_revision_id FROM production_operations WHERE run_id=?").get(gainOnlyRunId) as { output_revision_id: string }).output_revision_id;
  assert.ok(gainOnlyRevId, "仅调音量续版必须产生真实修订");

  // 合法 recut（第 1 段 0..4s 完整保留，仅裁第 2 段尾 6..8s）放行
  const recutSeg2RunId = editRunIdOf(
    await tools.editVideo(newHoldLockTurn.ctx, {
      action: "recut",
      runId: gainOnlyRunId,
      baseRevisionId: gainOnlyRevId,
      keep: [{ startMs: 0, endMs: 6000 }],
    }),
    "完整保留已锁第 1 段、仅裁第 2 段的 recut",
  );
  await runtime.worker!.pollOnce();
  const recutSeg2RevId = (db.prepare("SELECT output_revision_id FROM production_operations WHERE run_id=?").get(recutSeg2RunId) as { output_revision_id: string }).output_revision_id;
  assert.ok(recutSeg2RevId, "合法 recut 续版必须产生真实修订");

  // restoreRunId 反例与无锁恢复正例：有锁时禁止跨版本 restoreRunId 回滚覆盖锁段，无锁时保留正常编辑/恢复
  for (const [label, payload] of [
    ["有锁 patch restoreRunId 跨版本回滚", { action: "patch" as const, runId: recutSeg2RunId, baseRevisionId: recutSeg2RevId, restoreRunId: firstRes.run.id, restoreRevisionId: firstRevId, originalGain: 0.8 }],
    ["有锁 recut restoreRunId 跨版本回滚", { action: "recut" as const, runId: recutSeg2RunId, baseRevisionId: recutSeg2RevId, restoreRunId: firstRes.run.id, restoreRevisionId: firstRevId, keep: [{ startMs: 0, endMs: 8000 }] }],
  ] as const) {
    const runsBefore = countRuns();
    await assert.rejects(
      tools.editVideo(newExplicitLockTurn.ctx, payload as never),
      (err: unknown) => {
        const code = (err as { code?: string }).code;
        return code === "INVALID_INPUT" || code === "AUTHORIZATION_REQUIRED";
      },
      `${label} 必须拒绝`,
    );
    assert.equal(countRuns(), runsBefore, `${label} 被拒后绝不得产生新运行单`);
  }

  const unlockedEditTurn = createRunningTurn(runtime, owner, convId, "恢复到上一版并把第 1 段换成素材 2。");
  editRunIdOf(
    await tools.editVideo(unlockedEditTurn.ctx, {
      action: "patch",
      runId: recutSeg2RunId,
      baseRevisionId: recutSeg2RevId,
      restoreRunId: firstRes.run.id,
      restoreRevisionId: firstRevId,
      pictureReplacements: [{ shotIndex: 1, source: clip2.ref }],
    }),
    "无锁回合的正常跨版本恢复与换画",
  );
  await runtime.worker!.pollOnce();

  // 3 段拆分防误判：锁定第 3 段（源 2..6s），局部拆分改第 2 段（4.2..5.8s）导致第 3 段下标后移时不得误拦，改第 3 段本身必拒
  const lockSeg3Turn = createRunningTurn(
    runtime,
    owner,
    convId,
    "全权委托你剪成完整成片并交付，第 3 段严格取 0:02 至 0:06、原样拼接不自动调窗。",
  );
  const threeSegRes = await tools.renderProject(lockSeg3Turn.ctx, {
    workId: work.id,
    title: "三段锁尾",
    scope: "三段锁尾测试",
    purpose: "draft",
    inputSources: [clip2.ref, clip1.ref],
    reviewInputs: [],
    operations: [{
      operationId: "op-three-seg",
      outputSlot: "final",
      inputs: [clip2.ref, clip1.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["t1", "t2", "t3"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 2000, durationMs: 4000, originalGain: 0 },
        ],
      },
      target: {
        group: { mode: "create", key: "g-three-seg", title: "三段", nextIntent: null },
        item: { mode: "create", key: "i-three-seg", label: "三段片", role: "video", required: false },
      },
    }],
  });
  await runtime.worker!.pollOnce();
  const threeSegRevId = (db.prepare("SELECT output_revision_id FROM production_operations WHERE run_id=?").get(threeSegRes.run.id) as { output_revision_id: string }).output_revision_id;
  const splitSeg2RunId = editRunIdOf(
    await tools.editVideo(lockSeg3Turn.ctx, {
      action: "patch",
      runId: threeSegRes.run.id,
      baseRevisionId: threeSegRevId,
      pictureReplacements: [{ startMs: 4200, endMs: 5800, source: clip1.ref, sourceStartMs: 0 }],
    }),
    "三段拆分改第 2 段",
  );
  const splitSeg2Frozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(splitSeg2RunId) as never)
    .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  assert.equal(splitSeg2Frozen.segments.length, 5, "拆分第 2 段后输出应扩展为 5 个物理段");
  const untouchedSeg3 = splitSeg2Frozen.segments[4]!;
  assert.equal(untouchedSeg3.kind === "video" ? untouchedSeg3.startMs : -1, 2000, "拆分第 2 段后尾段第 3 镜源入点必须保持 2000ms");
  assert.equal(untouchedSeg3.durationMs, 4000, "拆分第 2 段后尾段第 3 镜时长必须保持 4000ms");
  const runsBeforeSeg3Bad = countRuns();
  await assert.rejects(
    tools.editVideo(lockSeg3Turn.ctx, {
      action: "patch",
      runId: threeSegRes.run.id,
      baseRevisionId: threeSegRevId,
      pictureReplacements: [{ shotIndex: 3, source: clip2.ref }],
    }),
    (err: unknown) => {
      const code = (err as { code?: string }).code;
      return code === "INVALID_INPUT" || code === "AUTHORIZATION_REQUIRED";
    },
    "三段基版中尝试改已锁第 3 段必须拒绝",
  );
  assert.equal(countRuns(), runsBeforeSeg3Bad, "三段改锁段被拒后零新单");
  await runtime.worker!.pollOnce();
});

test("3) 交付前 QC 轴分离与反例：源轴 0:02–0:06 只锁第 1 段（成片 0–4s），绝不拿去锁成片第 2–6s；口播不触发 QC 锁", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-qc-axis-"));
  const runtime = await buildLocalRuntime(
    dir,
    (blobs, db) => new LocalRenderPort(db, blobs, () => "2026-12-22T05:00:00.000Z", { workRoot: path.join(dir, "media-work") }),
  );
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "qc-axis-owner";
  const convId = runtime.service.createConversation(owner, { commandId: "conv-qc-axis", title: "QC 轴分离" }).conversation.id;
  const scope = { ownerId: owner, conversationId: convId, workId: "w-axis" };

  // (3a) 真实委托“第 1 段严格取 0:02 至 0:06、原样拼接不自动调窗”
  const constraints = resolveDeliveryQcConstraints(runtime.database, scope, DELEGATION_LOCK_TEXT);
  assert.deepEqual(constraints.lockedShotIndices, [1], "QC 必须锁定第 1 段");
  assert.equal(
    constraints.lockedRangesMs.some(r => r.startMs === 2000 && r.endMs === 6000),
    false,
    "QC 严禁把第 1 段的源轴 2..6s 塞进成片轴 lockedRangesMs",
  );

  // 成片时间线：第 1 段在成片 0..4s（源 2..6s），第 2 段在成片 4..8s（源 0..4s）
  const timeline = [
    { shotIndex: 1, segmentId: "seg-1", kind: "video" as const, timelineStartMs: 0, timelineEndMs: 4000, durationMs: 4000, inputSlot: 0, sourceStartMs: 2000, originalGain: 1 },
    { shotIndex: 2, segmentId: "seg-2", kind: "video" as const, timelineStartMs: 4000, timelineEndMs: 8000, durationMs: 4000, inputSlot: 1, sourceStartMs: 0, originalGain: 1 },
  ];

  // QC 尝试替换/变换/跨段覆盖第 1 段（编号、ID、时间、跨段）均须拒绝；未锁第 2 段（编号、ID、4.2..5.8s）可改
  const dummySrc = { artifactId: "a", revisionId: "r" };
  const qcCheck = (patchInput: Record<string, unknown>, opts?: { segs?: typeof timeline; c?: typeof constraints }) =>
    validateQcPatchRequest({
      patchInput: { runId: "r1", baseRevisionId: "rev1", ...patchInput },
      currentRunId: "r1",
      currentRevisionId: "rev1",
      constraints: opts?.c ?? constraints,
      timelineSegments: opts?.segs ?? timeline,
      attemptedPatchFingerprints: [],
    });

  // pictureReplacements 覆盖：ID / 编号 / 时间 / 跨段 -> 拒绝；第 2 段 ID / 编号 / 4.2..5.8s -> 放行
  assert.equal(qcCheck({ pictureReplacements: [{ segmentId: "seg-1", source: dummySrc }] }).ok, false, "QC pictureReplacements 不得按 segmentId 替换已锁第 1 段");
  assert.equal(qcCheck({ pictureReplacements: [{ shotIndex: 1, source: dummySrc }] }).ok, false, "QC pictureReplacements 不得按 shotIndex:1 替换已锁第 1 段");
  assert.equal(qcCheck({ pictureReplacements: [{ startMs: 500, endMs: 1500, source: dummySrc }] }).ok, false, "QC pictureReplacements 不得按时间 0.5..1.5s 替换已锁第 1 段");
  assert.equal(qcCheck({ pictureReplacements: [{ startMs: 3500, endMs: 5500, source: dummySrc }] }).ok, false, "QC pictureReplacements 不得跨段 3.5..5.5s 覆盖已锁第 1 段");
  assert.equal(qcCheck({ pictureReplacements: [{ shotIndex: 2, source: dummySrc }] }).ok, true, "QC pictureReplacements 按 shotIndex:2 改未锁第 2 段必须放行");
  assert.equal(qcCheck({ pictureReplacements: [{ segmentId: "seg-2", source: dummySrc }] }).ok, true, "QC pictureReplacements 按 segmentId:seg-2 改未锁第 2 段必须放行");
  assert.equal(qcCheck({ pictureReplacements: [{ startMs: 4200, endMs: 5800, source: dummySrc }] }).ok, true, "QC pictureReplacements 改未锁第 2 段 4.2..5.8s（与源轴 2..6s 重叠）必须放行");

  // segmentTransforms 覆盖：ID / 编号 / 时间 / 跨段 -> 拒绝；第 2 段 ID / 编号 / 4.2..5.8s -> 放行
  assert.equal(qcCheck({ segmentTransforms: [{ segmentId: "seg-1", flipHorizontal: true }] }).ok, false, "QC segmentTransforms 不得按 segmentId 变换已锁第 1 段");
  assert.equal(qcCheck({ segmentTransforms: [{ shotIndex: 1, flipHorizontal: true }] }).ok, false, "QC segmentTransforms 不得按 shotIndex:1 变换已锁第 1 段");
  assert.equal(qcCheck({ segmentTransforms: [{ startMs: 500, endMs: 1500, flipHorizontal: true }] }).ok, false, "QC segmentTransforms 不得按时间 0.5..1.5s 变换已锁第 1 段");
  assert.equal(qcCheck({ segmentTransforms: [{ startMs: 3500, endMs: 5500, flipHorizontal: true }] }).ok, false, "QC segmentTransforms 不得跨段 3.5..5.5s 变换已锁第 1 段");
  assert.equal(qcCheck({ segmentTransforms: [{ shotIndex: 2, flipHorizontal: true }] }).ok, true, "QC segmentTransforms 按 shotIndex:2 改未锁第 2 段必须放行");
  assert.equal(qcCheck({ segmentTransforms: [{ segmentId: "seg-2", flipHorizontal: true }] }).ok, true, "QC segmentTransforms 按 segmentId:seg-2 改未锁第 2 段必须放行");
  assert.equal(qcCheck({ segmentTransforms: [{ startMs: 4200, endMs: 5800, flipHorizontal: true }] }).ok, true, "QC segmentTransforms 改未锁第 2 段 4.2..5.8s 必须放行");

  // visualPatches 覆盖：段内/跨段拒绝，第 2 段 4.2..5.8s 放行
  assert.equal(qcCheck({ visualPatches: [{ kind: "blur_mask", startMs: 500, endMs: 1500 }] }).ok, false, "QC 不得用视觉贴片改动第 1 段成片 0.5..1.5s");
  assert.equal(qcCheck({ visualPatches: [{ kind: "blur_mask", startMs: 3500, endMs: 5500 }] }).ok, false, "QC 不得用视觉贴片跨段覆盖第 1 段尾部");
  assert.equal(qcCheck({ visualPatches: [{ kind: "blur_mask", startMs: 4200, endMs: 5800 }] }).ok, true, "QC 视觉贴片落在未锁第 2 段 4.2..5.8s 必须放行");

  // 时间轴缺失/不完整或寻址不明确不得绕过用户锁；跨版本 restoreRunId 也不得绕过用户锁
  assert.equal(qcCheck({ pictureReplacements: [{ shotIndex: 1, source: dummySrc }] }, { segs: [] }).ok, false, "时间轴缺失时 shotIndex:1 必拒");
  assert.equal(qcCheck({ pictureReplacements: [{ shotIndex: 2, source: dummySrc }] }, { segs: [] }).ok, false, "时间轴缺失时无法核实 shotIndex:2，不得绕过用户锁");
  assert.equal(qcCheck({ pictureReplacements: [{ segmentId: "seg-2", source: dummySrc }] }, { segs: [] }).ok, false, "时间轴缺失时无法核实 segmentId，不得绕过用户锁");
  assert.equal(qcCheck({ pictureReplacements: [{ startMs: 4200, endMs: 5800, source: dummySrc }] }, { segs: [] }).ok, false, "时间轴缺失时按时间区间也不得绕过用户锁");
  assert.equal(qcCheck({ segmentTransforms: [{ startMs: 4200, endMs: 5800, flipHorizontal: true }] }, { segs: [] }).ok, false, "时间轴缺失时 segmentTransforms 按时间区间也不得绕过用户锁");
  assert.equal(qcCheck({ visualPatches: [{ kind: "blur_mask", startMs: 4200, endMs: 5800 }] }, { segs: [] }).ok, false, "时间轴缺失时 visualPatches 也不得绕过用户锁");
  assert.equal(qcCheck({ pictureReplacements: [{ startMs: 3500, endMs: 5500, source: dummySrc }] }, { segs: [timeline[1]!] }).ok, false, "时间轴残缺（缺第 1 段）时不得绕过用户锁");
  assert.equal(qcCheck({ pictureReplacements: [{ segmentId: "unknown-seg", source: dummySrc }] }).ok, false, "未知 segmentId 不得绕过用户锁");
  assert.equal(qcCheck({ segmentTransforms: [{ shotIndex: 2, segmentId: "seg-1", flipHorizontal: true }] }).ok, false, "多寻址冲突目标不得绕过用户锁");
  assert.equal(qcCheck({ segmentTransforms: [{ startMs: 4200, flipHorizontal: true }] }).ok, false, "不完整时间区间目标不得绕过用户锁");
  assert.equal(qcCheck({ restoreRunId: "r-old", restoreRevisionId: "rev-old", originalGain: 0.9 }).ok, false, "有用户锁时跨版本 restoreRunId 不得绕过用户锁");

  // 音量调整在锁点约束下仍保留放行
  assert.equal(qcCheck({ segmentGains: [{ shotIndex: 1, gain: 0.6 }] }).ok, true, "有切点锁时正常音量调整必须放行");
  assert.equal(qcCheck({ originalGain: 0.8 }).ok, true, "有切点锁时调整原声增益必须放行");

  // “第1段保持不变”段锁与保原声校验（真实字段 segmentGains[].gain=0 及 pictureReplacements.preserveOriginalAudio=false 必拒；正增益与无保原声合法 0 保留）
  const keepUnchangedAudioConstraints = resolveDeliveryQcConstraints(
    runtime.database,
    scope,
    "请保留原声，第 1 段保持不变，只修复第 2 段画面。",
  );
  assert.deepEqual(keepUnchangedAudioConstraints.lockedShotIndices, [1], "“第 1 段保持不变”必须锁定第 1 段");
  assert.equal(keepUnchangedAudioConstraints.preserveOriginalAudio, true, "“请保留原声”必须开启保原声约束");
  assert.equal(qcCheck({ pictureReplacements: [{ shotIndex: 1, source: dummySrc }] }, { c: keepUnchangedAudioConstraints }).ok, false, "“第 1 段保持不变”不得替换第 1 段");
  assert.equal(qcCheck({ segmentGains: [{ shotIndex: 2, gain: 0 }] }, { c: keepUnchangedAudioConstraints }).ok, false, "保原声时 segmentGains[].gain=0 必须拒绝");
  assert.equal(
    qcCheck({ pictureReplacements: [{ shotIndex: 2, source: dummySrc, preserveOriginalAudio: false }] }, { c: keepUnchangedAudioConstraints }).ok,
    false,
    "保原声时 pictureReplacements.preserveOriginalAudio=false 整段换声必须拒绝",
  );
  assert.equal(qcCheck({ segmentGains: [{ shotIndex: 2, gain: 0.5 }] }, { c: keepUnchangedAudioConstraints }).ok, true, "保原声时正增益调整必须放行");
  assert.equal(
    qcCheck({ pictureReplacements: [{ shotIndex: 2, source: dummySrc, preserveOriginalAudio: true }] }, { c: keepUnchangedAudioConstraints }).ok,
    true,
    "保原声时保留原声换未锁第 2 段画面必须放行",
  );
  // 无保原声要求时，合法静音 gain=0 与 preserveOriginalAudio=false 保持放行
  assert.equal(qcCheck({ segmentGains: [{ shotIndex: 2, gain: 0 }] }).ok, true, "无保原声要求时 segmentGains[].gain=0 应放行");
  assert.equal(
    qcCheck({ pictureReplacements: [{ shotIndex: 2, source: dummySrc, preserveOriginalAudio: false }] }).ok,
    true,
    "无保原声要求时未锁第 2 段 preserveOriginalAudio=false 应放行",
  );

  // inspectDecodedFinalCut：第 1 段黑帧 -> blocked_by_user_constraint；第 2 段（成片 4.5..5.5s）黑帧 -> free_patch
  const cutPath = path.join(dir, "cut.mp4");
  await synthesizeSilentVideo(cutPath, { durationSec: 8, fps: 24, width: 640, height: 360, filter: "testsrc2" });
  const report = await inspectDecodedFinalCut({
    filePath: cutPath,
    runId: "r1",
    facts: {
      width: 640,
      height: 360,
      durationMs: 8000,
      videoDurationMs: 8000,
      frameRate: 24,
      nominalFrameRate: 24,
      hasAudio: false,
      mimeType: "video/mp4",
    },
    blackIntervals: [
      { startMs: 500, endMs: 1500, durationMs: 1000 },
      { startMs: 4500, endMs: 5500, durationMs: 1000 },
    ],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: false,
    timelineSegments: timeline,
    constraints,
  });
  const seg1Black = report.defects.find(d => d.code === "black_frame" && d.startMs === 500);
  const seg2Black = report.defects.find(d => d.code === "black_frame" && d.startMs === 4500);
  assert.equal(seg1Black?.fixability, "blocked_by_user_constraint", "第 1 段内黑帧必须受锁点保护");
  assert.equal(seg2Black?.fixability, "free_patch", "第 2 段 4.5..5.5s 黑帧不得受第 1 段源轴 2..6s 误锁");

  // (3b) 口播反例：只在口播稿里出现同句与锁定词，不得触发 QC 锁点或锁定时段；合法无锁（含空时间轴与跨版本恢复）保持放行
  const oralQcConstraints = resolveDeliveryQcConstraints(runtime.database, scope, ORAL_SCRIPT_MULTILINE);
  assert.deepEqual(oralQcConstraints.lockedShotIndices, [], "口播稿内字句不得触发 QC 段锁");
  assert.deepEqual(oralQcConstraints.lockedRangesMs, [], "口播稿内字句不得触发 QC 时段锁");
  assert.equal(qcCheck({ pictureReplacements: [{ shotIndex: 1, source: dummySrc }] }, { c: oralQcConstraints, segs: [] }).ok, true, "合法无锁时即使时间轴为空也不得误拦");
  assert.equal(qcCheck({ segmentTransforms: [{ startMs: 500, endMs: 1500, flipHorizontal: true }] }, { c: oralQcConstraints, segs: [] }).ok, true, "合法无锁时 segmentTransforms 保持放行");
  assert.equal(qcCheck({ restoreRunId: "r-old", restoreRevisionId: "rev-old", originalGain: 0.9 }, { c: oralQcConstraints, segs: [] }).ok, true, "合法无锁时正常恢复保持放行");
});

test("4) 两处 Flow 原片按原目标时长分配：合法整批续剪允许 1 帧补齐，显式锁点/不自动调窗严禁覆盖", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-lock-"));
  const runtime = await buildLocalRuntime(
    dir,
    (blobs, db) => new LocalRenderPort(db, blobs, () => "2026-12-22T05:00:00.000Z", { workRoot: path.join(dir, "media-work") }),
  );
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const production = runtime.production!;
  const owner = "flow-lock-owner";
  const now = () => "2026-12-22T05:00:00.000Z";
  const hub = new EventHub();
  const edits = new EditService(db, now, hub, production);
  t.after(async () => {
    await edits.close();
    hub.close();
  });
  const catalog = () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() });
  const tools = new BusinessTools(db, now, catalog, undefined, production.blobs, undefined, production, undefined, false, undefined, edits);

  // 合成两段 Flow 原片：首镜少 1 帧（7.958s @ 24fps），次镜满 8.0s；目标总长 10s（每镜 8s -> [8000, 2000]）
  const shot1Path = path.join(dir, "flow1.mp4");
  const shot2Path = path.join(dir, "flow2.mp4");
  await synthesizeSilentVideo(shot1Path, { durationSec: 191 / 24, fps: 24, width: 640, height: 360, filter: "testsrc2" });
  await synthesizeSilentVideo(shot2Path, { durationSec: 8, fps: 24, width: 640, height: 360, filter: "testsrc2" });

  // 各子场景独立会话、作品、媒体修订与 Flow 运行，确保 originals.length === 1 且满足 director_continuations.run_id 唯一约束
  const createFlowScenario = async (label: string, origText: string) => {
    const scConvId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: `Flow-${label}` }).conversation.id;
    const scWork = createWork(db, now(), { ownerId: owner, conversationId: scConvId }, `Flow作品-${label}`);
    const shot1 = await registerLocalMedia(runtime, owner, scConvId, scWork.id, shot1Path, {
      title: `Flow原片1-${label}`, kind: "video", mimeType: "video/mp4", durationMs: 7958,
    });
    const shot2 = await registerLocalMedia(runtime, owner, scConvId, scWork.id, shot2Path, {
      title: `Flow原片2-${label}`, kind: "video", mimeType: "video/mp4", durationMs: 8000,
    });
    const sourceTurn = createRunningTurn(runtime, owner, scConvId, origText);
    db.prepare("UPDATE requests SET state = 'completed', updated_at = ? WHERE id = ?").run(now(), sourceTurn.requestId);

    const flowRunId = newAgentId("run");
    const flowPropId = newAgentId("prop");
    const flowSnapId = newAgentId("snap");
    const flowSpec = {
      workId: scWork.id,
      title: "Flow 两镜",
      scope: "Flow 两镜\n目标 10 秒，先看原片（2 条，每条 8 秒），等用户另行要求再剪辑或合并。",
      purpose: "production",
      requestSource: { requestId: sourceTurn.requestId, messageId: sourceTurn.messageId },
      inputSources: [],
      reviewInputs: [],
      finalOutput: { operationId: "s2", outputSlot: "clip2" },
      operations: [
        {
          operationId: "s1",
          kind: "video",
          outputSlot: "clip1",
          model: { providerId: "flow-browser", modelId: "veo-3.1-fast" },
          inputs: [{ kind: "text", text: "镜头1" }],
          parameters: { durationSeconds: 8, aspectRatio: "16:9" },
          target: { group: { mode: "create", key: "g1", title: "原片", nextIntent: null }, item: { mode: "create", key: "i1", label: "镜1", role: "video", required: true } },
        },
        {
          operationId: "s2",
          kind: "video",
          outputSlot: "clip2",
          model: { providerId: "flow-browser", modelId: "veo-3.1-fast" },
          inputs: [{ kind: "text", text: "镜头2" }],
          parameters: { durationSeconds: 8, aspectRatio: "16:9" },
          target: { group: { mode: "create", key: "g1", title: "原片", nextIntent: null }, item: { mode: "create", key: "i2", label: "镜2", role: "video", required: true } },
        },
      ],
    };
    db.prepare(
      `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
       VALUES(?,?,?,?,?,'accepted','0','2026-12-23T00:00:00.000Z',?,1,?,?,?)`,
    ).run(flowPropId, scConvId, owner, newAgentId("dig"), JSON.stringify(flowSpec), flowRunId, nextSeq(db, "proposals", scConvId), now(), now());
    db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?,?,?,?)")
      .run(flowSnapId, JSON.stringify(flowSpec), newAgentId("dig"), now());
    const flowRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS seq FROM production_runs WHERE conversation_id=?").get(scConvId) as { seq: number }).seq;
    db.prepare(
      `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, title, state, revision, created_seq, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)`,
    ).run(flowRunId, owner, scConvId, scWork.id, flowSnapId, flowPropId, flowSpec.title, flowRunSeq, now(), now());
    db.prepare(
      `INSERT INTO production_operations(run_id, id, spec_json, state, output_blob_id, output_revision_id)
       VALUES(?,?,?,'succeeded',?,?)`,
    ).run(flowRunId, "s1", JSON.stringify(flowSpec.operations[0]), shot1.blobId, shot1.revisionId);
    db.prepare(
      `INSERT INTO production_operations(run_id, id, spec_json, state, output_blob_id, output_revision_id)
       VALUES(?,?,?,'succeeded',?,?)`,
    ).run(flowRunId, "s2", JSON.stringify(flowSpec.operations[1]), shot2.blobId, shot2.revisionId);

    const wakeRequestId = newAgentId("req");
    insertQueuedRequest(db, now(), {
      id: wakeRequestId,
      ownerId: owner,
      conversationId: scConvId,
      commandId: newAgentId("cmd"),
      messageId: sourceTurn.messageId,
      text: "生产已完成，请按原目标合并交付。",
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, scConvId),
    });
    db.prepare("UPDATE requests SET state='running', execution_epoch=1, updated_at=? WHERE id=?").run(now(), wakeRequestId);
    const srcSeq = (db.prepare("SELECT created_seq FROM messages WHERE id=?").get(sourceTurn.messageId) as { created_seq: number }).created_seq;
    db.prepare(
      `INSERT INTO director_continuations(
         id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
         proposal_id, run_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,'running',1,1,?,?,?)`,
    ).run(
      newAgentId("cont"),
      owner,
      scConvId,
      scWork.id,
      sourceTurn.requestId,
      sourceTurn.messageId,
      srcSeq,
      flowPropId,
      flowRunId,
      wakeRequestId,
      JSON.stringify({
        mode: "full_film_after_approval",
        sourceText: origText,
        workId: scWork.id,
        allowedRevisionIds: [shot1.revisionId, shot2.revisionId],
        allowedBlobIds: [shot1.blobId, shot2.blobId],
        allowedMusicCandidateIds: [],
      }),
      now(),
      now(),
    );
    const project: ToolRenderProject = {
      workId: scWork.id,
      title: `Flow合片-${label}`,
      scope: `Flow合片-${label}`,
      purpose: "draft",
      inputSources: [shot1.ref, shot2.ref],
      reviewInputs: [],
      operations: [{
        operationId: `merge-${label}`,
        outputSlot: "final",
        inputs: [shot1.ref, shot2.ref],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["f1", "f2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 8000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 0 },
          ],
        },
        target: {
          group: { mode: "create", key: `gf-${label}`, title: `Flow合片-${label}`, nextIntent: null },
          item: { mode: "create", key: `if-${label}`, label: `片-${label}`, role: "video", required: false },
        },
      }],
    };
    return {
      workId: scWork.id,
      shot1,
      shot2,
      project,
      ctx: {
        actorId: owner,
        conversationId: scConvId,
        requestId: wakeRequestId,
        executionEpoch: 1,
        target: null,
        actionSourceMessageId: sourceTurn.messageId,
        toolCallId: newAgentId("tc"),
      } as unknown as RequestContext,
    };
  };

  // (4a) 合法整批续剪（无显式锁点）-> 仍允许 1 帧封装余量自动补齐（[7958, 2042]）
  const scOk = await createFlowScenario("ok", "全权委托生成10秒完整成片");
  const alignedRes = await tools.renderProject(scOk.ctx, scOk.project);
  const alignedParams = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(alignedRes.run.id) as never)
    .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  assert.deepEqual(alignedParams.segments.map(s => s.durationMs), [7958, 2042], "合法整批续剪应保留 1 帧补齐");
  db.prepare("UPDATE production_runs SET state='succeeded', updated_at=? WHERE id=?").run(now(), alignedRes.run.id);

  // (4b) 续剪源委托带显式锁点（第 1 段严格取 0:00 至 0:08、原样拼接不自动调窗）->
  // renderProject 与 editVideo(direct) 各自绑定独立合法运行，均不得以“按原目标”覆盖时长，必须因 8000ms 超出 7958ms 清晰拒绝！
  const lockedText = "全权委托生成10秒完整成片，第 1 段严格取 0:00 至 0:08、原样拼接不自动调窗。";
  const scLockedRender = await createFlowScenario("locked-render", lockedText);
  await assert.rejects(
    tools.renderProject(scLockedRender.ctx, scLockedRender.project),
    (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    "显式锁点续剪时 renderProject 不得触发 Flow 按原目标覆盖时长",
  );

  const scLockedDirect = await createFlowScenario("locked-direct", lockedText);
  await assert.rejects(
    tools.editVideo(scLockedDirect.ctx, {
      action: "direct",
      workId: scLockedDirect.workId,
      clips: [
        { source: scLockedDirect.shot1.ref, startMs: 0, endMs: 8000 },
        { source: scLockedDirect.shot2.ref, startMs: 0, endMs: 2000 },
      ],
    }),
    (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    "显式锁点续剪时 editVideo(direct) 不得触发 Flow 按原目标覆盖时长",
  );
});
