import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { clearShotSelectionMemoryCaches } from "../src/server/agent/director/shot-selection.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const ownerId = "owner-pi-details";
const nowIso = "2026-12-22T08:00:00.000Z";

async function makeClip(outFile: string): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=green:s=320x180:r=24:d=2.0",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=2.0",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outFile,
  ]);
  return readFile(outFile);
}

test("inspect_shot_candidates 私有回执 details 投影非敏感 cacheStats 计数与分阶段毫秒且不进模型块", { timeout: 60_000 }, async (t: TestContext) => {
  clearShotSelectionMemoryCaches();
  const dir = await mkdtemp(path.join(tmpdir(), "frame-pi-shot-details-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "选镜 details 投影" }).conversation;
  const work = seedConfirmedWork(runtime.database, nowIso, { ownerId, conversationId: conv.id }, "选镜 details 投影");
  const clipBuf = await makeClip(path.join(dir, "cand.mp4"));
  const blob = runtime.production!.blobs.persist(ownerId, conv.id, clipBuf, "video/mp4", 2000);
  const content = { format: "media" as const, blobId: blob.id, mimeType: "video/mp4" as const, durationMs: 2000 };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const digest = digestOf(content);
  const db = runtime.database;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)")
    .run(artifactId, conv.id, ownerId, "候选视频", "video", work.workId, revisionId, nextSeq(db, "artifacts", conv.id), nowIso, nowIso);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,1,NULL,'production_output',?,?,?)")
    .run(revisionId, artifactId, digest, canonicalJson(content), nowIso);

  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const userText = "请抽帧检查这条候选视频画面和台词后再剪辑。";
  insertMessage(db, nowIso, {
    id: msgId, ownerId, conversationId: conv.id, requestId: reqId, role: "user",
    kind: "chat", state: "completed", text: userText, target: null,
    references: emptyReferences(), uploads: [], createdSeq: nextSeq(db, "messages", conv.id),
  });
  insertQueuedRequest(db, nowIso, {
    id: reqId, ownerId, conversationId: conv.id, commandId: newAgentId("cmd"), messageId: msgId,
    text: userText, target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(db, conv.id),
  });
  db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(reqId);

  const ctx = {
    actorId: ownerId,
    conversationId: conv.id,
    requestId: reqId,
    executionEpoch: 1,
    target: { workId: work.workId },
    actionSourceMessageId: msgId,
    toolCallId: newAgentId("tc"),
  } as unknown as RequestContext;

  let asrCalls = 0;
  const stubTranscribe = async () => {
    asrCalls += 1;
    return {
      words: [{ text: "测试台词", offsetMs: 100, durationMs: 800 }],
      starts: [100],
      ends: [900],
      uncertainMs: [],
    };
  };
  const businessTools = new BusinessTools(
    db,
    () => nowIso,
    () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() }),
    undefined,
    runtime.production!.blobs,
    undefined,
    runtime.production,
    undefined,
    false,
    undefined,
    undefined,
    stubTranscribe,
  );
  const holder = { current: { ...ctx } };
  const toolDefs = buildAgentTools(holder, businessTools, { blobs: runtime.production!.blobs });
  const inspectTool = toolDefs.find(def => def.name === "inspect_shot_candidates");
  assert.ok(inspectTool, "必须存在 inspect_shot_candidates 工具");

  const ref = { kind: "artifact_revision" as const, artifactId, revisionId, digest };
  const first = await inspectTool.execute(
    newAgentId("tc1"),
    { workId: work.workId, candidates: [ref], maxFramesPerCandidate: 2, includeVisualFrames: true, includeDialogue: true },
    undefined,
    undefined,
    undefined as never,
  );
  const firstDetails = first.details as { cacheStats?: Record<string, unknown> };
  assert.ok(firstDetails.cacheStats, "details 必须投影 cacheStats");
  const expectedDetailKeys = [
    "asrCacheHits",
    "asrMs",
    "keyframeCacheHits",
    "keyframeMs",
    "probeCacheHits",
    "probeMs",
    "signalCacheHits",
    "signalMs",
    "turnImageDeduped",
  ];
  assert.deepEqual(Object.keys(firstDetails.cacheStats).sort(), expectedDetailKeys);
  for (const key of expectedDetailKeys) {
    const val: unknown = firstDetails.cacheStats[key];
    assert.equal(typeof val, "number", `details.cacheStats.${key} 须为非敏感数值`);
    assert.ok(Number.isFinite(val as number) && (val as number) >= 0, `details.cacheStats.${key} 不得为负`);
  }

  // 模型块 blocks[0] 仍仅含 4 个既有缓存计数，绝不泄露分阶段耗时或 probeCacheHits，也不多发块。
  const modelTextBlock = first.content[0];
  assert.equal(modelTextBlock?.type, "text");
  const modelJson = JSON.parse((modelTextBlock as { type: "text"; text: string }).text) as { cacheStats: Record<string, unknown> };
  assert.deepEqual(
    Object.keys(modelJson.cacheStats).sort(),
    ["asrCacheHits", "keyframeCacheHits", "signalCacheHits", "turnImageDeduped"],
    "发给模型的文本块不得附加分阶段耗时或 probeCacheHits",
  );
  const firstImageCount = first.content.filter(b => b.type === "image").length;
  assert.ok(firstImageCount >= 1, "首次调用应发低清关键帧");

  // 同轮第二次调用命中本地缓存与去重，details.cacheStats 同步体现命中计数且不重复发图。
  const second = await inspectTool.execute(
    newAgentId("tc2"),
    { workId: work.workId, candidates: [ref], maxFramesPerCandidate: 2, includeVisualFrames: true, includeDialogue: true },
    undefined,
    undefined,
    undefined as never,
  );
  const secondDetails = second.details as { cacheStats?: Record<string, number> };
  assert.ok(secondDetails.cacheStats);
  assert.ok(secondDetails.cacheStats.probeCacheHits! >= 1);
  assert.ok(secondDetails.cacheStats.signalCacheHits! >= 1);
  assert.ok(secondDetails.cacheStats.keyframeCacheHits! >= 1);
  assert.ok(secondDetails.cacheStats.asrCacheHits! >= 1);
  assert.ok(secondDetails.cacheStats.turnImageDeduped! >= 1);
  assert.equal(asrCalls, 1, "二次调用应直接命中 ASR 缓存不重复识别");
  assert.equal(second.content.filter(b => b.type === "image").length, 0, "同轮重复调用不应多发图片块");
});
