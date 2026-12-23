import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type {
  ContentSourceInput,
  InputRef,
  MediaContent,
  MixedConcatSegments,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import { planShotSelectionFrames } from "../src/server/agent/director/frame-sampling.js";
import {
  auditMixedCutSelection,
  clearShotSelectionMemoryCaches,
  inspectShotCandidates,
  recordVisualReadReceipt,
  validateShotDecisions,
  verifyShotSelectionBeforeRender,
} from "../src/server/agent/director/shot-selection.js";
import { getMediaSchedulerStats } from "../src/server/agent/local-media-scheduler.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeImageFile, probeVideoFile } from "../src/server/agent/media-probe.js";
import { newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const defaultSkillsRoot = path.resolve(import.meta.dirname, "../skills");
const FAUX_PROVIDER = "faux-p4-director";
const FAUX_MODEL = "faux-p4-v1";
const FAUX_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_MODEL,
    connectionId: "offline-p4",
    configurationRevisionId: "p4-b1-test",
  },
  name: "Faux P4 Director",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 P4-B1 导演性能与画质测试",
  isDefault: true,
};
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

type RevisionMediaRef = Extract<InputRef, { kind: "artifact_revision" }>;

async function makeDetailedPng(outFile: string, size = "1280x720"): Promise<Buffer> {
  // 使用高频 testsrc2 纹理帧模拟带胸牌/LOGO/文字细节的 1280x720 角色参考图。
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=${size}:r=1:d=1`,
    "-frames:v", "1", outFile,
  ]);
  return readFile(outFile);
}

async function makeContinuousVideo(outFile: string, options: {
  color: string;
  durationSec: number;
  size?: string;
  freqHz?: number;
  subtleMotion?: boolean;
  noAudio?: boolean;
}): Promise<Buffer> {
  const size = options.size ?? "1280x720";
  const freq = options.freqHz ?? 360;
  if (options.subtleMotion) {
    // subtleMotion 叠加每帧细微动态纹理（原生 1280x720 像素每帧活跃、0 冻结，但在 32x18 粗采样图上构图高度稳定 -> 真实触发同镜去重仅发 1 帧）。
    await runExec("ffmpeg", [
      "-nostdin", "-y", "-v", "error",
      "-f", "lavfi", "-i", `color=c=${options.color}:s=${size}:r=24:d=${options.durationSec.toFixed(2)}`,
      ...(options.noAudio ? [] : ["-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=16000:duration=${options.durationSec.toFixed(2)}`]),
      "-vf", "noise=alls=12:allf=t",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p",
      ...(options.noAudio ? ["-an"] : ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest"]),
      outFile,
    ]);
    return readFile(outFile);
  }
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${options.color}:s=${size}:r=24:d=${options.durationSec.toFixed(2)}`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=16000:duration=${options.durationSec.toFixed(2)}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outFile,
  ]);
  return readFile(outFile);
}

async function makeMultiColorCutVideo(
  outFile: string,
  segments: ReadonlyArray<{ color: string; durationSec: number }>,
  size = "640x360",
): Promise<Buffer> {
  const totalSec = segments.reduce((sum, seg) => sum + seg.durationSec, 0);
  const args = ["-nostdin", "-y", "-v", "error"];
  for (const seg of segments) {
    args.push("-f", "lavfi", "-i", `color=c=${seg.color}:s=${size}:r=24:d=${seg.durationSec.toFixed(2)}`);
  }
  args.push("-f", "lavfi", "-i", `sine=frequency=420:sample_rate=16000:duration=${totalSec.toFixed(2)}`);
  const concatInputs = segments.map((_, idx) => `[${idx}:v]`).join("");
  args.push(
    "-filter_complex", `${concatInputs}concat=n=${segments.length}:v=1:a=0[v]`,
    "-map", "[v]", "-map", `${segments.length}:a`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outFile,
  );
  await runExec("ffmpeg", args);
  return readFile(outFile);
}

function seedMediaArtifact(
  runtime: Pick<AgentRuntime, "database"> & { production?: { blobs: import("../src/server/agent/production-blobs.js").ProductionBlobs } },
  owner: string,
  convId: string,
  workId: string,
  title: string,
  bytes: Buffer,
  mimeType: "video/mp4" | "image/png",
  durationMs: number | null,
  now: string,
): {
  artifactId: string;
  revisionId: string;
  blobId: string;
  digest: string;
  blobDigest: string;
  ref: RevisionMediaRef;
  sourceRef: ContentSourceInput;
} {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist(owner, convId, bytes, mimeType, durationMs);
  const kind = mimeType.startsWith("image/") ? "image" : "video";
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, owner, title, kind, workId, nextSeq(runtime.database, "artifacts", convId), now, now);
  const artifact = getArtifactRow(runtime.database, owner, artifactId)!;
  const content: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType,
    durationMs,
    upload: { fileName: `${title}.${kind === "image" ? "png" : "mp4"}`, sizeBytes: blob.size_bytes, rights: "owned_or_licensed" },
  };
  const rev = insertRevision(
    runtime.database,
    now,
    artifact,
    null,
    { title, kind, content },
    null,
    "user_upload",
  );
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  const ref: RevisionMediaRef = { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest };
  const sourceRef: ContentSourceInput = { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest };
  return {
    artifactId,
    revisionId: rev.id,
    blobId: blob.id,
    digest: rev.digest,
    blobDigest: blob.digest,
    ref,
    sourceRef,
  };
}

function createTurn(
  runtime: AgentRuntime,
  owner: string,
  convId: string,
  text: string,
  now: string,
): { requestId: string; messageId: string; ctx: RequestContext } {
  const requestId = newAgentId("req");
  const messageId = newAgentId("msg");
  insertMessage(runtime.database, now, {
    id: messageId,
    ownerId: owner,
    conversationId: convId,
    requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text,
    references: emptyReferences(),
    target: null,
    mediaOutboundPolicy: "allow_bound_model",
    createdSeq: nextSeq(runtime.database, "messages", convId),
  });
  insertQueuedRequest(runtime.database, now, {
    id: requestId,
    ownerId: owner,
    conversationId: convId,
    commandId: newAgentId("cmd"),
    messageId,
    text,
    target: null,
    skillId: null,
    modelId: null,
    mediaOutboundPolicy: "allow_bound_model",
    queueSeq: nextQueueSeq(runtime.database, convId),
  });
  runtime.database.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);
  const ctx = {
    actorId: owner,
    conversationId: convId,
    requestId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: messageId,
    toolCallId: newAgentId("tc"),
  } as unknown as RequestContext;
  return { requestId, messageId, ctx };
}

async function waitForTurnDone(runtime: AgentRuntime, owner: string, convId: string, timeoutMs = 60_000): Promise<void> {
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

async function createTestRuntime(dir: string, now: string): Promise<AgentRuntime> {
  return createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_MODEL] } },
    models: [FAUX_ENTRY],
    defaultModelId: FAUX_MODEL,
    clock: () => now,
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => now, { workRoot: path.join(dir, "work") }),
        catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
        models: () => [],
      }),
    },
  });
}

function buildSingleSegmentRenderProject(
  workId: string,
  ref: RevisionMediaRef,
  sourceRef: ContentSourceInput,
  startMs: number,
  durationMs: number,
): ToolRenderProject {
  const segments: MixedConcatSegments = [{
    kind: "video",
    inputSlot: 0,
    startMs,
    durationMs,
    originalGain: 1,
  }];
  return {
    workId,
    title: "选镜覆盖核验测试片",
    scope: "单镜子窗直剪测试",
    purpose: "draft",
    inputSources: [sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: "mix-op",
      outputSlot: "video",
      target: finalVideoTarget("选镜覆盖核验测试片"),
      inputs: [ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1280,
        height: 720,
        fps: 24,
        segmentIds: ["seg-1"],
        segments,
      },
    }],
  };
}

test("S25-P4-B1: 15s 单镜头连续视频去重覆盖任意子窗、参考图 1024px 清晰度与候选视频 <=512px 隔离及 3 类反例全拦截", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p4-b1-visual-"));
  const now = "2026-12-23T12:30:00.000Z";
  const owner = "alice";
  const runtime = await createTestRuntime(dir, now);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "P4-B1 视觉画质与同镜覆盖" }).conversation;
  const work = createWork(runtime.database, now, { ownerId: owner, conversationId: conv.id }, "主持人 15s 连续镜头");
  const blobs = runtime.production!.blobs;

  // 准备素材：1280x720 高频纹理参考图 + 15s 连续单镜头 1280x720 视频 + 10s 双镜硬切（5s 蓝 + 5s 红）+ 9s 三镜（3s 蓝 + 3s 红 + 3s 蓝）+ 15s 单点移窗视频
  const refPath = path.join(dir, "ref-host-1280x720.png");
  const clip15sPath = path.join(dir, "single-shot-15s.mp4");
  const twoShotPath = path.join(dir, "two-shot-blue-red-10s.mp4");
  const threeShotPath = path.join(dir, "three-shot-blue-red-blue-9s.mp4");
  const pointOnlyPath = path.join(dir, "single-point-only-15s.mp4");
  const [refBytes, clip15sBytes, twoShotBytes, threeShotBytes, pointOnlyBytes] = await Promise.all([
    makeDetailedPng(refPath, "1280x720"),
    makeContinuousVideo(clip15sPath, { color: "#1c5b3e", durationSec: 15, size: "1280x720", subtleMotion: true, noAudio: true }),
    makeMultiColorCutVideo(twoShotPath, [{ color: "#1e4fd1", durationSec: 5 }, { color: "#d1261e", durationSec: 5 }]),
    makeMultiColorCutVideo(threeShotPath, [
      { color: "#1e4fd1", durationSec: 3 },
      { color: "#d1261e", durationSec: 3 },
      { color: "#1e4fd1", durationSec: 3 },
    ]),
    makeContinuousVideo(pointOnlyPath, { color: "#5d3a7a", durationSec: 15, size: "640x360", subtleMotion: true, noAudio: true }),
  ]);

  const refArt = seedMediaArtifact(runtime, owner, conv.id, work.id, "Host-Ref-Opening", refBytes, "image/png", null, now);
  const clip15s = seedMediaArtifact(runtime, owner, conv.id, work.id, "连续主镜15秒", clip15sBytes, "video/mp4", 15000, now);
  const twoShot = seedMediaArtifact(runtime, owner, conv.id, work.id, "双镜硬切10秒", twoShotBytes, "video/mp4", 10000, now);
  const clipPointOnly = seedMediaArtifact(runtime, owner, conv.id, work.id, "单点移窗反例15秒", pointOnlyBytes, "video/mp4", 15000, now);

  const userText = "对照参考图检查镜头画面并挑出合适片段做剪辑。";
  const turn = createTurn(runtime, owner, conv.id, userText, now);

  // === 1) 15s 单镜头无 plannedSegments 调用 1 次 inspect_shot_candidates ===
  const inspected = await inspectShotCandidates(runtime.database, blobs, now, turn.ctx, {
    workId: work.id,
    candidates: [clip15s.ref],
    includeDialogue: false,
  }, { userText });

  assert.equal(inspected.result.references.length, 1);
  assert.equal(inspected.result.references[0]!.visualSent, true);
  assert.equal(inspected.result.candidates.length, 1);
  const cand15 = inspected.result.candidates[0]!;
  assert.ok(
    cand15.sampledFrames.length >= 1 && cand15.sampledFrames.length <= 2,
    `15s 静态连续单镜头经去重应只发 1-2 帧，实际 ${cand15.sampledFrames.length} frames=${JSON.stringify(cand15.sampledFrames)} signals=${JSON.stringify(cand15.localSignals)}`,
  );
  assert.ok(
    cand15.sampledFrames.every(f => f.width > 0 && f.width <= 512 && f.height > 0 && f.height <= 512),
    `候选视频 sampledFrames 宽高必须严格 <= 512，实际: ${JSON.stringify(cand15.sampledFrames.map(f => ({ w: f.width, h: f.height })))}`,
  );

  // 验证参考图压缩分辨率 > 512 且 <= 1024，而候选视频返回图像块宽高严格 <= 512
  const imageBlocks = inspected.blocks.filter((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image");
  assert.equal(imageBlocks.length, 1 + cand15.sampledFrames.length, "应返回 1 张参考图 + 实发候选视频帧");
  const refProbePath = path.join(dir, "out-ref-probe.jpg");
  await writeFile(refProbePath, Buffer.from(imageBlocks[0]!.data, "base64"));
  const refFacts = await probeImageFile(refProbePath);
  assert.ok(refFacts.width > 512 && refFacts.width <= 1024, `1280x720 参考图压缩后宽度应 >512 且 <=1024，实际 ${refFacts.width}x${refFacts.height}`);
  assert.ok(refFacts.height <= 1024, `参考图压缩后高度应 <=1024，实际 ${refFacts.height}`);

  const candFrameProbePath = path.join(dir, "out-cand-probe.jpg");
  await writeFile(candFrameProbePath, Buffer.from(imageBlocks[1]!.data, "base64"));
  const candFrameFacts = await probeImageFile(candFrameProbePath);
  assert.ok(candFrameFacts.width <= 512 && candFrameFacts.height <= 512, `候选视频输出帧必须 <=512px，实际 ${candFrameFacts.width}x${candFrameFacts.height}`);

  // 验证同轮二次调用仍命中 low_512 去重隔离（参考图 + 候选帧均去重）
  const liveKeys = new Set(inspected.emittedVisualEvidence.map(e => e.k));
  const secondInspected = await inspectShotCandidates(runtime.database, blobs, now, turn.ctx, {
    workId: work.id,
    candidates: [clip15s.ref],
    includeDialogue: false,
  }, { userText, liveContextVisualKeys: liveKeys });
  assert.equal(secondInspected.blocks.filter(b => b.type === "image").length, 0, "同轮二次核验应 0 重复发图");
  assert.ok(secondInspected.result.cacheStats.turnImageDeduped >= 2, `同轮应去重参考图与候选帧（>=2），实际 ${secondInspected.result.cacheStats.turnImageDeduped}`);

  // 验证 dedupVerifiedTimesMs 已记录且覆盖首/中/尾各子窗
  const primaryFrame = cand15.sampledFrames[0]!;
  assert.ok(
    Array.isArray(primaryFrame.dedupVerifiedTimesMs) && primaryFrame.dedupVerifiedTimesMs.length >= 3,
    `15s 连续单镜头应记录实测去重时刻 dedupVerifiedTimesMs，实际 ${JSON.stringify(primaryFrame.dedupVerifiedTimesMs)}`,
  );

  // 直接选用 [0, 4000)、[5000, 9000)、[11500, 14800) 任一子窗，auditMixedCutSelection 与 verifyShotSelectionBeforeRender 均为 verified，零补调 read_artifact！
  for (const [startMs, endMs] of [[0, 4000], [5000, 9000], [11500, 14800]] as const) {
    const durationMs = endMs - startMs;
    const audit = auditMixedCutSelection(runtime.database, blobs, turn.ctx, {
      workId: work.id,
      inputs: [clip15s.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs, durationMs, originalGain: 1 }],
    }, { userText: "对照参考图剪辑" });
    assert.equal(audit.status, "verified", `连续单镜头子窗 [${startMs}, ${endMs}) 应直接 verified，实际: ${JSON.stringify(audit.blockingIssues)}`);
    assert.equal(audit.blockingIssues.length, 0);
    assert.doesNotThrow(() => verifyShotSelectionBeforeRender(
      runtime.database,
      blobs,
      turn.ctx,
      buildSingleSegmentRenderProject(work.id, clip15s.ref, clip15s.sourceRef, startMs, durationMs),
      { userText: "对照参考图剪辑" },
    ));
  }

  // 清内存缓存后从磁盘收据冷读依然 verified
  clearShotSelectionMemoryCaches();
  const coldAudit = auditMixedCutSelection(runtime.database, blobs, turn.ctx, {
    workId: work.id,
    inputs: [clip15s.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 11500, durationMs: 3300, originalGain: 1 }],
  }, { userText: "对照参考图剪辑" });
  assert.equal(coldAudit.status, "verified", "清内存后重读磁盘持久收据仍应覆盖 [11500, 14800)");

  // === 2) 反例 3：显式 checkedTimesMs 绝不允许虚报被去重未发送的时刻 dt ===
  const directTimes = new Set(cand15.sampledFrames.map(f => f.timeMs));
  const dedupOnlyTime = primaryFrame.dedupVerifiedTimesMs!.find(t => !directTimes.has(t) && t >= 11500 && t < 14800)
    ?? primaryFrame.dedupVerifiedTimesMs!.find(t => !directTimes.has(t))!;
  assert.ok(typeof dedupOnlyTime === "number", "应存在被去重吸收但未直接发图的时刻 dt");

  // 2a) update_work_memory / validateShotDecisions 传 dt 必须拒绝
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now, { ownerId: owner, conversationId: conv.id }, work.id, [{
      shotLabel: "尾段特写",
      receiptId: cand15.receiptId,
      digest: clip15s.blobDigest,
      checkedTimesMs: [dedupOnlyTime],
      verdict: "selected",
      rationale: "试图虚报去重未实发时刻",
    }]),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /严禁虚报未看时刻/.test(err.message ?? ""),
    "update_work_memory(shotDecisions) 填被去重未实发的 dt 必须被拒绝",
  );

  // 2b) auditMixedCutSelection(shotSelections) 传 checkedTimesMs: [dt] 必须拒绝
  assert.throws(
    () => auditMixedCutSelection(runtime.database, blobs, turn.ctx, {
      workId: work.id,
      inputs: [clip15s.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 11500, durationMs: 3300, originalGain: 1 }],
    }, {
      userText: "对照参考图剪辑",
      shotSelections: [{
        segmentIndex: 0,
        receiptId: cand15.receiptId,
        checkedTimesMs: [dedupOnlyTime],
      }],
    }),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /直接实发真帧时刻/.test(err.message ?? ""),
    "shotSelections 中填被去重未实发的 dt 必须被拒绝",
  );

  // 2c) 正例对照：仅引 receiptId（不虚报 checkedTimesMs）覆盖 [11500, 14800) 可正常通过；真实发送时刻写入 validateShotDecisions 可通过
  const citeWithoutFakeTimes = auditMixedCutSelection(runtime.database, blobs, turn.ctx, {
    workId: work.id,
    inputs: [clip15s.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 11500, durationMs: 3300, originalGain: 1 }],
  }, {
    userText: "对照参考图剪辑",
    shotSelections: [{ segmentIndex: 0, receiptId: cand15.receiptId }],
  });
  assert.equal(citeWithoutFakeTimes.status, "verified");
  const validatedReal = validateShotDecisions(runtime.database, blobs, now, { ownerId: owner, conversationId: conv.id }, work.id, [{
    shotLabel: "连续主镜",
    receiptId: cand15.receiptId,
    digest: clip15s.blobDigest,
    checkedTimesMs: [primaryFrame.timeMs],
    verdict: "selected",
    rationale: "实发代表帧与参考图一致",
  }]);
  assert.equal(validatedReal.length, 1);
  assert.equal(validatedReal[0]!.visualVerified, true);

  // === 3) 反例 1：异镜必须拦 unverified_visual，且跨硬切同色异镜绝不互相背书 ===
  // 3a) 前 5s 蓝 + 后 5s 红双镜视频：仅采样/授权前 5s（[0, 5000]）
  const twoShotFacts = await probeVideoFile(twoShotPath);
  const firstHalfPlan = await planShotSelectionFrames(twoShotPath, twoShotFacts, {
    authorizedRanges: [{ startMs: 0, endMs: 5000 }],
    maxFrames: 4,
  });
  assert.ok(firstHalfPlan.frames.every(f => f.timeMs <= 5000), "仅授权前 5s 采样帧不得越界");
  assert.ok(
    firstHalfPlan.frames.every(f => (f.dedupVerifiedTimesMs ?? []).every(dt => dt <= 5000)),
    "仅授权前 5s 的 dedupVerifiedTimesMs 绝不可越出 5000ms",
  );
  recordVisualReadReceipt(runtime.database, blobs, now, turn.ctx, {
    workId: work.id,
    artifactId: twoShot.artifactId,
    revisionId: twoShot.revisionId,
    revisionNumber: 1,
    blobId: twoShot.blobId,
    blobDigest: twoShot.blobDigest,
    mediaKind: "video",
    visualAuthMode: "ranges",
    authorizedRangesMs: [{ startMs: 0, endMs: 5000 }],
    sampledFrames: firstHalfPlan.frames.map(f => ({
      timeMs: f.timeMs,
      role: f.role,
      reason: f.reason,
      frameDigest: `fd-${f.timeMs}`,
      width: 512,
      height: 288,
      bytes: 12000,
      sentAt: now,
      // 故意混入越权后镜时刻 7500ms，核验 recordVisualReadReceipt 与审计均严格拒绝越权背书
      dedupVerifiedTimesMs: [...(f.dedupVerifiedTimesMs ?? []), 7500],
    })),
    durationMs: twoShotFacts.videoDurationMs,
    hasAudio: true,
  });
  // 前镜 [500, 4500) 可通过，后镜 [6000, 9000) 必须拦截 unverified_visual！
  const twoShotFrontAudit = auditMixedCutSelection(runtime.database, blobs, turn.ctx, {
    workId: work.id,
    inputs: [twoShot.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 500, durationMs: 4000, originalGain: 1 }],
  }, { userText: "对照参考图剪辑" });
  assert.equal(twoShotFrontAudit.status, "verified");

  const twoShotBackAudit = auditMixedCutSelection(runtime.database, blobs, turn.ctx, {
    workId: work.id,
    inputs: [twoShot.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 6000, durationMs: 3000, originalGain: 1 }],
  }, { userText: "对照参考图剪辑" });
  assert.equal(twoShotBackAudit.status, "blocked");
  assert.ok(twoShotBackAudit.blockingIssues.some(b => b.code === "unverified_visual"), "双镜视频仅看前 5s 选后镜 [6000, 9000) 必须拦截 unverified_visual");
  assert.throws(
    () => verifyShotSelectionBeforeRender(
      runtime.database,
      blobs,
      turn.ctx,
      buildSingleSegmentRenderProject(work.id, twoShot.ref, twoShot.sourceRef, 6000, 3000),
      { userText: "对照参考图剪辑" },
    ),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
  );

  // 3b) 同色跨硬切反例：0-3s 蓝 -> 3-6s 红 -> 6-9s 蓝，验证第 1 镜绝不替第 3 镜背书
  const threeShotFacts = await probeVideoFile(threeShotPath);
  const threeShotPlan = await planShotSelectionFrames(threeShotPath, threeShotFacts, { maxFrames: 2 });
  assert.ok(threeShotPlan.detectedShotCount >= 3, `三镜硬切应检出 >=3 镜，实际 ${threeShotPlan.detectedShotCount}`);
  for (const frame of threeShotPlan.frames) {
    if (frame.timeMs < 3000) {
      assert.ok(
        (frame.dedupVerifiedTimesMs ?? []).every(dt => dt < 3000),
        `第 1 镜（蓝）的 dedupVerifiedTimesMs 绝不可跨红镜硬切吸收第 3 镜（同蓝）时刻，实际: ${JSON.stringify(frame.dedupVerifiedTimesMs)}`,
      );
    }
    if (frame.timeMs >= 6000) {
      assert.ok(
        (frame.dedupVerifiedTimesMs ?? []).every(dt => dt >= 6000),
        `第 3 镜的 dedupVerifiedTimesMs 绝不可跨硬切吸收第 1 镜时刻，实际: ${JSON.stringify(frame.dedupVerifiedTimesMs)}`,
      );
    }
  }

  // === 4) 反例 2：真实 Pi 入口调用 read_artifact(frameTimesMs: [1000]) 移窗至 [3000, 5000) 必须仍拦截 unverified_visual ===
  // 先结束手工 running 请求以便发起真实 Pi 回合执行 read_artifact 工具
  runtime.database.prepare("UPDATE requests SET state='completed' WHERE id=?").run(turn.requestId);
  let readArtifactImageCount = 0;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("read_artifact", asJsonArgs({
        artifactId: clipPointOnly.artifactId,
        revisionId: clipPointOnly.revisionId,
        frameTimesMs: [1000],
      })),
    ]),
    ctx => {
      const toolRes = ctx.messages.filter(m => m.role === "toolResult" && m.toolName === "read_artifact").at(-1);
      if (toolRes && Array.isArray(toolRes.content)) {
        readArtifactImageCount = toolRes.content.filter(b => b.type === "image").length;
      }
      return fauxAssistantMessage("已查看 1000ms 单帧。");
    },
  ]);
  await runtime.service.sendMessage(owner, conv.id, {
    commandId: newAgentId("cmd"),
    text: "请只看单点移窗反例15秒的第 1 秒画面。",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  await waitForTurnDone(runtime, owner, conv.id);
  assert.equal(readArtifactImageCount, 1, "单点 read_artifact([1000]) 应向模型发送 1 帧");

  const auditTurn = createTurn(runtime, owner, conv.id, "对照参考图剪辑。", now);
  const shiftedAudit = auditMixedCutSelection(runtime.database, blobs, auditTurn.ctx, {
    workId: work.id,
    inputs: [clipPointOnly.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 3000, durationMs: 2000, originalGain: 1 }],
  }, { userText: "对照参考图剪辑" });
  assert.equal(shiftedAudit.status, "blocked");
  assert.ok(
    shiftedAudit.blockingIssues.some(b => b.code === "unverified_visual"),
    "单点 read_artifact([1000]) 移窗至 [3000, 5000) 必须仍拦截 unverified_visual",
  );
  assert.throws(
    () => verifyShotSelectionBeforeRender(
      runtime.database,
      blobs,
      auditTurn.ctx,
      buildSingleSegmentRenderProject(work.id, clipPointOnly.ref, clipPointOnly.sourceRef, 3000, 2000),
      { userText: "对照参考图剪辑" },
    ),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
  );
  // 原点窗口 [500, 1500) 包含 1000ms 仍可正常通过
  const onPointAudit = auditMixedCutSelection(runtime.database, blobs, auditTurn.ctx, {
    workId: work.id,
    inputs: [clipPointOnly.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 500, durationMs: 1000, originalGain: 1 }],
  }, { userText: "对照参考图剪辑" });
  assert.equal(onPointAudit.status, "verified");
  assert.ok(refArt.artifactId);
});

test("S25-P4-B1: inspectShotCandidates 多候选有界并发预取保序确定性、同批重 digest 缓存复用与异常/中止快速停止", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p4-b1-parallel-"));
  const now = "2026-12-23T12:35:00.000Z";
  const owner = "alice";
  const runtime = await createTestRuntime(dir, now);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "P4-B1 有界并发与保序" }).conversation;
  const work = createWork(runtime.database, now, { ownerId: owner, conversationId: conv.id }, "多候选并发选镜");
  const blobs = runtime.production!.blobs;

  const colors = ["#b83227", "#2475b0", "#26ae60", "#d980fa", "#f39c12", "#16a085"];
  const clips = await Promise.all(
    colors.map(async (color, idx) => {
      const file = path.join(dir, `cand-${idx + 1}.mp4`);
      const bytes = await makeContinuousVideo(file, { color, durationSec: 2, size: "640x360", freqHz: 300 + idx * 40 });
      return seedMediaArtifact(runtime, owner, conv.id, work.id, `候选镜头${idx + 1}`, bytes, "video/mp4", 2000, now);
    }),
  );

  // 同批加入 6 个不同视频 + 第 7 个与第 1 个相同 revision/blob，验证严格保序 + 同批去重与缓存命中
  const batchRefs = [...clips.map(c => c.ref), clips[0]!.ref];
  const userText = "请查看全部候选视频并核对台词。";
  const turn = createTurn(runtime, owner, conv.id, userText, now);
  const asrCalledFiles: string[] = [];
  const res = await inspectShotCandidates(runtime.database, blobs, now, turn.ctx, {
    workId: work.id,
    candidates: batchRefs,
    maxFramesPerCandidate: 2,
  }, {
    userText,
    transcribe: async (file) => {
      asrCalledFiles.push(file);
      return { words: [{ text: "测试台词", offsetMs: 100, durationMs: 500 }], starts: [100], ends: [600] };
    },
  });

  // 1) 报告与媒体块顺序严格等于原始下标 0..6（C1..C7）
  assert.equal(res.result.candidates.length, 7);
  assert.deepEqual(
    res.result.candidates.map(c => c.candidateKey),
    ["C1", "C2", "C3", "C4", "C5", "C6", "C7"],
  );
  assert.deepEqual(
    res.result.candidates.map(c => (c.ref.kind === "artifact_revision" ? c.ref.revisionId : "")),
    batchRefs.map(r => r.revisionId),
  );

  // 验证 mediaBlocks 中出现的候选标签顺序严格单调递增 C1 -> C2 -> ... -> C7
  const blockCandOrder: number[] = [];
  for (const blk of res.blocks) {
    if (blk.type !== "text") continue;
    const match = /^\[C(\d+)\s+receipt=/u.exec(blk.text);
    if (match?.[1]) {
      const n = Number(match[1]);
      if (blockCandOrder.at(-1) !== n) blockCandOrder.push(n);
    }
  }
  assert.deepEqual(blockCandOrder, [1, 2, 3, 4, 5, 6, 7], `mediaBlocks 候选输出顺序必须严格保序，实际: ${JSON.stringify(blockCandOrder)}`);

  // 2) 同批重复候选 C7（与 C1 同 digest）必须复用 C1 落盘缓存且不重复调 ASR、且上下文去重命中
  assert.equal(asrCalledFiles.length, 6, "同批重复 digest 候选应复用 ASR 缓存，仅对 6 条不同视频调用 6 次 ASR");
  assert.ok(res.result.cacheStats.probeCacheHits >= 1, "同批重复候选应命中 probe 缓存");
  assert.ok(res.result.cacheStats.signalCacheHits >= 1, "同批重复候选应命中信号缓存");
  assert.ok(res.result.cacheStats.keyframeCacheHits >= 1, "同批重复候选应命中关键帧缓存");
  assert.ok(res.result.cacheStats.asrCacheHits >= 1, "同批重复候选应命中 ASR 缓存");
  assert.ok(res.result.cacheStats.turnImageDeduped >= 1, "同批重复候选 C7 应命中同轮上下文图片去重");

  // 验证媒体调度器真实触发并发（probe 或 ffmpeg 峰值并发 >= 2，且绝不超过调度器上限）
  const stats = getMediaSchedulerStats();
  assert.ok(
    stats.probe.peakActive >= 2 || stats.ffmpeg.peakActive >= 2,
    `有界并发应实际重叠执行 probe/ffmpeg，统计: ${JSON.stringify(stats)}`,
  );
  assert.ok(stats.probe.peakActive <= stats.probe.limit);
  assert.ok(stats.ffmpeg.peakActive <= stats.ffmpeg.limit);
  assert.ok(stats.asr.peakActive <= stats.asr.limit);

  // 3) 已取消信号立即抛出 AbortError
  const ac = new AbortController();
  ac.abort("user_stopped");
  await assert.rejects(
    () => inspectShotCandidates(runtime.database, blobs, now, turn.ctx, {
      workId: work.id,
      candidates: [clips[0]!.ref, clips[1]!.ref],
      forceRefresh: true,
    }, { userText, signal: ac.signal }),
    (err: Error) => err.name === "AbortError",
  );

  // 4) 任一候选为坏视频时立即按原 INVALID_INPUT 语义抛出并中止后续未启动候选
  const corruptArt = seedMediaArtifact(runtime, owner, conv.id, work.id, "损坏视频", Buffer.from("not-a-valid-mp4-binary"), "video/mp4", 2000, now);
  let asrAfterCorrupt = 0;
  await assert.rejects(
    () => inspectShotCandidates(runtime.database, blobs, now, turn.ctx, {
      workId: work.id,
      candidates: [corruptArt.ref, clips[2]!.ref, clips[3]!.ref, clips[4]!.ref, clips[5]!.ref],
      forceRefresh: true,
    }, {
      userText,
      transcribe: async () => {
        asrAfterCorrupt += 1;
        return { words: [], starts: [], ends: [] };
      },
    }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && /候选视频无法解码/.test(err.message),
  );
  assert.ok(asrAfterCorrupt <= 2, `坏候选抛出致命异常后应快速中止后续未启动任务，实际 ASR 启动次数: ${asrAfterCorrupt}`);

  // 4b) B1 审计回归：有效视频在 idx=0、损坏视频在非首位 idx=1 时，在途 idx=0 被内部 batchAbort 连带取消产生的普通 AbortError 绝不得覆盖 idx=1 的真实 AgentToolError("INVALID_INPUT")
  await assert.rejects(
    () => inspectShotCandidates(runtime.database, blobs, now, turn.ctx, {
      workId: work.id,
      candidates: [clips[2]!.ref, corruptArt.ref, clips[3]!.ref],
      forceRefresh: true,
    }, { userText }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && /候选视频无法解码/.test(err.message),
    "非首位损坏候选抛出 AgentToolError(INVALID_INPUT) 时，绝不能被在途 idx=0 的内部连带 AbortError 覆盖",
  );
});
