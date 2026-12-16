import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { speechChoices } from "../src/server/agent/edit-analysis.js";
import {
  projectDataCardsOnRecut,
  rectsOverlap,
  resolveDataCardLayout,
} from "../src/server/agent/finishing-cards.js";
import {
  inspectFinalCut,
  parseFinishingQcReceipt,
} from "../src/server/agent/finishing-qc.js";
import {
  planDialogueRhythmCuts,
  resolveAudioMixConfig,
  wantsTightenSpeechPauses,
} from "../src/server/agent/finishing-rhythm.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  detectAudioSilences,
  inspectMp4Faststart,
  probeRenderInputs,
  probeVideoFile,
} from "../src/server/agent/media-probe.js";
import { attemptOutput, attemptsFor } from "../src/server/agent/production-store.js";
import { directEdit, patchEdit, recutEdit } from "../src/server/agent/source-edit.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import {
  computeSubtitleSafeBox,
  inspectSubtitleLayout,
  subtitleAss,
} from "../src/server/agent/subtitle-track.js";
import type { MediaContent, RevisionRef, TimedDataCard, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

/** 测量音频指定时间段与可选带通频段内的 RMS 振幅（0–1），用于实测混音避让与有声验证。 */
async function measureAudioRms(
  file: string,
  startSec: number,
  durationSec: number,
  audioFilter?: string,
): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v", "error",
      "-ss", startSec.toFixed(3),
      "-t", durationSec.toFixed(3),
      "-i", file,
      "-map", "0:a:0",
      ...(audioFilter ? ["-af", audioFilter] : []),
      "-ac", "1",
      "-ar", "48000",
      "-f", "s16le",
      "-",
    ],
    { encoding: "buffer" },
  );
  assert.ok(stdout.length >= 200, "未解码到足够音频样本");
  let sumSq = 0;
  const count = stdout.length / 2;
  for (let i = 0; i < stdout.length; i += 2) {
    const sample = stdout.readInt16LE(i) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / count);
}

/** 采样指定时间点矩形区域的平均 RGB，用于验证数据字卡渲染落位与时间边界。 */
async function sampleRectRgb(
  file: string,
  seconds: number,
  rect: { x: number; y: number; width: number; height: number },
): Promise<[number, number, number]> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v", "error",
      "-ss", seconds.toFixed(3),
      "-i", file,
      "-frames:v", "1",
      "-vf", `crop=${rect.width}:${rect.height}:${rect.x}:${rect.y}`,
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
  );
  const pixels = rect.width * rect.height;
  assert.equal(stdout.length, pixels * 3);
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < stdout.length; i += 3) {
    r += stdout[i]!;
    g += stdout[i + 1]!;
    b += stdout[i + 2]!;
  }
  return [Math.round(r / pixels), Math.round(g / pixels), Math.round(b / pixels)];
}

