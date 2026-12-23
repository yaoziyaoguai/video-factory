import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { InputRef, MediaContent } from "../src/shared/agent/generated/contracts.js";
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
import { planShotSelectionFrames } from "../src/server/agent/director/frame-sampling.js";
import {
  clearShotSelectionMemoryCaches,
  inspectShotCandidates,
} from "../src/server/agent/director/shot-selection.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { newAgentId } from "../src/server/agent/util.js";

const runExec = promisify(execFile);
const defaultSkillsRoot = path.resolve(import.meta.dirname, "../skills");
const FAUX_PROVIDER = "faux-p6-director";
const FAUX_MODEL = "faux-p6-v1";
const FAUX_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_MODEL,
    connectionId: "offline-p6",
    configurationRevisionId: "p6-s1-b1-test",
  },
  name: "Faux P6 Director",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 P6-S1-B1 复合多镜子镜头核验测试",
  isDefault: true,
};

type RevisionMediaRef = Extract<InputRef, { kind: "artifact_revision" }>;

const SIX_SHOT_COLORS = [
  { color: "0x1e40af", durationSec: 2.0 }, // #1 蓝
  { color: "0xdc2626", durationSec: 2.0 }, // #2 红
  { color: "0x16a34a", durationSec: 2.0 }, // #3 绿
  { color: "0xeab308", durationSec: 2.0 }, // #4 黄
  { color: "0x9333ea", durationSec: 2.0 }, // #5 紫
  { color: "0x06b6d4", durationSec: 2.0 }, // #6 青
] as const;

