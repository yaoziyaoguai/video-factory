import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getArtifactRow,
  insertRevision,
  resolveSpec,
  rowToArtifactRevision,
  type QuoteCatalog,
} from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { parseCreationState, requireWork } from "../src/server/agent/creative-work.js";
import { classifyProviderFailure, noticeFor, safeErrorText } from "../src/server/agent/executor.js";
import { createSubtitle } from "../src/server/agent/subtitle-service.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

test("P0-1 回归：上游 429/401/404/5xx 分类提示与脱敏日志标签不回显敏感原文", () => {
  const freeTier429 =
    '429 [{"error":{"code":429,"message":"You exceeded your current quota, limit: 0, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier secret=sk-leak-123"}}]';
  assert.equal(classifyProviderFailure(freeTier429)?.category, "quota_exceeded");
  const quotaNotice = noticeFor("failed", null, freeTier429)!;
  assert.match(quotaNotice, /^本回合执行失败/);
  assert.match(quotaNotice, /配额耗尽|免费层/);
  assert.doesNotMatch(quotaNotice, /sk-leak-123/);
  assert.equal(safeErrorText(freeTier429), "本回合执行失败 [category=quota_exceeded]");

  const rateLimit429 = "429 Too Many Requests: rate_limit_exceeded";
  assert.equal(classifyProviderFailure(rateLimit429)?.category, "rate_limited");
  assert.equal(safeErrorText(rateLimit429), "本回合执行失败 [category=rate_limited]");

  const auth401 = "401 UNAUTHENTICATED: API key not valid (AIzaSySecret)";
  assert.equal(classifyProviderFailure(auth401)?.category, "auth_failed");
  assert.doesNotMatch(noticeFor("failed", null, auth401)!, /AIzaSySecret/);
  assert.equal(safeErrorText(auth401), "本回合执行失败 [category=auth_failed]");

  const missing404 = "404 NOT_FOUND: models/missing-model is not found for API version";
  assert.equal(classifyProviderFailure(missing404)?.category, "model_not_found");
  assert.equal(safeErrorText(missing404), "本回合执行失败 [category=model_not_found]");

  const upstream503 = "503 UNAVAILABLE: The model is overloaded";
  assert.equal(classifyProviderFailure(upstream503)?.category, "upstream_unavailable");
  assert.equal(safeErrorText(upstream503), "本回合执行失败 [category=upstream_unavailable]");

  // 未知文本保持原通用兜底与零泄漏行为
  assert.equal(classifyProviderFailure("unexpected internal blob"), null);
  assert.equal(noticeFor("failed", null, "unexpected internal blob"), "本回合执行失败，已提交的内容保持不变；请稍后重试。");
  assert.equal(safeErrorText("unexpected internal blob"), "本回合执行失败");
  assert.equal(safeErrorText("Request timed out."), "Request timed out.");
});

test("P1-1 回归：prepare_production 遇到未注册 render(code_project) 时明确点名 operationId 并指引 render_project", () => {
  const emptyCatalog: QuoteCatalog = {};
  assert.throws(
    () =>
      resolveSpec(
        {
          workId: "wrk-1",
          title: "测试合包提案",
          operations: [
            {
              operationId: "op-code-render",
              kind: "render",
              model: null,
              inputs: [],
              parameters: {
                assembly: "code_project",
                projectRevision: { artifactId: "art-proj", revisionId: "rev-proj" },
                entrypoint: { argv: ["node", "render.mjs"] },
                outputPath: "out.mp4",
                expectedMediaKind: "video",
                format: "mp4",
                width: 1280,
                height: 720,
                fps: 30,
              },
              outputSlot: "final",
              maxCreateAttempts: 1,
            },
          ],
          finalOutput: { operationId: "op-code-render", outputSlot: "final" },
          maxSpend: { currency: "CNY", amountMinor: 0 },
          inputSources: [],
          reviewInputs: [],
          purpose: "draft",
          scope: "测试单条代码渲染",
        },
        emptyCatalog,
        { requestId: "req-1", messageId: "msg-1" },
        [],
        [],
        { trusted: new Map() },
        new Map(),
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /op-code-render/);
      assert.match(err.message, /code_project/);
      assert.match(err.message, /没有本地可信目录条目，不能准备制作提案/);
      assert.match(err.message, /render_project/);
      return true;
    },
  );
});