test("第二批-节奏与对白剪辑：真实静音检测去停顿、词边界保护与 speechChoices 可达接通", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-rhythm-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  // 生成 5 秒音频：0–1s 有声、1–2.6s 静音（1.6s 死空气）、2.6–3.6s 有声、3.6–5s 静音（1.4s）
  const speechFile = path.join(dir, "dialogue.wav");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi",
    "-i", "aevalsrc=if(lt(t\\,1)+between(t\\,2.6\\,3.6)\\,0.35*sin(2*PI*360*t)\\,0):s=48000:d=5",
    speechFile,
  ]);
  const silences = await detectAudioSilences(speechFile, 5000, { noiseDb: -40, minDurationSec: 0.4 });
  assert.equal(silences.length, 2, `应检出 2 段静音，实际 ${JSON.stringify(silences)}`);

  const pausePlan = planDialogueRhythmCuts({
    durationMs: 5000,
    silences,
    maxPauseMs: 500,
    padBeforeMs: 100,
    padAfterMs: 100,
    minClipMs: 300,
  });
  assert.equal(pausePlan.cuts.length, 2);
  assert.ok(pausePlan.removedPauseMs >= 2000, `应剪除超过 2 秒死空气，实际移除 ${pausePlan.removedPauseMs} ms`);
  assert.ok(pausePlan.cuts[0]!.startMs === 0 && pausePlan.cuts[0]!.endMs >= 1000);
  assert.ok(pausePlan.cuts[1]!.startMs <= 2600 && pausePlan.cuts[1]!.endMs >= 3600);

  // 词边界保护：长词区间绝不被切入，长停顿被压缩
  const wordPlan = planDialogueRhythmCuts({
    durationMs: 6000,
    words: [
      { text: "今天", offsetMs: 100, durationMs: 400 },
      { text: "出发", offsetMs: 550, durationMs: 450 },
      { text: "抵达", offsetMs: 3200, durationMs: 600 },
    ],
    maxPauseMs: 500,
  });
  assert.equal(wordPlan.speechProtected, true);
  assert.equal(wordPlan.cuts.length, 2);
  assert.ok(wordPlan.cuts[0]!.startMs <= 100 && wordPlan.cuts[0]!.endMs >= 1000);
  assert.ok(wordPlan.cuts[1]!.startMs <= 3200 && wordPlan.cuts[1]!.endMs >= 3800);

  // 真实可达入口：wantsTightenSpeechPauses + speechChoices(..., { tightenPauses })
  assert.equal(wantsTightenSpeechPauses("把停顿和气口剪紧凑一点"), true);
  assert.equal(wantsTightenSpeechPauses("不要去停顿，完整保留气口"), false);
  assert.equal(wantsTightenSpeechPauses("常规剪辑成 30 秒"), false);

  const mockSource = {
    ref: { artifactId: "art-talk", revisionId: "rev-talk" },
    name: "口播素材",
    blobId: "blob-talk",
    previewBlobId: "blob-talk",
    digest: "sha256:" + "a".repeat(64),
    durationMs: 2600,
    width: 1280,
    height: 720,
    hasAudio: true,
  };
  const quietGapTiming = {
    words: [
      { text: "今天我们聊咖啡。", offsetMs: 100, durationMs: 800 },
      { text: "先看水温控制。", offsetMs: 1550, durationMs: 850 },
    ],
    starts: [100, 1550],
    ends: [900, 2400],
  };
  // 默认不开启 tightenPauses 时，650ms (<800ms) 的短气口不会被拆成 pause 建议
  const defaultChoices = speechChoices(0, mockSource, quietGapTiming);
  assert.equal(defaultChoices.items.some(item => item.kind === "pause"), false);
  // 显式开启 tightenPauses 时，planDialogueRhythmCuts + VAD 双重核验后给出可恢复的 pause 建议，且绝不切入词边界
  const tightenedChoices = speechChoices(0, mockSource, quietGapTiming, { tightenPauses: true });
  const pauseChoices = tightenedChoices.items.filter(item => item.kind === "pause");
  assert.equal(pauseChoices.length, 1, `应生成 1 条可恢复气口建议，实际 ${JSON.stringify(tightenedChoices.items)}`);
  assert.ok(pauseChoices[0]!.startMs >= 900 && pauseChoices[0]!.endMs <= 1550, "气口建议绝不能切入前后词边界");
  // 若中间并非真实静音（无对应 VAD 停顿边界），即使开启 tightenPauses 也绝不拆切
  const noisyGapChoices = speechChoices(0, mockSource, {
    words: quietGapTiming.words,
    starts: [100],
    ends: [2400],
  }, { tightenPauses: true });
  assert.equal(noisyGapChoices.items.some(item => item.kind === "pause"), false);

  // 混音预设解析验证
  const dialoguePreset = resolveAudioMixConfig({ preset: "dialogue_first", duckDepthDb: 12 });
  assert.equal(dialoguePreset.duckMusicUnderOriginal, true);
  assert.equal(dialoguePreset.dialogueEnhance, true);
  assert.equal(dialoguePreset.targetLufs, -16);
  assert.ok(dialoguePreset.duckRatio > 8);
});

