import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { CreateSubtitleTrack, MediaContent, RevisionRef, SubtitleCues, SubtitleTrack } from "../src/shared/agent/generated/contracts.js";
import { getArtifactRow, getRevisionRow, insertRevision, rowToArtifactRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { recordWorkReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import {
  applyShortAudioSubtitleReference,
  createSubtitle,
  editSubtitles,
  renderedCues,
  resolvedSubtitle,
} from "../src/server/agent/subtitle-service.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runFfmpeg = promisify(execFile);

const STUB_ASR_PYTHON = `#!/bin/sh
echo "$$ $4" >> "$FRAME_TEST_SUBREF_DIR/calls.log"
cat "$FRAME_TEST_SUBREF_DIR/timing.json"
`;

async function setupEnv(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "frame-subref-"));
  const asrHome = path.join(root, "asr-home");
  const records = path.join(root, "records");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"));
  await mkdir(records);
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  await writeFile(path.join(asrHome, "bin", "python"), STUB_ASR_PYTHON, { mode: 0o755 });
  const saved = {
    FRAME_ASR_HOME: process.env.FRAME_ASR_HOME,
    FRAME_TEST_SUBREF_DIR: process.env.FRAME_TEST_SUBREF_DIR,
  };
  Object.assign(process.env, { FRAME_ASR_HOME: asrHome, FRAME_TEST_SUBREF_DIR: records });
  const runtime = await buildLocalRuntime(root);
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "editor";
  const now = "2026-12-16T06:00:00.000Z";
  const clock = () => now;
  const conversationId = runtime.service.createConversation(owner, { commandId: "conv-subref", title: "短配音字幕" }).conversation.id;
  const scope = { ownerId: owner, conversationId };
  const workId = seedConfirmedWork(db, now, scope).workId;

  const setTiming = (timing: { words: Array<{ text: string; offsetMs: number; durationMs: number }>; starts: number[]; ends: number[] }) =>
    writeFile(path.join(records, "timing.json"), JSON.stringify(timing));

  const callCount = async () => {
    try {
      return (await readFile(path.join(records, "calls.log"), "utf8")).split("\n").filter(Boolean).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };

  const seedAudio = async (
    id: string,
    durationMs: number,
    options?: {
      origin?: "user_upload" | "library_import" | "production_output";
      upload?: MediaContent["upload"];
      dub?: MediaContent["dub"];
    },
  ): Promise<{ ref: RevisionRef; blobId: string }> => {
    const file = path.join(root, `${id}.mp3`);
    await writeFile(file, `ID3-stub-${id}`);
    const blob = await blobs.persistFromFileAsync(owner, conversationId, file, "audio/mpeg", durationMs);
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',0,?,?,?)",
    ).run(id, conversationId, owner, id, nextSeq(db, "artifacts", conversationId), now, now);
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType: "audio/mpeg",
      durationMs,
      ...(options?.upload ? { upload: options.upload } : {}),
      ...(options?.dub ? { dub: options.dub } : {}),
    };
    const rev = insertRevision(
      db, now, getArtifactRow(db, owner, id)!, null,
      { title: id, kind: "audio", content },
      null,
      options?.origin ?? "user_upload",
    );
    return { ref: { artifactId: id, revisionId: rev.id }, blobId: blob.id };
  };

  const seedShortVideo = async (id: string): Promise<RevisionRef> => {
    const file = path.join(root, `${id}.mp4`);
    await runFfmpeg("ffmpeg", [
      "-nostdin", "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=10:d=3",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=3",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
    ]);
    const blob = await blobs.persistFromFileAsync(owner, conversationId, file, "video/mp4", 3000);
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',0,?,?,?)",
    ).run(id, conversationId, owner, id, nextSeq(db, "artifacts", conversationId), now, now);
    const rev = insertRevision(
      db, now, getArtifactRow(db, owner, id)!, null,
      { title: id, kind: "video", content: { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: 3000 } },
      null,
      "user_upload",
    );
    return { artifactId: id, revisionId: rev.id };
  };

  const readTrack = (ref: RevisionRef): SubtitleTrack => {
    const row = getRevisionRow(db, ref.artifactId, ref.revisionId);
    assert.ok(row, "字幕修订应存在");
    const content = rowToArtifactRevision(row).content;
    assert.equal(content.format, "subtitles");
    return content;
  };

  const makeInput = (commandId: string, source: RevisionRef): CreateSubtitleTrack => ({
    commandId,
    expectedRevision: requireWork(db, owner, conversationId, workId).revision,
    source,
    stylePreset: "clean_bottom",
  });

  return { db, blobs, clock, owner, scope, workId, now, setTiming, callCount, seedAudio, seedShortVideo, readTrack, makeInput };
}