/** 用纯 FFmpeg 合成 6 镜异色复合视频（每镜 2s 带平滑横移色块，确保 0 冻结、6 段高对比硬切）。 */
async function makeSixShotCompositeVideo(outFile: string, size = "640x360"): Promise<Buffer> {
  const totalSec = SIX_SHOT_COLORS.reduce((sum, s) => sum + s.durationSec, 0);
  const args = ["-nostdin", "-y", "-v", "error"];
  for (const seg of SIX_SHOT_COLORS) {
    args.push("-f", "lavfi", "-i", `color=c=${seg.color}:s=${size}:r=24:d=${seg.durationSec.toFixed(2)}`);
  }
  args.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=16000:duration=${totalSec.toFixed(2)}`);
  const perSegFilters = SIX_SHOT_COLORS.map((_, idx) =>
    `[${idx}:v]drawbox=x=40:y=60:w=120:h=240:color=white@0.75:t=fill,scroll=horizontal=0.03[v${idx}]`,
  ).join(";");
  const concatInputs = SIX_SHOT_COLORS.map((_, idx) => `[v${idx}]`).join("");
  args.push(
    "-filter_complex",
    `${perSegFilters};${concatInputs}concat=n=${SIX_SHOT_COLORS.length}:v=1:a=0[v]`,
    "-map",
    "[v]",
    "-map",
    `${SIX_SHOT_COLORS.length}:a`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-shortest",
    outFile,
  );
  await runExec("ffmpeg", args);
  return readFile(outFile);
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

function seedVideoArtifact(
  runtime: AgentRuntime,
  owner: string,
  convId: string,
  workId: string,
  title: string,
  bytes: Buffer,
  durationMs: number,
  now: string,
): {
  artifactId: string;
  revisionId: string;
  blobId: string;
  blobDigest: string;
  ref: RevisionMediaRef;
} {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist(owner, convId, bytes, "video/mp4", durationMs);
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'video', ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, owner, title, workId, nextSeq(runtime.database, "artifacts", convId), now, now);
  const artifact = getArtifactRow(runtime.database, owner, artifactId)!;
  const content: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType: "video/mp4",
    durationMs,
    upload: { fileName: `${title}.mp4`, sizeBytes: blob.size_bytes, rights: "owned_or_licensed" },
  };
  const rev = insertRevision(
    runtime.database,
    now,
    artifact,
    null,
    { title, kind: "video", content },
    null,
    "user_upload",
  );
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  return {
    artifactId,
    revisionId: rev.id,
    blobId: blob.id,
    blobDigest: blob.digest,
    ref: { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest },
  };
}

function createTurnContext(runtime: AgentRuntime, owner: string, convId: string, text: string, now: string): RequestContext {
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
  return {
    actorId: owner,
    conversationId: convId,
    requestId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: messageId,
    toolCallId: newAgentId("tc"),
  } as unknown as RequestContext;
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

test("S25-P6-S1-B1: 6 镜复合视频默认 inspect_shot_candidates 自动全覆盖 6 镜、不截断 cleanWindowsMs、逐帧绑定 shot=#N/window 且缓存键为 v:4", async (t: TestContext) => {
  clearShotSelectionMemoryCaches();
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p6-"));
  const now = "2026-12-23T14:00:00.000Z";
  const owner = "owner_p6_director";
  const runtime = await createTestRuntime(dir, now);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "P6 复合多镜子镜头核验" }).conversation;
  const work = createWork(runtime.database, now, { ownerId: owner, conversationId: conv.id }, "测试多镜合集作品");
  const blobs = runtime.production!.blobs;

  const videoPath = path.join(dir, "six-shots-composite.mp4");
  const bytes = await makeSixShotCompositeVideo(videoPath);
  const facts = await probeVideoFile(videoPath);
  const clip = seedVideoArtifact(runtime, owner, conv.id, work.id, "多镜合集素材", bytes, facts.videoDurationMs, now);

  // 1) 直接校验 planShotSelectionFrames：6 镜全带 detectedShots 与 shotWindowMs，且显式/疑点/边界帧按半开区间归属正确子镜头
  const directPlan = await planShotSelectionFrames(blobs.filePath(clip.blobDigest), facts, {
    maxFrames: 8,
    explicitTimesMs: [1958, 2000],
  });
  assert.ok(directPlan.detectedShots, "planShotSelectionFrames 必须返回 detectedShots");
  assert.equal(directPlan.detectedShots!.length, 6, `应识别 6 个子镜头，实际 ${JSON.stringify(directPlan.detectedShots)}`);
  const cut2Start = directPlan.detectedShots![1]!.startMs;
  assert.equal(cut2Start, 2000, `第 2 镜精确切点应为 2000ms，实际 ${cut2Start}`);
  const explicitBefore = directPlan.frames.find(f => f.timeMs === 1958);
  const explicitAtCut = directPlan.frames.find(f => f.timeMs === 2000);
  assert.ok(explicitBefore && explicitAtCut, "显式时间点帧必须保留");
  assert.equal(explicitBefore.shotIndex, 1, "切点前帧 cut.beforeMs 必须归属第 1 镜");
  assert.deepEqual(explicitBefore.shotWindowMs, { startMs: 0, endMs: 2000 });
  assert.equal(explicitAtCut.shotIndex, 2, "切点帧 cut.atMs 必须归属新镜头 #2");
  assert.equal(explicitAtCut.shotWindowMs?.startMs, 2000);
  for (const frame of directPlan.frames) {
    assert.ok(typeof frame.shotIndex === "number" && frame.shotIndex >= 1 && frame.shotIndex <= 6);
    assert.ok(frame.shotWindowMs && frame.shotWindowMs.endMs > frame.shotWindowMs.startMs);
  }

  // 1b) 校验 suspect 帧在预算内（6 镜锚点 + 1 疑点帧 = 7 <= 8）同样补齐 shotIndex 与 shotWindowMs
  const suspectPlan = await planShotSelectionFrames(blobs.filePath(clip.blobDigest), facts, {
    maxFrames: 8,
    suspectTimesMs: [6200],
  });
  const suspectShot4 = suspectPlan.frames.find(f => f.role === "suspect" && f.timeMs === 6200);
  assert.ok(suspectShot4, `疑点时间点帧必须保留，实际 frames=${JSON.stringify(suspectPlan.frames)}`);
  assert.equal(suspectShot4.shotIndex, 4, "6200ms 疑点帧必须归属第 4 镜");
  assert.ok(suspectShot4.shotWindowMs && suspectShot4.shotWindowMs.startMs <= 6200 && suspectShot4.shotWindowMs.endMs > 6200);

  // 2) 在磁盘预埋旧版 v:3 缓存文件（缺 shotIndex/shotWindowMs），验证升版 v:4 后不会误命中旧缓存
  const cacheDir = path.join(path.dirname(blobs.transferRoot), "director-shot-cache");
  await mkdir(cacheDir, { recursive: true });
  const keyBase = {
    blobDigest: clip.blobDigest,
    ranges: null,
    explicitOnly: null,
    explicit: null,
    suspectRanges: null,
    suspectTimes: null,
    maxFrames: 6,
  };
  const v3Hash = sha256Hex(JSON.stringify({ v: 3, ...keyBase }));
  const v4Hash = sha256Hex(JSON.stringify({ v: 4, ...keyBase }));
  const v3CachePath = path.join(cacheDir, `kf_${v3Hash}.json`);
  const v4CachePath = path.join(cacheDir, `kf_${v4Hash}.json`);
  await writeFile(
    v3CachePath,
    JSON.stringify({
      blobDigest: clip.blobDigest,
      plan: { frames: [], clampedRanges: [], detectedShotCount: 1, suspectCount: 0, deduplicatedCount: 0, scannedFrameCount: 0 },
      frames: [{
        timeMs: 500,
        role: "shot_anchor",
        reason: "legacy_v3_poison",
        frameDigest: "deadbeef00000000",
        width: 512,
        height: 288,
        bytes: 12,
        mimeType: "image/jpeg",
        dataBase64: "AAAA",
      }],
    }),
    "utf8",
  );

  // 3) 不传 maxFramesPerCandidate 调用默认 inspect_shot_candidates
  const ctx = createTurnContext(runtime, owner, conv.id, "请核验这段多镜合集素材的全部子镜头", now);
  const deliveredFrameKeys = new Set<string>();
  const inspected = await inspectShotCandidates(
    runtime.database,
    blobs,
    now,
    ctx,
    {
      workId: work.id,
      candidates: [clip.ref],
      includeVisualFrames: true,
      includeDialogue: false,
    },
    {
      userText: "请核验这段多镜合集素材的全部子镜头",
      deliveredFrameKeys,
    },
  );

  assert.equal(inspected.result.candidates.length, 1);
  const cand = inspected.result.candidates[0]!;
  // 自适应上限不被 4 截断，覆盖全部 6 个子镜头
  assert.equal(cand.sampledFrames.length, 6, `应自动抽取 6 帧覆盖全部 6 镜，实际 ${cand.sampledFrames.length}`);
  assert.deepEqual(
    cand.sampledFrames.map(f => f.shotIndex),
    [1, 2, 3, 4, 5, 6],
    `sampledFrames 必须按序绑定 shotIndex 1..6，实际 ${JSON.stringify(cand.sampledFrames)}`,
  );
  // cleanWindowsMs 不被截断到 4 段
  assert.equal(cand.localSignals.cleanWindowsMs.length, 6, `cleanWindowsMs 应保留全部 6 段，实际 ${JSON.stringify(cand.localSignals.cleanWindowsMs)}`);
  // detectedShots 返回 6 项并关联对应 sampledFrames 时间点
  assert.equal(cand.localSignals.detectedShots.length, 6, `detectedShots 应返回 6 项，实际 ${JSON.stringify(cand.localSignals.detectedShots)}`);
  for (let i = 0; i < 6; i++) {
    const shot = cand.localSignals.detectedShots[i]!;
    const frame = cand.sampledFrames[i]!;
    assert.equal(shot.shotIndex, i + 1);
    assert.equal(shot.durationMs, shot.endMs - shot.startMs);
    assert.equal(shot.anchorTimeMs, frame.timeMs);
    assert.deepEqual(frame.shotWindowMs, { startMs: shot.startMs, endMs: shot.endMs });
    assert.ok(frame.timeMs >= shot.startMs && frame.timeMs < shot.endMs, `帧时间 ${frame.timeMs} 应落在子镜头 [${shot.startMs}, ${shot.endMs})`);
  }

  // 逐张图像前文本块必须绑定 shot=#1..#6 与 window=start..endMs，且绝不伪造 [Image: original ...]
  const imageIndices: number[] = [];
  for (let bi = 0; bi < inspected.blocks.length; bi++) {
    if (inspected.blocks[bi]!.type === "image") imageIndices.push(bi);
  }
  assert.equal(imageIndices.length, 6, `应返回 6 张图像块，实际 ${imageIndices.length}`);
  for (let i = 0; i < 6; i++) {
    const imgIdx = imageIndices[i]!;
    const prevBlock = inspected.blocks[imgIdx - 1];
    assert.ok(prevBlock && prevBlock.type === "text", "每张图前必须有对应说明文本块");
    assert.doesNotMatch(prevBlock.text, /^\[Image:\s*original/i, "绝不可伪造 [Image: original ...] 行");
    const frame = cand.sampledFrames[i]!;
    const expectedTag = `shot=#${frame.shotIndex} window=${frame.shotWindowMs!.startMs}..${frame.shotWindowMs!.endMs}ms`;
    assert.ok(
      prevBlock.text.includes(expectedTag),
      `图像 #${i + 1} 前文本块应含 "${expectedTag}"，实际 "${prevBlock.text}"`,
    );
    assert.ok(prevBlock.text.includes(`t=${frame.timeMs}ms`));
  }

  // 校验磁盘缓存键已升级为 v:4（跳过预埋的 v:3 毒化缓存并落盘 v:4 完整元数据）
  const v4Json = JSON.parse(await readFile(v4CachePath, "utf8")) as {
    frames: Array<{ shotIndex?: number; shotWindowMs?: { startMs: number; endMs: number } }>;
  };
  assert.equal(v4Json.frames.length, 6);
  for (let i = 0; i < 6; i++) {
    assert.equal(v4Json.frames[i]!.shotIndex, i + 1);
    assert.ok(v4Json.frames[i]!.shotWindowMs && v4Json.frames[i]!.shotWindowMs!.endMs > v4Json.frames[i]!.shotWindowMs!.startMs);
  }

  // 校验持久化收据中的 sampledFrames 同样准确保留 shotIndex=1..6 与 shotWindowMs
  const receiptCachePath = path.join(cacheDir, `receipts_${sha256Hex(`${owner}\0${conv.id}\0${work.id}`)}.json`);
  const savedReceipts = JSON.parse(await readFile(receiptCachePath, "utf8")) as Array<{
    receiptId: string;
    sampledFrames: Array<{ timeMs: number; shotIndex?: number; shotWindowMs?: { startMs: number; endMs: number } }>;
  }>;
  const savedCandReceipt = savedReceipts.find(r => r.receiptId === cand.receiptId);
  assert.ok(savedCandReceipt, "落盘收据必须包含本候选 receiptId");
  assert.deepEqual(
    savedCandReceipt.sampledFrames.map(f => f.shotIndex),
    [1, 2, 3, 4, 5, 6],
  );
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(savedCandReceipt.sampledFrames[i]!.shotWindowMs, cand.sampledFrames[i]!.shotWindowMs);
  }

  // 4) 同轮去重复用场景：再次调用 inspect_shot_candidates，去重提示文本块同样携带 shot=#N 与 window=start..endMs
  const second = await inspectShotCandidates(
    runtime.database,
    blobs,
    now,
    ctx,
    {
      workId: work.id,
      candidates: [clip.ref],
      includeVisualFrames: true,
      includeDialogue: false,
    },
    {
      userText: "请核验这段多镜合集素材的全部子镜头",
      deliveredFrameKeys,
    },
  );
  assert.equal(second.result.cacheStats.keyframeCacheHits, 1);
  assert.equal(second.result.cacheStats.turnImageDeduped, 6);
  const dedupTextBlocks = second.blocks.slice(1).filter(b => b.type === "text");
  assert.equal(dedupTextBlocks.length, 6);
  for (let i = 0; i < 6; i++) {
    const frame = second.result.candidates[0]!.sampledFrames[i]!;
    const expectedTag = `shot=#${frame.shotIndex} window=${frame.shotWindowMs!.startMs}..${frame.shotWindowMs!.endMs}ms`;
    assert.ok(dedupTextBlocks[i]!.text.includes(expectedTag), `去重文本块应含 "${expectedTag}"，实际 "${dedupTextBlocks[i]!.text}"`);
  }

  // 5) 显式传入 maxFramesPerCandidate: 2 时仍严格尊重调用方上限，同时 detectedShots 与 cleanWindowsMs 仍完整保留 6 镜
  const capped = await inspectShotCandidates(
    runtime.database,
    blobs,
    now,
    ctx,
    {
      workId: work.id,
      candidates: [clip.ref],
      includeVisualFrames: true,
      includeDialogue: false,
      maxFramesPerCandidate: 2,
    },
    {
      userText: "请抽 2 帧快览",
      deliveredFrameKeys: new Set<string>(),
    },
  );
  const cappedCand = capped.result.candidates[0]!;
  assert.equal(cappedCand.sampledFrames.length, 2, "显式 maxFramesPerCandidate=2 必须严格遵守");
  assert.equal(cappedCand.localSignals.cleanWindowsMs.length, 6);
  assert.equal(cappedCand.localSignals.detectedShots.length, 6);
  assert.equal(
    cappedCand.localSignals.detectedShots.filter(s => s.anchorTimeMs !== null).length,
    2,
    "仅被采样的 2 个子镜头应关联非空 anchorTimeMs",
  );
});