test("第二批-字幕布局与字卡避让：安全区、竖屏避让、越界检测及字卡冲突拒绝", () => {
  const verticalBox = computeSubtitleSafeBox(
    "clean_bottom",
    { position: "lower_third", safeArea: "mobile_vertical", maxLines: 2, fontScale: 1.1, backgroundBox: true },
    720,
    1280,
  );
  assert.ok(verticalBox.marginRight > verticalBox.marginLeft, "竖屏移动端安全区右侧应留更宽边距避开交互按钮");
  assert.ok(verticalBox.marginV >= Math.round(1280 * 0.19));
  assert.equal(verticalBox.alignment, 2);

  const ass = subtitleAss(
    [{ id: "q1", startMs: 0, endMs: 2500, text: "这是一条竖屏移动端安全区字幕测试，确保折行与底框正确输出。" }],
    "clean_bottom",
    720,
    1280,
    { position: "lower_third", safeArea: "mobile_vertical", maxLines: 2, backgroundBox: true },
  );
  assert.ok(ass.includes(",3,8,0,2,"), "backgroundBox=true 应启用 BorderStyle=3 底框");

  // 字幕时间越界 / 重叠 / 单行极端溢出均检出
  const badReport = inspectSubtitleLayout(
    [
      { id: "c1", startMs: 0, endMs: 3000, text: "第一句" },
      { id: "c2", startMs: 2500, endMs: 5500, text: "超长".repeat(45) },
    ],
    "clean_bottom",
    { maxLines: 1, safeArea: "mobile_vertical" },
    360,
    640,
    5000,
  );
  assert.equal(badReport.ok, false);
  const codes = new Set(badReport.issues.map(i => i.code));
  assert.ok(codes.has("TIME_OUT_OF_BOUNDS"));
  assert.ok(codes.has("TIME_OVERLAP"));
  assert.ok(codes.has("LAYOUT_OVERFLOW"));

  // 字卡 auto 避让底部字幕 & 避让顶部字幕 & 并发字卡不互挡
  const cards: TimedDataCard[] = [
    { id: "k1", startMs: 200, endMs: 2200, label: "续航", value: "1,240", unit: "km", tone: "dark" },
    { id: "k2", startMs: 800, endMs: 2800, label: "峰值功率", value: "320 kW", tone: "accent" },
  ];
  const bottomSubBox = computeSubtitleSafeBox("clean_bottom", { position: "bottom", safeArea: "mobile_vertical" }, 720, 1280);
  const placedForBottomSub = resolveDataCardLayout(cards, 720, 1280, 4000, 24, bottomSubBox);
  assert.equal(placedForBottomSub.length, 2);
  for (const item of placedForBottomSub) {
    assert.equal(rectsOverlap(item.rect, bottomSubBox, 4), false, "auto 字卡绝不能遮挡底部字幕");
  }
  assert.equal(rectsOverlap(placedForBottomSub[0]!.rect, placedForBottomSub[1]!.rect, 4), false, "同屏字卡绝不能互相遮挡");

  const topSubBox = computeSubtitleSafeBox("clean_bottom", { position: "top" }, 1280, 720);
  const placedForTopSub = resolveDataCardLayout([cards[0]!], 1280, 720, 4000, 24, topSubBox);
  assert.ok(placedForTopSub[0]!.resolvedPlacement.startsWith("bottom_"), "顶部字幕时 auto 字卡应避让至底部");
  assert.equal(rectsOverlap(placedForTopSub[0]!.rect, topSubBox, 4), false);

  // 显式要求落在底部且与底部字幕重叠时必须拒绝
  assert.throws(() => resolveDataCardLayout(
    [{ id: "bad", startMs: 0, endMs: 1500, label: "冲突", value: "99%", placement: "bottom_left" }],
    720,
    1280,
    4000,
    24,
    bottomSubBox,
  ), { code: "INVALID_INPUT" });

  // recut 裁剪后数据字卡时间重映射
  const recutCards = projectDataCardsOnRecut(
    [
      { id: "c1", startMs: 500, endMs: 1500, label: "前段", value: "10" },
      { id: "c2", startMs: 2000, endMs: 2500, label: "被裁", value: "20" },
      { id: "c3", startMs: 3200, endMs: 3900, label: "后段", value: "30" },
    ],
    [{ startMs: 0, endMs: 1800 }, { startMs: 3000, endMs: 4000 }],
    0,
  );
  assert.deepEqual(recutCards?.map(c => [c.id, c.startMs, c.endMs]), [
    ["c1", 500, 1500],
    ["c3", 2000, 2700],
  ]);
});