test("applyShortAudioSubtitleReference 精准校验短音频单句匹配、逗号合并与数字/否定/无关稿拦截", () => {
  const ref = "海上的雾散了，电车正好到站。";

  // 1) 单 cue 同音错字 + 漏标点 -> 保留 ASR 全跨度时码与用户原文标点
  const singleCue: SubtitleCues = [{ id: "cue-1", startMs: 120, endMs: 2480, text: "海上的误散了点车正好到战。" }];
  assert.deepEqual(applyShortAudioSubtitleReference(singleCue, 2660, ref), [
    { id: "cue-1", startMs: 120, endMs: 2480, text: ref },
  ]);

  // 2) 逗号停顿被 ASR 拆成 2 条 cue + 错字 -> 用首末 cues 全跨度合并为 1 条，不丢字不跨句
  const splitCues: SubtitleCues = [
    { id: "cue-1", startMs: 140, endMs: 1120, text: "海上的误散了" },
    { id: "cue-2", startMs: 1620, endMs: 2520, text: "点车正好到战。" },
  ];
  assert.deepEqual(applyShortAudioSubtitleReference(splitCues, 2660, ref), [
    { id: "cue-1", startMs: 140, endMs: 2520, text: ref },
  ]);

  // 3) 阿拉伯数字与中文数字等价时放行
  const sameNumCue: SubtitleCues = [{ id: "cue-1", startMs: 100, endMs: 2200, text: "第一站点车到战" }];
  assert.deepEqual(applyShortAudioSubtitleReference(sameNumCue, 2600, "第 1 站，电车到站。"), [
    { id: "cue-1", startMs: 100, endMs: 2200, text: "第 1 站，电车到站。" },
  ]);

  // 4) 无关同长稿与半句替换必须拦截，保留原 ASR
  const unrelated: SubtitleCues = [{ id: "cue-1", startMs: 100, endMs: 2400, text: "山间的风起了，游船刚刚靠岸。" }];
  assert.deepEqual(applyShortAudioSubtitleReference(unrelated, 2660, ref), unrelated);
  const halfSwapped: SubtitleCues = [{ id: "cue-1", startMs: 100, endMs: 2400, text: "海上的雾散了，轮船已经开走。" }];
  assert.deepEqual(applyShortAudioSubtitleReference(halfSwapped, 2660, ref), halfSwapped);

  // 5) 数字事实错配（含正负号、负字、百分比与十百千万亿口语单位）绝不推测偷换
  const numCases: Array<[string, string]> = [
    ["这笔费用是一百零五元", "这笔费用是150元。"],
    ["这笔费用是一百五十元", "这笔费用是150元。"],
    ["这笔费用是一百零五元", "这笔费用是一百五十元。"],
    ["昨天温度是-15度", "昨天温度是15度"],
    ["昨天温度是负15度", "昨天温度是15度"],
    ["昨天温度是+15度", "昨天温度是15度"],
    ["今天只要 99 元。", "今天只要 19 元。"],
    ["票价五十元。", "票价十五元。"],
    ["一共 10.5 秒。", "一共 10.0 秒。"],
    ["今天十元入场。", "今天免费入场。"],
    ["一共 30% 折扣。", "一共 20% 折扣。"],
  ];
  for (const [asrText, candidateRef] of numCases) {
    const raw: SubtitleCues = [{ id: "cue-1", startMs: 100, endMs: 2400, text: asrText }];
    assert.deepEqual(applyShortAudioSubtitleReference(raw, 2660, candidateRef), raw, `数字错配应拦截: ${asrText} vs ${candidateRef}`);
  }

  // 6) 明显否定标记序列不同必须拦截（含 未/无/否/禁 与顺序差异）
  const negCases: Array<[string, string]> = [
    ["我们尚未付款", "我们已经付款"],
    ["这是无糖产品", "这是含糖产品"],
    ["这里禁止停车", "这里可以停车"],
    ["请确认是否发货", "请确认已经发货"],
    ["这是免费的。", "不是免费的。"],
    ["电车已到站。", "电车还没到站。"],
    ["Do stop here.", "Do not stop here."],
  ];
  for (const [asrText, candidateRef] of negCases) {
    const raw: SubtitleCues = [{ id: "cue-1", startMs: 100, endMs: 2400, text: asrText }];
    assert.deepEqual(applyShortAudioSubtitleReference(raw, 2660, candidateRef), raw, `否定反转应拦截: ${asrText} vs ${candidateRef}`);
  }

  // 7) 超过 5.2s、多句/换行或过长说明一律保留原 ASR
  assert.deepEqual(applyShortAudioSubtitleReference(singleCue, 5201, ref), singleCue);
  assert.deepEqual(applyShortAudioSubtitleReference(singleCue, 2660, "海上的雾散了。电车正好到站。"), singleCue);
  assert.deepEqual(applyShortAudioSubtitleReference(singleCue, 2660, "海上的雾散了\n电车正好到站。"), singleCue);
});