test("P2-8 回归：成片绑定单条 TTS 词边界配音时直接复用词级字幕不跑 ASR 且不产生重复未确认字幕项", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-p2-8-"));
  const savedAsr = process.env.FRAME_ASR_HOME;
  // 指向不存在目录：若误调 ASR 会立刻抛 CAPABILITY_UNAVAILABLE，可硬证零 ASR 调用。
  process.env.FRAME_ASR_HOME = path.join(root, "missing-asr");
  t.after(() => {
    if (savedAsr === undefined) delete process.env.FRAME_ASR_HOME;
    else process.env.FRAME_ASR_HOME = savedAsr;
    return rm(root, { recursive: true, force: true });
  });

  const runtime = await buildLocalRuntime(root);
  t.after(async () => { await runtime.close(); });
  const db = runtime.database;
  const owner = "editor";
  const clock = () => "2026-12-06T05:00:00.000Z";
  const now = clock();
  const conversationId = runtime.service.createConversation(owner, { commandId: "conv-sub", title: "字幕复用" }).conversation.id;
  const { workId, groupId, itemId } = seedConfirmedWork(db, now, { ownerId: owner, conversationId });

  const audioFile = path.join(root, "dub.mp3");
  const videoFile = path.join(root, "cut.mp4");
  await writeFile(audioFile, "ID3-fake-mp3");
  await writeFile(videoFile, "ftypisom-fake-mp4");
  const audioBlob = await runtime.production!.blobs.persistFromFileAsync(owner, conversationId, audioFile, "audio/mpeg", 2000);
  const videoBlob = await runtime.production!.blobs.persistFromFileAsync(owner, conversationId, videoFile, "video/mp4", 6000);

  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run("art-dub", conversationId, owner, "旁白配音", "audio", workId, nextSeq(db, "artifacts", conversationId), now, now);
  const dubRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, "art-dub")!,
    null,
    {
      title: "旁白配音",
      kind: "audio",
      content: {
        format: "media",
        blobId: audioBlob.id,
        mimeType: "audio/mpeg",
        durationMs: 2000,
        dub: {
          voice: "zh-CN-XiaoxiaoNeural",
          rate: "+0%",
          granularity: "word",
          text: "日落，慢饮。",
          boundaries: [
            { text: "日落，", offsetMs: 100, durationMs: 800 },
            { text: "慢饮。", offsetMs: 950, durationMs: 850 },
          ],
        },
      },
    },
    null,
    "delivered",
  );

  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run("art-video", conversationId, owner, "6秒成片", "video", workId, nextSeq(db, "artifacts", conversationId), now, now);
  const videoRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, "art-video")!,
    null,
    {
      title: "6秒成片",
      kind: "video",
      content: { format: "media", blobId: videoBlob.id, mimeType: "video/mp4", durationMs: 6000 },
    },
    null,
    "delivered",
    {
      workId,
      groupId,
      itemId,
      inputSources: [{ kind: "artifact_revision", artifactId: "art-dub", revisionId: dubRev.id, digest: dubRev.digest }],
      reviewInputs: [],
      purpose: "draft",
    },
  );

  // 第一次为成片生成字幕：应直接继承绑定 TTS 词边界，不跑 ASR。
  const first = await createSubtitle(db, runtime.production!.blobs, clock, owner, workId, {
    commandId: "cmd-sub-1",
    expectedRevision: requireWork(db, owner, conversationId, workId).revision,
    source: { artifactId: "art-video", revisionId: videoRev.id },
    stylePreset: "clean_bottom",
  });
  const firstRevRow = db.prepare("SELECT * FROM artifact_revisions WHERE id = ?").get(first.artifact.revisionId) as Parameters<typeof rowToArtifactRevision>[0];
  const firstContent = rowToArtifactRevision(firstRevRow).content;
  assert.equal(firstContent.format, "subtitles");
  if (firstContent.format === "subtitles") {
    assert.equal(firstContent.alignment, "tts_word");
    assert.equal(firstContent.cues.map(c => c.text).join(""), "日落，慢饮。");
  }

  // 第二次为同一作品再次生成（未认可前）：复用已有字幕产物升版为 v2，不新建第二个重复字幕项。
  const second = await createSubtitle(db, runtime.production!.blobs, clock, owner, workId, {
    commandId: "cmd-sub-2",
    expectedRevision: requireWork(db, owner, conversationId, workId).revision,
    source: { artifactId: "art-video", revisionId: videoRev.id },
    stylePreset: "cinema_bilingual",
  });
  assert.equal(second.artifact.artifactId, first.artifact.artifactId);
  assert.equal(second.revisionNumber, 2);
  const subtitleGroup = parseCreationState(requireWork(db, owner, conversationId, workId)).groups.find(g => g.title === "字幕");
  assert.equal(subtitleGroup?.items.length, 1);
});