test("第二批-真实渲染带音验证：对白避让配乐、响度归一、软字幕封装、时间段数据字卡不挡字幕、手机 faststart 与质检回执", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-finishing-render-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-15T13:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "conv-finish", title: "终剪实测" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conversationId) as { requestId: string; messageId: string };

  const seedMedia = async (
    id: string,
    file: string,
    mimeType: "video/mp4" | "audio/wav",
    durationMs: number,
  ): Promise<RevisionRef & { blobId: string; digest: string }> => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    const kind = mimeType.startsWith("video/") ? "video" : "audio";
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, ownerId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs } },
      null,
      "user_upload",
    );
    return { artifactId: id, revisionId: row.id, blobId: blob.id, digest: row.digest };
  };

  // 原片 4s：深红画面 + 前 2s 强 260Hz 人声代频、后 2s 静音；配乐 4s 连续 2200Hz 纯音
  const vidFile = path.join(dir, "talk.mp4");
  const bgmFile = path.join(dir, "bgm.wav");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#3a1418:s=640x360:r=24:d=4",
    "-f", "lavfi", "-i", "aevalsrc=if(lt(t\\,2)\\,0.45*sin(2*PI*260*t)\\,0):s=48000:d=4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    vidFile,
  ]);
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.35*sin(2*PI*2200*t):s=48000:d=4",
    bgmFile,
  ]);
  const talk = await seedMedia("talk-video", vidFile, "video/mp4", 4000);
  const bgm = await seedMedia("bgm-track", bgmFile, "audio/wav", 4000);

  // 登记并认可字幕轨
  const subReceipt = registerSubtitle(db, now, scope, requireWork(db, ownerId, conversationId, workId), { artifactId: talk.artifactId, revisionId: talk.revisionId }, {
    format: "subtitles",
    source: { artifactId: talk.artifactId, revisionId: talk.revisionId },
    alignment: "local_asr",
    stylePreset: "clean_bottom",
    cues: [{ id: "s1", startMs: 100, endMs: 1900, text: "前两秒有对白，配乐自动压低。" }],
  }, null);
  const subRev = service.readRevision(ownerId, subReceipt.artifact.artifactId, subReceipt.artifact.revisionId);
  const subBinding = JSON.parse(
    (db.prepare("SELECT creation_binding_json FROM artifact_revisions WHERE id = ?").get(subRev.revisionId) as { creation_binding_json: string }).creation_binding_json,
  ) as { groupId: string; itemId: string };
  recordReviewConfirmation(db, now, scope, {
    workId,
    groupId: subBinding.groupId,
    action: "approve",
    items: [{ itemId: subBinding.itemId, source: { kind: "artifact_revision", artifactId: subRev.artifactId, revisionId: subRev.revisionId, digest: subRev.digest } }],
  }, { kind: "pi_tool", sourceId: "approve-sub-finish" });

  const dataCards: [TimedDataCard, ...TimedDataCard[]] = [
    { id: "metric-1", startMs: 800, endMs: 2400, label: "效率提升", value: "+42%", unit: "实测", tone: "light" },
  ];
  const intent: ToolRenderProject = directEdit(db, scope, {
    action: "direct",
    workId,
    clips: [
      { source: { artifactId: talk.artifactId, revisionId: talk.revisionId }, startMs: 0, endMs: 2000, gain: 0.9 },
      { source: { artifactId: talk.artifactId, revisionId: talk.revisionId }, startMs: 2000, endMs: 4000, gain: 0.9 },
    ],
    music: { artifactId: bgm.artifactId, revisionId: bgm.revisionId },
    musicGain: 0.55,
    subtitles: { track: subReceipt.artifact, mode: "soft", layout: { position: "bottom", safeArea: "standard", maxLines: 2 } },
    audioMix: {
      preset: "dialogue_first",
      duckMusicUnderOriginal: true,
      duckDepthDb: 14,
      dialogueEnhance: true,
      cutCrossfadeMs: 20,
      targetLufs: -16,
    },
    dataCards,
  });

  const probes = await probeRenderInputs(db, production.blobs, scope, intent);
  const receipt = production.admitLocalRender(ownerId, conversationId, request, intent, probes);
  for (let i = 0; i < 12 && service.getRun(ownerId, receipt.run.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const done = service.getRun(ownerId, receipt.run.id);
  assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
  const outRef = done.outputRevisions.at(-1)!;
  const outRev = service.readRevision(ownerId, outRef.artifactId, outRef.revisionId);
  assert.ok(outRev.content.format === "media");
  const outFile = service.readBlob(ownerId, outRev.content.blobId).path;

  // 1) 真实 MP4 faststart、分辨率、编码、音画时长、软字幕轨、质检回执全量核实
  const faststart = await inspectMp4Faststart(outFile);
  assert.equal(faststart.validMp4, true);
  assert.equal(faststart.faststart, true, `moov 应在 mdat 之前：${JSON.stringify(faststart)}`);
  const facts = await probeVideoFile(outFile);
  assert.deepEqual([facts.width, facts.height], [1280, 720]);
  assert.equal(facts.h264Preview, true);
  assert.equal(facts.aacPreview, true);
  assert.equal(facts.hasAudio, true);
  assert.equal(facts.audioSampleRate, 48000);
  assert.equal(facts.audioChannels, 2);
  assert.equal(facts.videoDurationMs, 4000);
  assert.ok(facts.audioDurationMs !== undefined && Math.abs(facts.audioDurationMs - 4000) <= 1);
  assert.equal(facts.subtitleStreamCount, 1, "软字幕轨必须真实封装进 MP4");

  const attempt = attemptsFor(db, done.id).at(-1)!;
  const qcReceipt = parseFinishingQcReceipt(attemptOutput(db, attempt.id)?.detail);
  assert.ok(qcReceipt, "应持久化结构化终剪质检回执供 production-worker 读取");
  assert.equal(qcReceipt.ok, true);
  assert.equal(qcReceipt.faststart, true);
  assert.equal(qcReceipt.warningCodes.length, 0);

  // 2) 实测音乐在对白期间确实被压低（隔离 2200Hz 配乐频段对比 0.5–1.5s 对白期 vs 2.6–3.6s 静音期）
  const bgmDuringSpeech = await measureAudioRms(outFile, 0.5, 1.0, "bandpass=f=2200:width_type=h:w=350");
  const bgmAfterSpeech = await measureAudioRms(outFile, 2.6, 1.0, "bandpass=f=2200:width_type=h:w=350");
  assert.ok(bgmAfterSpeech > 0.05, `后半段配乐应清晰可听，实际 RMS=${bgmAfterSpeech}`);
  assert.ok(
    bgmDuringSpeech < bgmAfterSpeech * 0.72,
    `对白期配乐应明显避让（during=${bgmDuringSpeech.toFixed(4)} vs after=${bgmAfterSpeech.toFixed(4)}）`,
  );

  // 3) 实测时间段数据字卡真实像素：0.3s 未出现、1.5s 亮色字卡出现且底部字幕区未受污染、3.2s 消失
  const subBox = computeSubtitleSafeBox("clean_bottom", { position: "bottom", safeArea: "standard", maxLines: 2 }, 1280, 720);
  const placed = resolveDataCardLayout(dataCards, 1280, 720, 4000, 24, subBox)[0]!;
  const beforeRgb = await sampleRectRgb(outFile, 0.3, placed.rect);
  const duringRgb = await sampleRectRgb(outFile, 1.5, placed.rect);
  const afterRgb = await sampleRectRgb(outFile, 3.2, placed.rect);
  const subZoneRgb = await sampleRectRgb(outFile, 1.5, subBox);
  assert.ok(duringRgb[0] > beforeRgb[0] + 90 && duringRgb[1] > beforeRgb[1] + 90, `字卡区间应渲染出浅色卡片（before=${beforeRgb}, during=${duringRgb}）`);
  assert.ok(Math.abs(afterRgb[0] - beforeRgb[0]) < 15 && Math.abs(afterRgb[1] - beforeRgb[1]) < 15, `字卡结束后应恢复原画面（after=${afterRgb}）`);
  assert.ok(Math.abs(subZoneRgb[0] - beforeRgb[0]) < 15 && Math.abs(subZoneRgb[1] - beforeRgb[1]) < 15, `字卡绝不能污染底部字幕安全区（subZone=${subZoneRgb}）`);

  // 4) recut 保留 audioMix 与字幕布局并裁剪重映射字卡
  const recutIntent = recutEdit(db, production.blobs, scope, {
    action: "recut",
    runId: done.id,
    baseRevisionId: outRef.revisionId,
    keep: [{ startMs: 500, endMs: 3000 }],
  });
  const recutParams = recutIntent.operations[0]!.parameters;
  assert.equal(recutParams.assembly, "mixed_concat");
  assert.equal(recutParams.audioMix?.preset, "dialogue_first");
  assert.deepEqual(recutParams.dataCards?.map(c => [c.id, c.startMs, c.endMs]), [["metric-1", 300, 1900]]);

  // 5) 失败边界：显式把数据字卡放在底部与底部字幕重叠时，LocalRenderPort 如实失败并释放本地并发槽
  const collideIntent = directEdit(db, scope, {
    action: "direct",
    workId,
    clips: [{ source: { artifactId: talk.artifactId, revisionId: talk.revisionId }, startMs: 0, endMs: 2000, gain: 0.9 }],
    subtitles: { track: subReceipt.artifact, mode: "soft", layout: { position: "bottom", safeArea: "standard" } },
    dataCards: [{ id: "collide-1", startMs: 200, endMs: 1500, label: "遮挡测试", value: "99%", placement: "bottom_left" }],
  });
  const collideProbes = await probeRenderInputs(db, production.blobs, scope, collideIntent);
  const collideRun = production.admitLocalRender(ownerId, conversationId, request, collideIntent, collideProbes).run;
  for (let i = 0; i < 10 && !["failed", "succeeded"].includes(service.getRun(ownerId, collideRun.id).state); i++) {
    await runtime.worker!.pollOnce();
  }
  const collideDone = service.getRun(ownerId, collideRun.id);
  assert.equal(collideDone.state, "failed");
  assert.match(collideDone.issue?.message ?? "", /字幕安全区重叠/);
});