test("createSubtitle 端到端：短上传配音套原句、未认可门禁、时码投影、幂等、手改优先与跨源隔离", async (t) => {
  const fx = await setupEnv(t);
  const refText = "海上的雾散了，电车正好到站。";

  // 逗号处 500ms 停顿（> 420ms），正常 speechCues 会拆成 2 条带错字 cue
  await fx.setTiming({
    words: [
      { text: "海上的", offsetMs: 120, durationMs: 420 },
      { text: "误散了", offsetMs: 560, durationMs: 520 },
      { text: "点车", offsetMs: 1580, durationMs: 400 },
      { text: "正好到战。", offsetMs: 2000, durationMs: 540 },
    ],
    starts: [120, 1580],
    ends: [1080, 2540],
  });

  const voice = await fx.seedAudio("minimax-voice", 2660, {
    origin: "user_upload",
    upload: { fileName: "minimax-voice.mp3", sizeBytes: 12000, rights: "owned_or_licensed" },
  });

  const receipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-sub-1", voice.ref),
    { id: "req-1", check: () => {}, subtitleReference: refText },
  );
  const track = fx.readTrack(receipt.artifact);
  assert.equal(track.alignment, "local_asr");
  assert.equal(track.words?.length, 4);
  assert.deepEqual(track.cues, [{ id: "cue-1", startMs: 120, endMs: 2540, text: refText }]);
  assert.equal(await fx.callCount(), 1);

  // 1) 同 commandId + 同 subtitleReference 幂等重放不重跑 ASR；同 commandId 换参考稿冲突拒绝
  const replayed = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-sub-1", voice.ref),
    { id: "req-1", check: () => {}, subtitleReference: refText },
  );
  assert.deepEqual(replayed, receipt);
  assert.equal(await fx.callCount(), 1);
  await assert.rejects(
    createSubtitle(
      fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
      fx.makeInput("cmd-sub-1", voice.ref),
      { id: "req-1", check: () => {}, subtitleReference: "另一句参考稿。" },
    ),
    { code: "IDEMPOTENCY_CONFLICT" },
  );

  // 2) 未认可门禁保持生效；认可后旁白按第 1 秒起播精确投影时码
  assert.throws(
    () => resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: receipt.artifact, mode: "burn_in" }),
    /尚未认可/,
  );
  const revRow = getRevisionRow(fx.db, receipt.artifact.artifactId, receipt.artifact.revisionId)!;
  const binding = JSON.parse(revRow.creation_binding_json!) as { groupId: string; itemId: string };
  recordWorkReviewConfirmation(
    fx.db,
    fx.now,
    fx.scope,
    {
      workId: fx.workId,
      groupId: binding.groupId,
      action: "approve",
      items: [{ itemId: binding.itemId, source: { kind: "artifact_revision", ...receipt.artifact, digest: revRow.digest } }],
    },
    { kind: "pi_tool", sourceId: "approve-sub-1" },
  );
  const projected = renderedCues(
    fx.db, fx.scope, fx.workId,
    {
      assembly: "mixed_concat",
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10000 }],
      narration: { inputSlot: 2, timelineStartMs: 1000 },
      subtitles: { track: receipt.artifact, mode: "burn_in" },
    },
    new Map([[0, "blob-v0"], [2, voice.blobId]]),
  );
  assert.deepEqual(projected.cues, [{ id: "0-cue-1", startMs: 1120, endMs: 3540, text: refText }]);

  // 3) 手动校对优先：用户编辑后再次带 subtitleReference 重跑不得覆盖人工改稿
  const voice2 = await fx.seedAudio("minimax-voice-manual", 2660);
  const draftV1 = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-manual-v1", voice2.ref),
    { id: "req-2", check: () => {}, subtitleReference: refText },
  );
  const manualEdited = editSubtitles(
    fx.db, fx.clock, getArtifactRow(fx.db, fx.owner, draftV1.artifact.artifactId)!,
    {
      commandId: "cmd-manual-edit",
      expectedRevision: draftV1.revisionNumber,
      baseRevisionId: draftV1.artifact.revisionId,
      stylePreset: "clean_bottom",
      cues: [{ id: "cue-1", startMs: 120, endMs: 2540, text: "海上的雾散了，电车准时到站。" }],
    },
  );
  const afterRerun = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-manual-rerun", voice2.ref),
    { id: "req-3", check: () => {}, subtitleReference: refText },
  );
  assert.equal(afterRerun.artifact.revisionId, manualEdited.artifact.revisionId);
  assert.equal(fx.readTrack(afterRerun.artifact).cues[0]!.text, "海上的雾散了，电车准时到站。");

  // 4) 防止内容串用与适用范围边界：无关音频、长音频、视频、非上传库音频、TTS、无参考稿均保持原逻辑
  await fx.setTiming({
    words: [
      { text: "山间的风起了，", offsetMs: 100, durationMs: 900 },
      { text: "游船刚刚靠岸。", offsetMs: 1100, durationMs: 1000 },
    ],
    starts: [100],
    ends: [2100],
  });
  const otherVoice = await fx.seedAudio("other-voice", 2660);
  const otherReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-other", otherVoice.ref),
    { id: "req-4", check: () => {}, subtitleReference: refText },
  );
  assert.equal(fx.readTrack(otherReceipt.artifact).cues[0]!.text, "山间的风起了，游船刚刚靠岸。");

  await fx.setTiming({
    words: [{ text: "海上的误散了点车正好到战。", offsetMs: 120, durationMs: 2420 }],
    starts: [120],
    ends: [2540],
  });
  const longAudio = await fx.seedAudio("music-long", 29640);
  const longReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-long", longAudio.ref),
    { id: "req-5", check: () => {}, subtitleReference: refText },
  );
  assert.equal(fx.readTrack(longReceipt.artifact).cues[0]!.text, "海上的误散了点车正好到战。");

  const shortVideo = await fx.seedShortVideo("short-video");
  const videoReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-video", shortVideo),
    { id: "req-6", check: () => {}, subtitleReference: refText },
  );
  assert.equal(fx.readTrack(videoReceipt.artifact).cues[0]!.text, "海上的误散了点车正好到战。");

  const stockAudio = await fx.seedAudio("stock-audio", 2660, { origin: "library_import" });
  const stockReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-stock", stockAudio.ref),
    { id: "req-7", check: () => {}, subtitleReference: refText },
  );
  assert.equal(fx.readTrack(stockReceipt.artifact).cues[0]!.text, "海上的误散了点车正好到战。");

  const plainVoice = await fx.seedAudio("plain-voice", 2660);
  const plainReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-plain", plainVoice.ref),
    { id: "req-8", check: () => {} },
  );
  assert.equal(fx.readTrack(plainReceipt.artifact).cues[0]!.text, "海上的误散了点车正好到战。");

  const callsBeforeTts = await fx.callCount();
  const ttsAudio = await fx.seedAudio("tts-audio", 2660, {
    origin: "production_output",
    dub: {
      text: "海上的雾散了。",
      voice: "zh-CN-XiaoxiaoNeural",
      rate: "+0%",
      granularity: "word",
      boundaries: [{ text: "海上的雾散了。", offsetMs: 100, durationMs: 2000 }],
    },
  });
  const ttsReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-tts", ttsAudio.ref),
    { id: "req-9", check: () => {}, subtitleReference: refText },
  );
  assert.equal(await fx.callCount(), callsBeforeTts);
  assert.equal(fx.readTrack(ttsReceipt.artifact).alignment, "tts_word");
  assert.equal(fx.readTrack(ttsReceipt.artifact).cues[0]!.text, "海上的雾散了。");

  // 5) ASR 返回空词时绝不伪造识音
  await fx.setTiming({ words: [], starts: [], ends: [] });
  const silentVoice = await fx.seedAudio("silent-voice", 2660);
  await assert.rejects(
    createSubtitle(
      fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
      fx.makeInput("cmd-silent", silentVoice.ref),
      { id: "req-10", check: () => {}, subtitleReference: refText },
    ),
    { code: "INVALID_INPUT", message: "音轨中没有可用的字幕。" },
  );
});