test("第二批-终剪技术检查失败边界与避免假告警（非 faststart、坏文件、分辨率不符、缺声轨、缺软字幕、黑帧与静音分级）", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-qc-bounds-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const baseExpect = {
    width: 640,
    height: 360,
    fps: 24 as const,
    expectedDurationMs: 2000,
    exactCutClock: false,
    durationToleranceMs: 120,
    expectAudio: true,
    expectAudibleAudio: true,
  };

  // 1) 未加 +faststart（moov 位于 mdat 之后）-> 阻断 FASTSTART_MISSING
  const nonFaststart = path.join(dir, "no-faststart.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#336699:s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    nonFaststart,
  ]);
  const r1 = await inspectFinalCut(nonFaststart, baseExpect);
  assert.equal(r1.ok, false);
  assert.ok(r1.blockingIssues.some(i => i.code === "FASTSTART_MISSING"));

  // 2) 损坏截断文件 -> 阻断 DECODE_FAILED
  const corrupt = path.join(dir, "corrupt.mp4");
  await writeFile(corrupt, Buffer.from("000000186674797069736f6ddeadbeef", "hex"));
  const r2 = await inspectFinalCut(corrupt, baseExpect);
  assert.equal(r2.ok, false);
  assert.ok(r2.blockingIssues.some(i => i.code === "DECODE_FAILED"));

  // 3) 正常 faststart 但分辨率不符 + 缺声轨 + 缺软字幕 + 字幕时间越界 -> 各自精准阻断
  const silentFaststart = path.join(dir, "silent-fast.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#336699:s=640x360:r=24:d=2",
    "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    silentFaststart,
  ]);
  const r3 = await inspectFinalCut(silentFaststart, {
    ...baseExpect,
    width: 1280,
    height: 720,
    subtitles: {
      mode: "soft",
      style: "clean_bottom",
      cues: [{ id: "oob", startMs: 1000, endMs: 3000, text: "越界字幕" }],
    },
  });
  assert.equal(r3.ok, false);
  const r3Codes = new Set(r3.blockingIssues.map(i => i.code));
  assert.ok(r3Codes.has("RESOLUTION_MISMATCH"));
  assert.ok(r3Codes.has("EXPECTED_AUDIO_MISSING"));
  assert.ok(r3Codes.has("SUBTITLE_STREAM_MISSING"));
  assert.ok(r3Codes.has("SUBTITLE_OUT_OF_BOUNDS"));

  // 4) 黑帧片段：默认仅记 warning（避免误杀刻意黑场），开启 failOnBlack 时严格阻断
  const withBlack = path.join(dir, "with-black.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#336699:s=640x360:r=24:d=3,drawbox=color=black:t=fill:enable='between(t,1,2.2)'",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
    withBlack,
  ]);
  const rBlackWarn = await inspectFinalCut(withBlack, { ...baseExpect, expectedDurationMs: 3000 });
  assert.equal(rBlackWarn.ok, true, "默认模式黑帧不应误杀正常渲染");
  assert.ok(rBlackWarn.warnings.some(i => i.code === "BLACK_FRAMES"));
  assert.ok(rBlackWarn.blackIntervals.length >= 1 && rBlackWarn.blackIntervals[0]!.durationMs >= 900);
  const rBlackStrict = await inspectFinalCut(withBlack, { ...baseExpect, expectedDurationMs: 3000 }, { failOnBlack: true });
  assert.equal(rBlackStrict.ok, false);
  assert.ok(rBlackStrict.blockingIssues.some(i => i.code === "BLACK_FRAMES"));

  // 5) 全程静音音轨：不预期发声时零假告警；预期发声时默认 warning、failOnAllSilent 严格阻断
  const mutedAudio = path.join(dir, "muted-audio.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#336699:s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
    mutedAudio,
  ]);
  const rMutedExpected = await inspectFinalCut(mutedAudio, { ...baseExpect, expectAudibleAudio: false });
  assert.equal(rMutedExpected.ok, true);
  assert.equal(rMutedExpected.warnings.length, 0, "预期静音方案不得触发静音假告警");
  const rMutedUnexpected = await inspectFinalCut(mutedAudio, { ...baseExpect, expectAudibleAudio: true });
  assert.equal(rMutedUnexpected.ok, true);
  assert.ok(rMutedUnexpected.warnings.some(i => i.code === "ALL_SILENT_AUDIO"));
  const rMutedStrict = await inspectFinalCut(mutedAudio, { ...baseExpect, expectAudibleAudio: true }, { failOnAllSilent: true });
  assert.equal(rMutedStrict.ok, false);
  assert.ok(rMutedStrict.blockingIssues.some(i => i.code === "ALL_SILENT_AUDIO"));
});

test("第二批-恢复回放质检 warnings 与 v1/v2 替换静帧为无声视频的 12 秒音轨零样本漂移保真回归", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-audio-fidelity-"));
  const workRoot = path.join(dir, "media-work");
  let portRef: LocalRenderPort | null = null;
  const runtime = await buildLocalRuntime(dir, (blobs, db) => {
    portRef = new LocalRenderPort(db, blobs, () => "2026-12-15T14:00:00.000Z", { workRoot });
    return portRef;
  });
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-15T14:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "conv-fidelity", title: "音轨保真与恢复质检" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conversationId) as { requestId: string; messageId: string };

  const seedMedia = async (
    id: string,
    file: string,
    mimeType: "video/mp4" | "image/png" | "audio/wav" | "audio/mpeg",
    durationMs: number | null,
  ): Promise<RevisionRef & { digest: string }> => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("image/") ? "image" : "audio";
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, ownerId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs } },
      null,
      "user_upload",
    );
    return { artifactId: id, revisionId: row.id, digest: row.digest };
  };

  // 1) LocalRenderPort.query() 恢复路径复用 parseFinishingQcReceipt 回放黑帧 warning
  const blackVidFile = path.join(dir, "black-warn.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#336699:s=640x360:r=24:d=3,drawbox=color=black:t=fill:enable='between(t,0.8,2.2)'",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    blackVidFile,
  ]);
  const blackRef = await seedMedia("black-warn-src", blackVidFile, "video/mp4", 3000);
  const blackIntent = directEdit(db, scope, {
    action: "direct",
    workId,
    clips: [{ source: blackRef, startMs: 0, endMs: 3000, gain: 0.9 }],
  });
  const blackProbes = await probeRenderInputs(db, production.blobs, scope, blackIntent);
  const blackReceipt = production.admitLocalRender(ownerId, conversationId, request, blackIntent, blackProbes);
  for (let i = 0; i < 12 && service.getRun(ownerId, blackReceipt.run.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const blackAttempt = attemptsFor(db, blackReceipt.run.id).at(-1)!;
  const savedQc = parseFinishingQcReceipt(attemptOutput(db, blackAttempt.id)?.detail);
  assert.ok(savedQc && savedQc.warningCodes.includes("BLACK_FRAMES"), "黑帧警告必须写入结构化回执");
  const recovered = await portRef!.query({
    kind: "local",
    runId: blackReceipt.run.id,
    operationId: blackAttempt.operation_id,
    attemptId: blackAttempt.id,
    requestIdentity: blackAttempt.request_identity,
  });
  assert.equal(recovered.state, "succeeded");
  assert.match(recovered.message ?? "", /质检提示：.*黑帧/);

  // 2) v1 -> v2 同源替换静帧为无声视频：12 秒完整音轨（含 sidechaincompress + loudnorm + fadeOutMs）0 样本差异
  const shot1File = path.join(dir, "shot1.mp4");
  const stillFile = path.join(dir, "still.png");
  const silentShot2File = path.join(dir, "shot2-silent.mp4");
  const shot3File = path.join(dir, "shot3.mp4");
  const voiceFile = path.join(dir, "voice.mp3");
  const musicFile = path.join(dir, "music.wav");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#5b3a29:s=640x360:r=24:d=4", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", shot1File]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#7a5037:s=640x360:r=24:d=0.1", "-frames:v", "1", stillFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=4", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", silentShot2File]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#3b271c:s=640x360:r=24:d=4", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", shot3File]);
  // 模拟真实 Edge TTS 24kHz 单声道 MP3 旁白（约 11.4s，短于 12s 成片）与 48kHz 立体声长配乐
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=if(lt(mod(t\\,2.2)\\,1.6)\\,0.4*sin(2*PI*310*t)\\,0):s=24000:d=11.4",
    "-c:a", "libmp3lame", "-b:a", "48k",
    voiceFile,
  ]);
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.28*sin(2*PI*440*t)|0.28*sin(2*PI*554*t):s=48000:d=14",
    "-c:a", "pcm_s16le",
    musicFile,
  ]);

  const shot1 = await seedMedia("coffee-shot-1", shot1File, "video/mp4", 4000);
  const still = await seedMedia("coffee-still-2", stillFile, "image/png", null);
  const silentShot2 = await seedMedia("coffee-shot-2", silentShot2File, "video/mp4", 4000);
  const shot3 = await seedMedia("coffee-shot-3", shot3File, "video/mp4", 4000);
  const voiceRef = await seedMedia("coffee-voice", voiceFile, "audio/mpeg", 11400);
  const musicRef = await seedMedia("coffee-music", musicFile, "audio/wav", 14000);

  const v1Intent = directEdit(db, scope, {
    action: "direct",
    workId,
    clips: [
      { source: { artifactId: shot1.artifactId, revisionId: shot1.revisionId }, startMs: 0, endMs: 4000, gain: 0 },
      { source: { artifactId: shot1.artifactId, revisionId: shot1.revisionId }, startMs: 0, endMs: 4000, gain: 0 },
      { source: { artifactId: shot3.artifactId, revisionId: shot3.revisionId }, startMs: 0, endMs: 4000, gain: 0 },
    ],
    music: { artifactId: musicRef.artifactId, revisionId: musicRef.revisionId },
    musicGain: 0.28,
    audioMix: { preset: "dialogue_first", targetLufs: -16 },
  });
  const v1Op = v1Intent.operations[0]!;
  assert.equal(v1Op.parameters.assembly, "mixed_concat");
  const stillSource = { kind: "artifact_revision" as const, artifactId: still.artifactId, revisionId: still.revisionId, digest: still.digest };
  const voiceSource = { kind: "artifact_revision" as const, artifactId: voiceRef.artifactId, revisionId: voiceRef.revisionId, digest: voiceRef.digest };
  const stillSlot = v1Op.inputs.push(stillSource) - 1;
  const voiceSlot = v1Op.inputs.push(voiceSource) - 1;
  v1Intent.inputSources.push(stillSource, voiceSource);
  v1Op.parameters.segments[1] = { kind: "image", inputSlot: stillSlot, durationMs: 4000, kenBurns: "zoom_in" };
  v1Op.parameters.narration = { inputSlot: voiceSlot, timelineStartMs: 0, gain: 1 };
  v1Op.parameters.music = { ...v1Op.parameters.music!, fadeInMs: 400, fadeOutMs: 1200, duckUnderNarration: true };
  const v1Probes = await probeRenderInputs(db, production.blobs, scope, v1Intent);
  const v1Receipt = production.admitLocalRender(ownerId, conversationId, request, v1Intent, v1Probes);
  for (let i = 0; i < 16 && service.getRun(ownerId, v1Receipt.run.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const v1Done = service.getRun(ownerId, v1Receipt.run.id);
  assert.equal(v1Done.state, "succeeded", JSON.stringify(v1Done.issue));
  const v1Ref = v1Done.outputRevisions.at(-1)!;
  const v1Rev = service.readRevision(ownerId, v1Ref.artifactId, v1Ref.revisionId);
  assert.equal(v1Rev.content.format, "media");
  if (v1Rev.content.format !== "media") return;
  const v1File = service.readBlob(ownerId, v1Rev.content.blobId).path;

  // v2 仅把第 2 镜静帧替换为无声视频，音频配置完全不变
  const v2Intent = patchEdit(db, production.blobs, scope, {
    action: "patch",
    runId: v1Done.id,
    baseRevisionId: v1Ref.revisionId,
    pictureReplacements: [{ segmentId: v1Op.parameters.segmentIds![1]!, source: { artifactId: silentShot2.artifactId, revisionId: silentShot2.revisionId }, sourceStartMs: 0 }],
  });
  const v2Probes = await probeRenderInputs(db, production.blobs, scope, v2Intent);
  const v2Receipt = production.admitLocalRender(ownerId, conversationId, request, v2Intent, v2Probes);
  for (let i = 0; i < 16 && service.getRun(ownerId, v2Receipt.run.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const v2Done = service.getRun(ownerId, v2Receipt.run.id);
  assert.equal(v2Done.state, "succeeded", JSON.stringify(v2Done.issue));
  const v2Ref = v2Done.outputRevisions.at(-1)!;
  const v2Rev = service.readRevision(ownerId, v2Ref.artifactId, v2Ref.revisionId);
  assert.equal(v2Rev.content.format, "media");
  if (v2Rev.content.format !== "media") return;
  const v2File = service.readBlob(ownerId, v2Rev.content.blobId).path;

  const decodePcm = async (file: string) =>
    (await run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "2", "-ar", "48000", "-f", "s16le", "-"], {
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
    })).stdout;
  const pcm1 = await decodePcm(v1File);
  const pcm2 = await decodePcm(v2File);
  assert.equal(pcm1.length, pcm2.length, `v1/v2 音频字节数应一致（${pcm1.length} vs ${pcm2.length}）`);
  let diffSamples = 0;
  let firstDiffFrame = -1;
  for (let offset = 0; offset < pcm1.length; offset += 2) {
    if (pcm1.readInt16LE(offset) !== pcm2.readInt16LE(offset)) {
      diffSamples += 1;
      if (firstDiffFrame < 0) firstDiffFrame = Math.floor(offset / 4);
    }
  }
  assert.equal(
    diffSamples,
    0,
    `音频参数未变时 v1/v2 全程应 0 样本差异，实际 diffSamples=${diffSamples} firstDiffFrame=${firstDiffFrame}`,
  );
  // 验证 11.75–11.96s 淡出尾段仍平滑有声（未被 sidechaincompress EOF 截成全零）
  const tailRms = await measureAudioRms(v2File, 11.75, 0.2);
  assert.ok(tailRms > 0.002, `11.75–11.95s 淡出尾段不应被截零，实际 RMS=${tailRms}`);
});
