import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type {
  MediaContent,
  MixedConcatSegments,
  MixedConcatVisualPatches,
  RenderParameters,
  SpeechBoundary,
  SubtitleCues,
  SubtitleTrack,
  Target,
} from "../src/shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import {
  hasUserExplicitCutPoints,
  wantsNarratedAutoPolish,
} from "../src/server/agent/mixed-cut-planner.js";
import { AGENT_SYSTEM_PROMPT, sanitizeGeminiToolSchema } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { snapshotFor } from "../src/server/agent/production-store.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { projectCues, speechCues, validateCues } from "../src/server/agent/subtitle-track.js";
import { newAgentId } from "../src/server/agent/util.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);

/** 生成带多段语音模拟脉冲与静默停顿的合成音频（纯本机 FFmpeg，无外部文件）。 */
async function synthesizePulsedAudioWav(
  outFile: string,
  durationSec: number,
  activeWindowsSec: ReadonlyArray<readonly [number, number]>,
  freqHz = 260,
): Promise<void> {
  const gate = activeWindowsSec.length
    ? activeWindowsSec.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join("+")
    : "0";
  const expr = `0.35*(sin(2*PI*${freqHz}*t)+0.5*sin(2*PI*${freqHz * 2}*t))*(0.7+0.3*sin(2*PI*5*t))*min(1,${gate})`;
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `aevalsrc='${expr}':s=16000:d=${durationSec.toFixed(3)}`,
    "-ac", "1", "-ar", "16000", outFile,
  ]);
}

async function synthesizeFlatToneVideo(outFile: string, durationSec: number): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=0x445566:s=320x180:r=24:d=${durationSec.toFixed(3)}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=16000:duration=${durationSec.toFixed(3)}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outFile,
  ]);
}

async function synthesizeMp3FromWav(wavFile: string, mp3File: string): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-i", wavFile, "-c:a", "libmp3lame", "-b:a", "64k", mp3File,
  ]);
}

async function synthesizeTalkingVideo(
  outFile: string,
  options: {
    durationSec: number;
    fps: number;
    width: number;
    height: number;
    color: string;
    activeWindowsSec: ReadonlyArray<readonly [number, number]>;
    freqHz?: number;
  },
): Promise<void> {
  const wav = `${outFile}.wav`;
  await synthesizePulsedAudioWav(wav, options.durationSec, options.activeWindowsSec, options.freqHz ?? 240);
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${options.color}:s=${options.width}x${options.height}:r=${options.fps}:d=${options.durationSec.toFixed(3)}`,
    "-i", wav,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-shortest", outFile,
  ]);
  await rm(wav, { force: true });
}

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

async function synthesizeImagePng(outFile: string, width: number, height: number, color = "0x112233"): Promise<void> {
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
  options: {
    title: string;
    kind: "video" | "audio" | "image";
    mimeType: "video/mp4" | "audio/mpeg" | "image/png";
    durationMs: number | null;
    dub?: MediaContent["dub"];
  },
) {
  const db = runtime.database;
  const production = runtime.production!;
  const blobs = production.blobs;
  const now = new Date().toISOString();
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
    ...(options.dub ? { dub: options.dub } : {}),
  };
  const rev = insertRevision(db, now, art, null, { title: options.title, kind: options.kind, content }, null, "user_upload");
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, blobDigest: blob.digest };
}

function createRunningTurn(
  runtime: Awaited<ReturnType<typeof buildLocalRuntime>>,
  owner: string,
  conversationId: string,
  text: string,
  options: { target?: Target | null; rawTargetJson?: string } = {},
) {
  const db = runtime.database;
  const now = "2026-12-20T05:00:00.000Z";
  const messageId = newAgentId("msg");
  const requestId = newAgentId("req");
  const target = options.target ?? null;
  insertMessage(db, now, {
    id: messageId,
    ownerId: owner,
    conversationId,
    requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text,
    target,
    references: emptyReferences(),
    createdSeq: nextSeq(db, "messages", conversationId),
  });
  if (options.rawTargetJson !== undefined) {
    db.prepare("UPDATE messages SET target_json = ? WHERE id = ?").run(options.rawTargetJson, messageId);
  }
  insertQueuedRequest(db, now, {
    id: requestId,
    ownerId: owner,
    conversationId,
    commandId: newAgentId("cmd"),
    messageId,
    text,
    target,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, conversationId),
  });
  if (options.rawTargetJson !== undefined) {
    db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(options.rawTargetJson, requestId);
  }
  db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);
  return {
    messageId,
    requestId,
    ctx: {
      actorId: owner,
      conversationId,
      requestId,
      executionEpoch: 1,
      target,
      actionSourceMessageId: messageId,
      toolCallId: newAgentId("tc"),
    } as unknown as RequestContext,
  };
}

test("语音字幕：自然逗号/顿号停顿按语意适读断句，不拆短引导词与数字单位，并保留精确成片偏移", () => {
  const script =
    "欢迎来到云港，和我一起开启这场奇妙的智能制造之旅。"
    + "云港工厂成立于2018年6月5日，总部位于江苏南通，2022年在主板挂牌上市。"
    + "还有一座24米高、可容纳13500个存储位的立体仓。"
    + "每天，有近700吨货物从这里发往各地。"
    + "接下来，就请大家走进透明车间，亲自见证云港的智造实力吧！";

  const rawEntries: Array<[string, number, number]> = [
    ["欢迎", 95, 380], ["来到", 485, 240], ["云港", 735, 420],
    ["和我一起", 1455, 520], ["开启", 1985, 420], ["这场", 2420, 300], ["奇妙", 2730, 320], ["的", 3060, 100], ["智能", 3170, 320], ["制造", 3500, 320], ["之旅", 3830, 380],
    ["云港", 4710, 360], ["工厂", 5080, 380], ["成立于", 5470, 420], ["2018年6月5日", 5900, 1300],
    ["总部", 7480, 380], ["位于", 7870, 260], ["江苏", 8140, 320], ["南通", 8470, 440],
    ["2022", 9210, 520], ["年", 9740, 220], ["在", 9970, 140], ["主板", 10120, 420], ["挂牌", 10550, 320], ["上市", 10880, 440],
    ["还有", 11800, 320], ["一座", 12130, 340], ["24米", 12480, 520], ["高", 13010, 240],
    ["可容纳", 13500, 420], ["13500个", 13930, 1080], ["存储位", 15020, 440], ["的", 15470, 100], ["立体仓", 15580, 560],
    ["每天", 16620, 460],
    ["有近", 17300, 320], ["700吨", 17630, 460], ["货物", 18100, 360], ["从这里", 18470, 420], ["发往", 18900, 260], ["各地", 19170, 440],
    ["接下来", 20090, 500],
    ["就请", 20820, 260], ["大家", 21090, 340], ["走进", 21440, 300], ["透明", 21750, 320], ["车间", 22080, 380],
    ["亲自", 22700, 320], ["见证", 23030, 320], ["云港", 23360, 320], ["的", 23690, 100], ["智造", 23800, 300], ["实力", 24110, 320], ["吧", 24440, 240],
  ];
  const words: SpeechBoundary[] = rawEntries.map(([text, offsetMs, durationMs]) => ({ text, offsetMs, durationMs }));
  const durationMs = 25_000;
  const cues = speechCues({ words, starts: [], ends: [] }, durationMs, script);
  validateCues(cues, durationMs);

  assert.equal(cues.map(c => c.text).join(""), script);
  assert.ok(cues.length >= 9, `应按自然停顿与可读长度切分，实际仅 ${cues.length} 条`);
  assert.ok(cues.some(c => c.text === "欢迎来到云港，"));
  assert.ok(cues.some(c => c.text === "总部位于江苏南通，"));
  assert.ok(cues.some(c => c.text === "还有一座24米高、"));
  assert.ok(cues.some(c => c.text === "每天，有近700吨货物从这里发往各地。"));
  assert.ok(cues.some(c => c.text === "接下来，就请大家走进透明车间，"));
  assert.ok(cues.some(c => c.text === "亲自见证云港的智造实力吧！"));

  const shifted = projectCues(
    cues,
    "blob-dub",
    {
      assembly: "mixed_concat",
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 26_000 }],
      narration: { inputSlot: 1, timelineStartMs: 380 },
    },
    new Map([[0, "blob-v"], [1, "blob-dub"]]),
    words,
  );
  assert.equal(shifted[0]!.startMs, cues[0]!.startMs + 380);
  assert.equal(shifted.at(-1)!.endMs, cues.at(-1)!.endMs + 380);
});

test("意图识别边界：区分明确委托精剪与普通拼接、区分审片定位与用户显式裁切切点", () => {
  assert.equal(wantsNarratedAutoPolish("把这些镜头和配音自动剪成完整成片并加同步字幕"), true);
  assert.equal(wantsNarratedAutoPolish("给这版换新配音并做口型对齐精剪"), true);
  assert.equal(wantsNarratedAutoPolish("把这两段视频直接拼起来"), false);
  assert.equal(wantsNarratedAutoPolish("按顺序原样拼接这两条素材"), false);
  assert.equal(wantsNarratedAutoPolish("不要自动调整切点和口型，合并一下"), false);
  assert.equal(wantsNarratedAutoPolish("生成完拼成完整成片，但保留原切点不要自动调"), false);

  assert.equal(hasUserExplicitCutPoints("第 1 段从 0.0 秒裁到 4.2 秒，再接第二段"), true);
  assert.equal(hasUserExplicitCutPoints("严格按我给的切点拼接"), true);
  assert.equal(hasUserExplicitCutPoints("把一分钟导览剪成完整成片并配音"), false);
  assert.equal(hasUserExplicitCutPoints("你看下 33 秒到 37 秒的角色不一样，修好给我新片"), false);
});

test("异材质混剪规划、真实渲染、幂等防重复修剪、误剪保护与权限边界完整回归", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-six-cut-"));
  const runtime = await buildLocalRuntime(
    dir,
    (blobs, db) => new LocalRenderPort(db, blobs, () => new Date().toISOString(), { workRoot: path.join(dir, "media-work") }),
  );
  t.after(async () => {
    await runtime.close();
    await rm(dir, { force: true, recursive: true });
  });

  const db = runtime.database;
  const production = runtime.production!;
  const owner = "director-owner";
  const otherOwner = "other-owner";
  const now = () => "2026-12-20T05:00:00.000Z";
  const convId = runtime.service.createConversation(owner, { commandId: "conv-1", title: "自动混剪测试" }).conversation.id;
  const convOther = runtime.service.createConversation(owner, { commandId: "conv-2", title: "另一会话" }).conversation.id;
  const workA = createWork(db, now(), { ownerId: owner, conversationId: convId }, "主作品");
  const workB = createWork(db, now(), { ownerId: owner, conversationId: convId }, "无关作品");
  const workOtherConv = createWork(db, now(), { ownerId: owner, conversationId: convOther }, "跨会话作品");
  const catalog = () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() });
  const tools = new BusinessTools(db, now, catalog, undefined, production.blobs, undefined, production);

  // 生成一次异材质合成素材并在各子测试间复用：
  // 24fps 口播A（开口 800ms）、30fps 同机位双句口播B、24fps 无声B-roll、24fps 等幅纯音视频、PNG片尾Logo、MP3独立配音（开口 180ms）
  const talkingAPath = path.join(dir, "talkingA.mp4");
  const talkingBPath = path.join(dir, "talkingB.mp4");
  const brollPath = path.join(dir, "broll.mp4");
  const flatTonePath = path.join(dir, "flatTone.mp4");
  const logoPath = path.join(dir, "logo.png");
  const dubWavPath = path.join(dir, "dub.wav");
  const dubMp3Path = path.join(dir, "dub.mp3");

  await synthesizeTalkingVideo(talkingAPath, {
    durationSec: 8, fps: 24, width: 640, height: 360, color: "0x223344",
    activeWindowsSec: [[0.80, 1.85], [2.25, 3.55], [3.95, 5.40]], freqHz: 240,
  });
  await synthesizeTalkingVideo(talkingBPath, {
    durationSec: 12, fps: 30, width: 640, height: 360, color: "0x334455",
    activeWindowsSec: [[0.90, 2.80], [6.40, 8.80]], freqHz: 280,
  });
  await synthesizeSilentVideo(brollPath, {
    durationSec: 8, fps: 24, width: 640, height: 360, filter: "testsrc2",
  });
  await synthesizeFlatToneVideo(flatTonePath, 5);
  await synthesizeImagePng(logoPath, 640, 360, "0x112233");
  await synthesizePulsedAudioWav(dubWavPath, 10.6, [
    [0.20, 1.05], [1.45, 2.55], [2.95, 4.10],
    [4.45, 6.10], [6.80, 9.20],
  ], 300);
  await synthesizeMp3FromWav(dubWavPath, dubMp3Path);

  const talkingA = await registerLocalMedia(runtime, owner, convId, workA.id, talkingAPath, {
    title: "口播开场", kind: "video", mimeType: "video/mp4", durationMs: 8000,
  });
  const talkingB = await registerLocalMedia(runtime, owner, convId, workA.id, talkingBPath, {
    title: "展台讲解", kind: "video", mimeType: "video/mp4", durationMs: 12000,
  });
  const broll = await registerLocalMedia(runtime, owner, convId, workA.id, brollPath, {
    title: "展厅空镜", kind: "video", mimeType: "video/mp4", durationMs: 8000,
  });
  const flatTone = await registerLocalMedia(runtime, owner, convId, workA.id, flatTonePath, {
    title: "等幅背景音镜头", kind: "video", mimeType: "video/mp4", durationMs: 5000,
  });
  const logoImg = await registerLocalMedia(runtime, owner, convId, workA.id, logoPath, {
    title: "品牌片尾Logo", kind: "image", mimeType: "image/png", durationMs: null,
  });
  const dubBoundaries: SpeechBoundary[] = [
    { text: "大家好", offsetMs: 180, durationMs: 870 },
    { text: "欢迎参观", offsetMs: 1450, durationMs: 1100 },
    { text: "智能产线", offsetMs: 2950, durationMs: 1150 },
    { text: "精准分选", offsetMs: 4450, durationMs: 1650 },
    { text: "高效交付", offsetMs: 6800, durationMs: 1200 },
    { text: "品质保障", offsetMs: 8100, durationMs: 1100 },
  ];
  const dubScript = "大家好，欢迎参观智能产线。精准分选，高效交付，品质保障。";
  const dub = await registerLocalMedia(runtime, owner, convId, workA.id, dubMp3Path, {
    title: "旁白配音", kind: "audio", mimeType: "audio/mpeg", durationMs: 10600,
    dub: { text: dubScript, voice: "zh-CN-XiaoyiNeural", rate: "+12%", granularity: "word", boundaries: dubBoundaries },
  });
  const workBPath = path.join(dir, "workB-exclusive.mp4");
  await synthesizeSilentVideo(workBPath, {
    durationSec: 6, fps: 24, width: 640, height: 360, filter: "smptebars",
  });
  const workBVideo = await registerLocalMedia(runtime, owner, convId, workB.id, workBPath, {
    title: "无关作品素材", kind: "video", mimeType: "video/mp4", durationMs: 6000,
  });
  const crossConvVideo = await registerLocalMedia(runtime, owner, convOther, workOtherConv.id, talkingAPath, {
    title: "跨会话素材", kind: "video", mimeType: "video/mp4", durationMs: 8000,
  });

  // 为主作品登记并认可一份已校对字幕轨（含用户校对文本，绝不可被改动）
  const approvedCues: SubtitleCues = [
    { id: "cue-1", startMs: 180, endMs: 1050, text: "大家好，" },
    { id: "cue-2", startMs: 1450, endMs: 4100, text: "欢迎参观智能产线。" },
    { id: "cue-3", startMs: 4450, endMs: 6100, text: "精准分选，" },
    { id: "cue-4", startMs: 6800, endMs: 9200, text: "高效交付，品质保障。" },
  ];
  const manualTrack: SubtitleTrack = {
    format: "subtitles",
    source: { artifactId: dub.artifactId, revisionId: dub.revisionId },
    alignment: "tts_word",
    stylePreset: "clean_bottom",
    words: dubBoundaries,
    cues: approvedCues,
  };
  const subReceipt = registerSubtitle(
    db, now(), { ownerId: owner, conversationId: convId },
    requireWork(db, owner, convId, workA.id),
    { artifactId: dub.artifactId, revisionId: dub.revisionId },
    manualTrack, null,
  );
  const subState = parseCreationState(requireWork(db, owner, convId, workA.id));
  const subGroup = subState.groups.find(g => g.items.some(i => i.role === "subtitle"))!;
  const subItem = subGroup.items.find(i => i.role === "subtitle")!;
  const msgApproveId = newAgentId("msg");
  insertMessage(db, now(), {
    id: msgApproveId,
    ownerId: owner,
    conversationId: convId,
    requestId: null,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "认可字幕。",
    target: null,
    references: emptyReferences(),
    createdSeq: nextSeq(db, "messages", convId),
  });
  recordReviewConfirmation(db, now(), { ownerId: owner, conversationId: convId }, {
    workId: workA.id, groupId: subGroup.id, items: [{ itemId: subItem.id, source: subItem.draft! }], action: "approve",
  }, { kind: "user_message", messageId: msgApproveId });

  const refA = { kind: "artifact_revision" as const, artifactId: talkingA.artifactId, revisionId: talkingA.revisionId, digest: talkingA.digest };
  const refB = { kind: "artifact_revision" as const, artifactId: talkingB.artifactId, revisionId: talkingB.revisionId, digest: talkingB.digest };
  const refBroll = { kind: "artifact_revision" as const, artifactId: broll.artifactId, revisionId: broll.revisionId, digest: broll.digest };
  const refFlat = { kind: "artifact_revision" as const, artifactId: flatTone.artifactId, revisionId: flatTone.revisionId, digest: flatTone.digest };
  const refLogo = { kind: "artifact_revision" as const, artifactId: logoImg.artifactId, revisionId: logoImg.revisionId, digest: logoImg.digest };
  const refDub = { kind: "artifact_revision" as const, artifactId: dub.artifactId, revisionId: dub.revisionId, digest: dub.digest };

  await t.test("1) Pi 工具注册与 Gemini Schema 净化（含 blob.digest 契约一致）", () => {
    const defs = buildAgentTools({ current: null }, tools);
    const planTool = defs.find(d => d.name === "plan_mixed_cut");
    assert.ok(planTool, "生产装配必须注册 plan_mixed_cut");
    const sanitized = sanitizeGeminiToolSchema(planTool!.parameters);
    assert.ok(sanitized && typeof sanitized === "object");
    const serialized = JSON.stringify(planTool!.parameters);
    assert.match(serialized, /"blobId".*"digest"|"digest".*"blobId"/, "blob 输入分支须与 InputRef 契约一致接受 digest");
  });

  await t.test("2) plan_mixed_cut 显式 cutawayInputs 全链路 + 送 render_project 零重复修剪 + 真实 MP4 出片", async () => {
    const turn = createRunningTurn(runtime, owner, convId, "把这些镜头和配音自动剪成完整成片并加同步字幕，口型尽量对齐。");

    const plan = await tools.planMixedCut(turn.ctx, {
      workId: workA.id,
      inputs: [refA, refB, refBroll, refDub],
      cutawayInputs: [refBroll],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4200, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 600, durationMs: 2400, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 6200, durationMs: 3600, originalGain: 0 },
        { kind: "video", inputSlot: 2, startMs: 0, durationMs: 600, originalGain: 0 },
      ],
      narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
      fps: 24,
      width: 640,
      height: 360,
    });

    // 披露与隐私边界
    assert.equal(plan.lipSyncCertified, false);
    assert.equal(plan.framesSentToModel, false);
    assert.equal(plan.transcriptExposed, false);

    // 1) 口播首镜声画偏差显著缩小
    const seg0Report = plan.segmentAlignments.find(r => r.segmentIndex === 0)!;
    assert.ok(seg0Report.beforeOffsetMs !== null && seg0Report.beforeOffsetMs >= 400, `预期初始偏差 >= 400ms，实际 ${seg0Report.beforeOffsetMs}`);
    assert.ok(seg0Report.afterOffsetMs !== null && seg0Report.afterOffsetMs < seg0Report.beforeOffsetMs, `对齐后偏差未下降: ${JSON.stringify(seg0Report)}`);
    assert.ok(seg0Report.afterOffsetMs <= 120, `对齐后偏差应 <= 120ms，实际 ${seg0Report.afterOffsetMs}`);

    // 2) 同源硬跳剪由 Pi 显式传入的 cutawayInputs 修复，且总时长严格守恒
    assert.equal(plan.evidenceSummary.jumpCutsDetected, 1);
    assert.equal(plan.evidenceSummary.jumpCutsRepaired, 1);
    assert.equal(plan.totalDurationMs, 10800);
    const plannedSlots = plan.recommendedParameters.segments.map(s => s.inputSlot);
    for (let i = 0; i < plannedSlots.length - 1; i++) {
      assert.notEqual(plannedSlots[i] === 1 && plannedSlots[i + 1] === 1, true, `仍残留同机位硬跳剪: ${JSON.stringify(plannedSlots)}`);
    }

    // 3) 600ms 无声短尾镜已由前段吸收
    assert.equal(plan.tailShot.detected, true);
    assert.equal(plan.tailShot.repaired, true);
    assert.equal(plan.tailShot.strategy, "absorbed_into_previous");
    assert.ok(plan.recommendedParameters.segments.at(-1)!.durationMs >= 1000);

    // 4) 绑定本作品已认可字幕轨且原文原样保留
    assert.equal(plan.subtitlePlan.status, "approved_ready");
    assert.deepEqual(plan.recommendedParameters.subtitles?.track, subReceipt.artifact);

    // 5) 数学幂等性：把推荐结果再送 plan_mixed_cut，不应二次修剪或偏移
    const planSecond = await tools.planMixedCut(turn.ctx, {
      workId: workA.id,
      inputs: plan.recommendedInputs,
      segments: plan.recommendedParameters.segments,
      segmentIds: plan.recommendedParameters.segmentIds,
      ...(plan.recommendedParameters.narration ? { narration: plan.recommendedParameters.narration } : {}),
      ...(plan.recommendedParameters.subtitles ? { subtitles: plan.recommendedParameters.subtitles } : {}),
      ...(plan.recommendedParameters.fps !== undefined ? { fps: plan.recommendedParameters.fps } : {}),
      ...(plan.recommendedParameters.width !== undefined ? { width: plan.recommendedParameters.width } : {}),
      ...(plan.recommendedParameters.height !== undefined ? { height: plan.recommendedParameters.height } : {}),
    });
    assert.deepEqual(planSecond.recommendedParameters.segments, plan.recommendedParameters.segments);
    assert.deepEqual(planSecond.recommendedParameters.narration, plan.recommendedParameters.narration);

    // 6) 推荐结果 + 角标贴片送入 render_project：严禁重复修剪，并经 LocalRenderPort 真实产出可播放 MP4
    const receipt = await tools.renderProject(turn.ctx, {
      workId: workA.id,
      title: "规划后正式渲染",
      scope: "按 plan_mixed_cut 推荐参数渲染完整成片",
      purpose: "draft",
      inputSources: plan.recommendedInputs.filter(ref => ref.kind === "artifact_revision"),
      reviewInputs: [],
      operations: [{
        operationId: "render-planned",
        outputSlot: "final",
        inputs: plan.recommendedInputs,
        parameters: {
          ...plan.recommendedParameters,
          segmentIds: plan.recommendedParameters.segmentIds as [string, ...string[]],
          visualPatches: [
            { kind: "text_patch", startMs: 0, endMs: 10800, text: "AI生成示意", keyframes: [{ timeMs: 0, x: 0.78, y: 0.04, width: 0.18, height: 0.06 }] },
          ],
        },
        target: {
          group: { mode: "create", key: "g-planned", title: "成片", nextIntent: null },
          item: { mode: "create", key: "i-planned", label: "正式混剪", role: "video", required: false },
        },
      }],
    });
    const frozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(receipt.run.id) as never);
    const frozenParams = frozen.spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.deepEqual(frozenParams.segments, plan.recommendedParameters.segments, "plan_mixed_cut 推荐结果送 render_project 不得重复修剪");
    assert.deepEqual(frozenParams.narration, plan.recommendedParameters.narration);
    assert.deepEqual(frozenParams.subtitles, plan.recommendedParameters.subtitles);
    assert.equal(frozenParams.visualPatches?.length, 1);

    // 驱动本地渲染出真实 MP4 并用 ffprobe 验证
    await runtime.worker!.pollOnce();
    const runAfter = db.prepare("SELECT state FROM production_runs WHERE id=?").get(receipt.run.id) as { state: string };
    assert.equal(runAfter.state, "succeeded");
    const opRow = db.prepare("SELECT output_blob_id FROM production_operations WHERE run_id=?").get(receipt.run.id) as { output_blob_id: string };
    assert.ok(opRow.output_blob_id);
    const outBlob = production.blobs.get(owner, opRow.output_blob_id);
    const probed = await probeVideoFile(production.blobs.filePath(outBlob.digest));
    assert.equal(probed.hasAudio, true);
    assert.ok(Math.abs(probed.videoDurationMs - 10800) <= 250, `真实成片时长应约 10800ms，实际 ${probed.videoDurationMs}ms`);

    // 确认已认可字幕轨在数据库中一字未改
    const subRevRow = db.prepare("SELECT content_json FROM artifact_revisions WHERE id=?").get(subReceipt.artifact.revisionId) as { content_json: string };
    assert.deepEqual((JSON.parse(subRevRow.content_json) as SubtitleTrack).cues, approvedCues);
  });

  await t.test("3) 反例：无 cutawayInputs 绝不盲抓 inputs 里无关无声槽；缺语音证据给出可执行替代", async () => {
    const turn = createRunningTurn(runtime, owner, convId, "请做自动混剪规划。");
    const plan = await tools.planMixedCut(turn.ctx, {
      workId: workA.id,
      // 注意：refBroll 虽然在 inputs 里且完全无声，但未传入 cutawayInputs，绝不可被盲目当作语义空镜插入跳剪处！
      inputs: [refFlat, refB, refBroll, refDub],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 3600, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 600, durationMs: 2400, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 6200, durationMs: 3600, originalGain: 0 },
      ],
      narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
      fps: 24,
    });

    // 等幅纯音视频缺少语音包络证据 -> insufficient_evidence + 可执行替代
    const flatRep = plan.segmentAlignments.find(r => r.segmentIndex === 0)!;
    assert.equal(flatRep.status, "insufficient_evidence");
    assert.ok((flatRep.alternatives?.length ?? 0) > 0);

    // 同源跳剪检出但绝不盲插 inputs[2]（refBroll），仅回报替代方案
    assert.equal(plan.jumpCuts.length, 1);
    assert.equal(plan.jumpCuts[0]!.repaired, false);
    assert.ok((plan.jumpCuts[0]!.alternatives?.length ?? 0) > 0);
    assert.equal(plan.recommendedParameters.segments.length, 3);
    assert.deepEqual(plan.recommendedParameters.segments.map(s => s.inputSlot), [0, 1, 1]);
  });

  const markRunFinished = (runId: string) => {
    db.prepare("UPDATE production_runs SET state='succeeded' WHERE id=?").run(runId);
  };

  await t.test("4) 反例：render_project 保护普通拼接、用户显式切点、原音段与三类刻意短尾（片尾Logo/有声尾镜/尾段贴片）", async () => {
    // 4a) 普通拼接请求：绝不触发自动对齐或短尾吸收（总长 10800ms >= 10600ms 旁白）
    const plainTurn = createRunningTurn(runtime, owner, convId, "把这几段视频直接拼起来，原样合并。");
    const plainSegs: MixedConcatSegments = [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4200, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 600, durationMs: 6000, originalGain: 0 },
      { kind: "video", inputSlot: 2, startMs: 0, durationMs: 600, originalGain: 0 },
    ];
    const plainRes = await tools.renderProject(plainTurn.ctx, {
      workId: workA.id,
      title: "普通拼接",
      scope: "直接拼接素材",
      purpose: "draft",
      inputSources: [refA, refB, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "plain-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["p1", "p2", "p3"],
          segments: plainSegs,
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
        },
        target: {
          group: { mode: "create", key: "gp", title: "普通拼接", nextIntent: null },
          item: { mode: "create", key: "ip", label: "拼接", role: "video", required: false },
        },
      }],
    });
    const plainFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(plainRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.deepEqual(plainFrozen.segments, plainSegs, "普通拼接不得改写任意段切点或吸收短尾");
    assert.equal(plainFrozen.narration?.timelineStartMs, 0);
    markRunFinished(plainRes.run.id);

    // 4b) 用户显式切点：即使带精剪词，也严禁改动切点或尾镜
    const explicitTurn = createRunningTurn(runtime, owner, convId, "把第 1 段从 0.0 秒裁到 4.2 秒，精剪成完整成片。");
    const explicitRes = await tools.renderProject(explicitTurn.ctx, {
      workId: workA.id,
      title: "显式切点",
      scope: "按用户指定切点合成",
      purpose: "draft",
      inputSources: [refA, refB, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "explicit-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["e1", "e2", "e3"],
          segments: plainSegs,
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
        },
        target: {
          group: { mode: "create", key: "ge", title: "显式切点", nextIntent: null },
          item: { mode: "create", key: "ie", label: "切点版", role: "video", required: false },
        },
      }],
    });
    const explicitFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(explicitRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.deepEqual(explicitFrozen.segments, plainSegs, "用户显式切点不得被自动移动或吸收");
    markRunFinished(explicitRes.run.id);

    // 4c) 三类刻意短尾（图片片尾Logo / 有声原音尾镜 / 带尾段贴片短尾）均完整保留
    const polishTurn = createRunningTurn(runtime, owner, convId, "请自动精剪成完整成片并做口型对齐。");
    const logoTailPlan = await tools.planMixedCut(polishTurn.ctx, {
      workId: workA.id,
      inputs: [refA, refLogo, refDub],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
        { kind: "image", inputSlot: 1, durationMs: 700 },
      ],
      narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
      fps: 24,
    });
    assert.equal(logoTailPlan.tailShot.strategy, "preserved_intentional");
    assert.equal(logoTailPlan.recommendedParameters.segments.length, 2);
    assert.equal(logoTailPlan.recommendedParameters.segments[1]!.kind, "image");
    assert.equal(logoTailPlan.recommendedParameters.segments[1]!.durationMs, 700);

    const audibleTailPlan = await tools.planMixedCut(polishTurn.ctx, {
      workId: workA.id,
      inputs: [refA, refB, refDub],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 900, durationMs: 800, originalGain: 1 },
      ],
      narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
      fps: 24,
    });
    assert.equal(audibleTailPlan.tailShot.strategy, "preserved_intentional");
    assert.equal(audibleTailPlan.recommendedParameters.segments.length, 2);
    assert.equal(audibleTailPlan.segmentAlignments.find(r => r.segmentIndex === 1)?.status, "keeps_original_audio");

    const overlayTailRes = await tools.renderProject(polishTurn.ctx, {
      workId: workA.id,
      title: "带片尾贴片短尾",
      scope: "片尾 700ms 带文字标",
      purpose: "draft",
      inputSources: [refA, refB, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "tail-patch-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["t1", "t2", "t3"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5100, originalGain: 0 },
            { kind: "video", inputSlot: 2, startMs: 0, durationMs: 700, originalGain: 0 },
          ],
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
          visualPatches: [
            { kind: "text_patch", startMs: 10100, endMs: 10800, text: "品牌口号", keyframes: [{ timeMs: 10100, x: 0.3, y: 0.45, width: 0.4, height: 0.12 }] },
          ],
        },
        target: {
          group: { mode: "create", key: "gtp", title: "尾标版", nextIntent: null },
          item: { mode: "create", key: "itp", label: "尾标", role: "video", required: false },
        },
      }],
    });
    const overlayTailFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(overlayTailRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.equal(overlayTailFrozen.segments.length, 3, "带专属尾段贴片的短尾镜绝不能被吸收");
    assert.equal(overlayTailFrozen.segments[2]!.durationMs, 700);
    markRunFinished(overlayTailRes.run.id);

    // 4d) lockCut=true 锁定短尾或切点同样不被吸收
    const lockedTailPlan = await tools.planMixedCut(polishTurn.ctx, {
      workId: workA.id,
      inputs: [refA, refBroll, refDub],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0, lockCut: true },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 700, originalGain: 0, lockCut: true },
      ],
      narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
      fps: 24,
    });
    assert.equal(lockedTailPlan.tailShot.strategy, "preserved_locked");
    const lockedSeg0 = lockedTailPlan.recommendedParameters.segments[0]!;
    assert.equal(lockedSeg0.kind, "video");
    assert.equal(lockedSeg0.startMs, 0);
    assert.equal(lockedTailPlan.recommendedParameters.segments.length, 2);
  });

  await t.test("5) 批量底部 text_patch 内容证据护栏：仅拦截与配音相符的模拟字幕，保留非配音底部数据卡并严守“不要字幕”", async () => {
    // 6 条与真实配音文案逐句吻合的底部模拟字幕 + 1 条右上角水印
    const bulkNarrationPatches: MixedConcatVisualPatches = [
      { kind: "text_patch", startMs: 0, endMs: 10800, text: "AI生成示意", keyframes: [{ timeMs: 0, x: 0.78, y: 0.04, width: 0.18, height: 0.06 }] },
      { kind: "text_patch", startMs: 180, endMs: 1050, text: "大家好，", keyframes: [{ timeMs: 180, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 1450, endMs: 2600, text: "欢迎参观", keyframes: [{ timeMs: 1450, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 2950, endMs: 4100, text: "智能产线。", keyframes: [{ timeMs: 2950, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 4450, endMs: 6100, text: "精准分选，", keyframes: [{ timeMs: 4450, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 6800, endMs: 8000, text: "高效交付，", keyframes: [{ timeMs: 6800, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 8100, endMs: 9200, text: "品质保障。", keyframes: [{ timeMs: 8100, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
    ];
    // 6 条处于相同底部坐标但文案为产品参数/数据卡的合法贴片（与配音文案无关，绝不可按几何位置误删！）
    const bottomDataCards: MixedConcatVisualPatches = [
      { kind: "text_patch", startMs: 200, endMs: 1500, text: "额定功率 18.5 kW", keyframes: [{ timeMs: 200, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 1600, endMs: 3000, text: "恒温仓储 16°C", keyframes: [{ timeMs: 1600, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 3100, endMs: 4600, text: "洁净等级 ISO-7", keyframes: [{ timeMs: 3100, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 4700, endMs: 6200, text: "日吞吐 700 吨", keyframes: [{ timeMs: 4700, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 6300, endMs: 7900, text: "全链路溯源码", keyframes: [{ timeMs: 6300, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
      { kind: "text_patch", startMs: 8000, endMs: 9600, text: "48h 冷链直发", keyframes: [{ timeMs: 8000, x: 0.1, y: 0.84, width: 0.8, height: 0.1 }] },
    ];

    // 5a) 主作品已有已认可字幕轨 -> 自动改绑 subtitles、清理 6 条与配音相符的模拟字幕、保留右上角水印
    const turnA = createRunningTurn(runtime, owner, convId, "把这些素材和配音自动剪成完整成片并加同步字幕。");
    const resA = await tools.renderProject(turnA.ctx, {
      workId: workA.id,
      title: "批量字幕拦截替换",
      scope: "自动替换批量模拟字幕",
      purpose: "draft",
      inputSources: [refA, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "bulk-replace-1",
        outputSlot: "final",
        inputs: [refA, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["b1", "b2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5800, originalGain: 0 },
          ],
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
          visualPatches: bulkNarrationPatches,
        },
        target: {
          group: { mode: "create", key: "gbulk", title: "成片", nextIntent: null },
          item: { mode: "create", key: "ibulk", label: "替换版", role: "video", required: false },
        },
      }],
    });
    const frozenA = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(resA.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.deepEqual(frozenA.subtitles?.track, subReceipt.artifact);
    assert.equal(frozenA.visualPatches?.length, 1);
    assert.equal(frozenA.visualPatches?.[0]?.text, "AI生成示意");
    markRunFinished(resA.run.id);

    // 5b) 6 条底部产品数据卡（文案与配音不符）-> 原样全部保留，绝不误删、绝不误绑字幕（即便用户说不要字幕也顺利放行）
    const turnCards = createRunningTurn(runtime, owner, convId, "把素材和配音拼成视频，不要字幕，保留底部参数说明。");
    const resCards = await tools.renderProject(turnCards.ctx, {
      workId: workA.id,
      title: "底部数据卡保留",
      scope: "保留 6 条底部产品参数说明",
      purpose: "draft",
      inputSources: [refA, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "cards-keep-1",
        outputSlot: "final",
        inputs: [refA, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["c1", "c2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5800, originalGain: 0 },
          ],
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
          visualPatches: bottomDataCards,
        },
        target: {
          group: { mode: "create", key: "gcards", title: "参数版", nextIntent: null },
          item: { mode: "create", key: "icards", label: "参数版", role: "video", required: false },
        },
      }],
    });
    const frozenCards = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(resCards.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.equal(frozenCards.subtitles, undefined, "用户明确不要字幕且底部为非配音数据卡时绝不自动绑定字幕");
    assert.equal(frozenCards.visualPatches?.length, 6, "6 条底部数据卡必须全部原样保留，绝不可按几何坐标误删");
    markRunFinished(resCards.run.id);

    // 5c) 用户明确不要字幕但模型偷渡 6 条与配音相符的底部模拟字幕 -> 绝不自动绑定字幕，明确拒单
    const turnForbid = createRunningTurn(runtime, owner, convId, "自动剪成完整成片，不要字幕。");
    await assert.rejects(
      () => tools.renderProject(turnForbid.ctx, {
        workId: workA.id,
        title: "禁字幕拒偷渡",
        scope: "禁字幕但塞入模拟字幕",
        purpose: "draft",
        inputSources: [refA, refBroll, refDub],
        reviewInputs: [],
        operations: [{
          operationId: "forbid-bulk-1",
          outputSlot: "final",
          inputs: [refA, refBroll, refDub],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
            segmentIds: ["f1", "f2"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5800, originalGain: 0 },
            ],
            narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
            visualPatches: bulkNarrationPatches,
          },
          target: {
            group: { mode: "create", key: "gf", title: "拒单", nextIntent: null },
            item: { mode: "create", key: "if", label: "拒单", role: "video", required: false },
          },
        }],
      }),
      (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /不要字幕/.test(err.message ?? ""),
    );

    // 5d) 无已认可字幕轨的作品（配音带原稿词界）-> 拒绝 6 条与配音相符的底部模拟字幕并引导 create_subtitles
    const workBDub = await registerLocalMedia(runtime, owner, convId, workB.id, dubMp3Path, {
      title: "无字幕作品配音", kind: "audio", mimeType: "audio/mpeg", durationMs: 10600,
      dub: { text: dubScript, voice: "zh-CN-XiaoyiNeural", rate: "+12%", granularity: "word", boundaries: dubBoundaries },
    });
    const turnB = createRunningTurn(runtime, owner, convId, "把素材和配音拼成视频。");
    const workBVideoRef = { kind: "artifact_revision" as const, artifactId: workBVideo.artifactId, revisionId: workBVideo.revisionId, digest: workBVideo.digest };
    const workBDubRef = { kind: "artifact_revision" as const, artifactId: workBDub.artifactId, revisionId: workBDub.revisionId, digest: workBDub.digest };
    await assert.rejects(
      () => tools.renderProject(turnB.ctx, {
        workId: workB.id,
        title: "禁止手填字幕",
        scope: "尝试用6条text_patch模拟字幕",
        purpose: "draft",
        inputSources: [workBVideoRef, workBDubRef],
        reviewInputs: [],
        operations: [{
          operationId: "bulk-reject-1",
          outputSlot: "final",
          inputs: [workBVideoRef, workBDubRef],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
            segmentIds: ["r1", "r2"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5600, originalGain: 0 },
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5200, originalGain: 0 },
            ],
            narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
            visualPatches: bulkNarrationPatches,
          },
          target: {
            group: { mode: "create", key: "gr", title: "拒单", nextIntent: null },
            item: { mode: "create", key: "ir", label: "拒单", role: "video", required: false },
          },
        }],
      }),
      (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /create_subtitles/.test(err.message ?? ""),
    );

    // 5e) 待审未认可字幕草稿（draft_pending_approval，音频无 dub 元数据仅靠草稿 cues 提供内容证据）：
    // plan_mixed_cut 不崩溃且如实回报 draft_pending_approval；render_project 拒绝模拟字幕并引导认可草稿，同时保留底部产品数据卡
    const workDraft = createWork(db, now(), { ownerId: owner, conversationId: convId }, "待审字幕作品");
    const draftVid = await registerLocalMedia(runtime, owner, convId, workDraft.id, talkingAPath, {
      title: "待审作品镜头", kind: "video", mimeType: "video/mp4", durationMs: 8000,
    });
    const draftVid2 = await registerLocalMedia(runtime, owner, convId, workDraft.id, brollPath, {
      title: "待审作品空镜", kind: "video", mimeType: "video/mp4", durationMs: 8000,
    });
    const draftDub = await registerLocalMedia(runtime, owner, convId, workDraft.id, dubMp3Path, {
      title: "待审作品配音", kind: "audio", mimeType: "audio/mpeg", durationMs: 10600,
    });
    const draftSub = registerSubtitle(
      db, now(), { ownerId: owner, conversationId: convId },
      requireWork(db, owner, convId, workDraft.id),
      { artifactId: draftDub.artifactId, revisionId: draftDub.revisionId },
      { ...manualTrack, source: { artifactId: draftDub.artifactId, revisionId: draftDub.revisionId } },
      null,
    );
    const refDraftV1 = { kind: "artifact_revision" as const, artifactId: draftVid.artifactId, revisionId: draftVid.revisionId, digest: draftVid.digest };
    const refDraftV2 = { kind: "artifact_revision" as const, artifactId: draftVid2.artifactId, revisionId: draftVid2.revisionId, digest: draftVid2.digest };
    const refDraftDub = { kind: "artifact_revision" as const, artifactId: draftDub.artifactId, revisionId: draftDub.revisionId, digest: draftDub.digest };

    const turnDraft = createRunningTurn(runtime, owner, convId, "请做自动混剪规划并查看字幕状态。");
    const draftPlan = await tools.planMixedCut(turnDraft.ctx, {
      workId: workDraft.id,
      inputs: [refDraftV1, refDraftV2, refDraftDub],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5800, originalGain: 0 },
      ],
      narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
      fps: 24,
    });
    assert.equal(draftPlan.subtitlePlan.status, "draft_pending_approval");
    assert.deepEqual(draftPlan.subtitlePlan.draftTrackRef, draftSub.artifact);
    assert.equal(draftPlan.recommendedParameters.subtitles, undefined, "未认可草稿绝不可绕过审阅自动绑定");

    await assert.rejects(
      () => tools.renderProject(turnDraft.ctx, {
        workId: workDraft.id,
        title: "待审草稿拒模拟字幕",
        scope: "尝试用6条与草稿相符的text_patch替代待审字幕",
        purpose: "draft",
        inputSources: [refDraftV1, refDraftV2, refDraftDub],
        reviewInputs: [],
        operations: [{
          operationId: "draft-bulk-reject-1",
          outputSlot: "final",
          inputs: [refDraftV1, refDraftV2, refDraftDub],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
            segmentIds: ["d1", "d2"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5800, originalGain: 0 },
            ],
            narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
            visualPatches: bulkNarrationPatches,
          },
          target: {
            group: { mode: "create", key: "gdr", title: "拒单", nextIntent: null },
            item: { mode: "create", key: "idr", label: "拒单", role: "video", required: false },
          },
        }],
      }),
      (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /待审字幕草稿/.test(err.message ?? ""),
    );
    const draftCardsRes = await tools.renderProject(turnDraft.ctx, {
      workId: workDraft.id,
      title: "待审作品保留底部数据卡",
      scope: "保留非字幕底部数据卡",
      purpose: "draft",
      inputSources: [refDraftV1, refDraftV2, refDraftDub],
      reviewInputs: [],
      operations: [{
        operationId: "draft-cards-keep-1",
        outputSlot: "final",
        inputs: [refDraftV1, refDraftV2, refDraftDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["dc1", "dc2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5800, originalGain: 0 },
          ],
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
          visualPatches: bottomDataCards,
        },
        target: {
          group: { mode: "create", key: "gdc", title: "数据卡", nextIntent: null },
          item: { mode: "create", key: "idc", label: "数据卡", role: "video", required: false },
        },
      }],
    });
    const draftCardsFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(draftCardsRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.equal(draftCardsFrozen.visualPatches?.length, 6);
    assert.equal(draftCardsFrozen.subtitles, undefined);
    markRunFinished(draftCardsRes.run.id);
  });

  await t.test("6) plan_mixed_cut 权限与归属反例：owner/work/target/跨会话/摘要篡改/在途关闭/禁止审片", async () => {
    const turn = createRunningTurn(runtime, owner, convId, "请做自动混剪规划。");
    const baseInput = {
      workId: workA.id,
      inputs: [refA, refDub],
      segments: [{ kind: "video" as const, inputSlot: 0, startMs: 0, durationMs: 4200, originalGain: 0 }],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    };

    // 6a) 跨 owner
    await assert.rejects(
      () => tools.planMixedCut({ ...turn.ctx, actorId: otherOwner }, baseInput),
      (err: { code?: string }) => err.code === "REQUEST_NOT_RUNNING",
    );

    // 6b) 跨会话 workId / 跨会话 artifact_revision / 跨会话裸 blob
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, { ...baseInput, workId: workOtherConv.id }),
      (err: { code?: string }) => err.code === "NOT_FOUND",
    );
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        ...baseInput,
        inputs: [
          { kind: "artifact_revision", artifactId: crossConvVideo.artifactId, revisionId: crossConvVideo.revisionId, digest: crossConvVideo.digest },
          refDub,
        ],
      }),
      (err: { code?: string }) => err.code === "NOT_FOUND",
    );
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        ...baseInput,
        inputs: [{ kind: "blob", blobId: crossConvVideo.blobId, digest: crossConvVideo.blobDigest }, refDub],
      }),
      (err: { code?: string }) => err.code === "NOT_FOUND",
    );

    // 6c) 跨作品 artifact_revision（inputs & cutawayInputs）与跨作品裸 blob
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        ...baseInput,
        inputs: [
          { kind: "artifact_revision", artifactId: workBVideo.artifactId, revisionId: workBVideo.revisionId, digest: workBVideo.digest },
          refDub,
        ],
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    );
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        ...baseInput,
        cutawayInputs: [
          { kind: "artifact_revision", artifactId: workBVideo.artifactId, revisionId: workBVideo.revisionId, digest: workBVideo.digest },
        ],
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    );
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        ...baseInput,
        inputs: [{ kind: "blob", blobId: workBVideo.blobId, digest: workBVideo.blobDigest }, refDub],
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    );

    // 6d) 篡改 revision digest 或裸 blob digest -> STALE_REVISION
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        ...baseInput,
        inputs: [{ ...refA, digest: "0".repeat(64) }, refDub],
      }),
      (err: { code?: string }) => err.code === "STALE_REVISION",
    );
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        ...baseInput,
        inputs: [{ kind: "blob", blobId: talkingA.blobId, digest: "f".repeat(64) }, refDub],
      }),
      (err: { code?: string }) => err.code === "STALE_REVISION",
    );

    // 6e) 当前回合显式 target 指向作品 B 或 target_json 损坏 -> TARGET_SCOPE_MISMATCH（失败关闭）
    const wrongTargetTurn = createRunningTurn(runtime, owner, convId, "帮我规划一下混剪。", {
      target: { workId: workB.id, artifactId: workBVideo.artifactId, revisionId: workBVideo.revisionId },
    });
    await assert.rejects(
      () => tools.planMixedCut(wrongTargetTurn.ctx, baseInput),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    );
    const corruptTargetTurn = createRunningTurn(runtime, owner, convId, "帮我规划一下混剪。", { rawTargetJson: "{corrupt" });
    await assert.rejects(
      () => tools.planMixedCut(corruptTargetTurn.ctx, baseInput),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    );

    // 6f) 用户明确禁止检查或动原片 -> AUTHORIZATION_REQUIRED
    const forbidTurn = createRunningTurn(runtime, owner, convId, "禁止检查这个视频，不要动原片。");
    await assert.rejects(
      () => tools.planMixedCut(forbidTurn.ctx, baseInput),
      (err: { code?: string }) => err.code === "AUTHORIZATION_REQUIRED",
    );

    // 6g) 在途请求已交付关闭 / 已停手 / 过期 epoch -> 明确拒绝
    const closedTurn = createRunningTurn(runtime, owner, convId, "请做自动混剪规划。");
    db.prepare("UPDATE requests SET delivery_closed = 1 WHERE id = ?").run(closedTurn.requestId);
    await assert.rejects(
      () => tools.planMixedCut(closedTurn.ctx, baseInput),
      (err: { code?: string }) => err.code === "DELIVERY_CLOSED",
    );
    await assert.rejects(
      () => tools.planMixedCut({ ...turn.ctx, executionEpoch: 99 }, baseInput),
      (err: { code?: string }) => err.code === "REQUEST_NOT_RUNNING",
    );
    // 6h) 跨作品 subtitles.track -> TARGET_SCOPE_MISMATCH
    await assert.rejects(
      () => tools.planMixedCut(turn.ctx, {
        workId: workB.id,
        inputs: [{ kind: "artifact_revision", artifactId: workBVideo.artifactId, revisionId: workBVideo.revisionId, digest: workBVideo.digest }],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4200, originalGain: 1 }],
        subtitles: { track: subReceipt.artifact, mode: "burn_in" },
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    );
  });

  await t.test("7) activeContinuation：保留原 6 工具白名单，且仅以已核实源用户消息的精确切点与负向为约束（不被续剪唤醒文案覆盖）", async () => {
    const seedContinuationTurn = (
      sourceUserText: string,
      allowedRevisionIds: string[],
    ) => {
      const srcTurn = createRunningTurn(runtime, owner, convId, sourceUserText);
      db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(srcTurn.requestId);
      const propId = newAgentId("prop");
      const snapId = newAgentId("snap");
      const triggerRunId = newAgentId("run");
      db.prepare(
        `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
         VALUES(?,?,?,?,?,'accepted','0','2026-12-21T00:00:00.000Z',?,1,?,?,?)`,
      ).run(propId, convId, owner, newAgentId("dig"), "{}", triggerRunId, nextSeq(db, "proposals", convId), now(), now());
      db.prepare(
        `INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?,?,?,?)`,
      ).run(snapId, "{}", newAgentId("dig"), now());
      const nextRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS seq FROM production_runs WHERE conversation_id=?").get(convId) as { seq: number }).seq;
      db.prepare(
        `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, title, state, revision, created_seq, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)`,
      ).run(triggerRunId, owner, convId, workA.id, snapId, propId, "触发运行", nextRunSeq, now(), now());

      // 模拟真实自动续剪唤醒请求（复用源 message_id，但 requests.text 为系统唤醒文案）：
      // 故意在唤醒文案中放入“自动精剪并加同步字幕”，核实服务端绝不把它当用户原话重算授权
      const wakeupRequestId = newAgentId("req");
      insertQueuedRequest(db, now(), {
        id: wakeupRequestId,
        ownerId: owner,
        conversationId: convId,
        commandId: newAgentId("cmd"),
        messageId: srcTurn.messageId,
        text: "生产已完成，请按原目标自动精剪成完整成片并加同步字幕交付。",
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });
      db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(wakeupRequestId);
      const wakeupCtx = {
        actorId: owner,
        conversationId: convId,
        requestId: wakeupRequestId,
        executionEpoch: 1,
        target: null,
        actionSourceMessageId: srcTurn.messageId,
        toolCallId: newAgentId("tc"),
      } as unknown as RequestContext;
      const srcMsgSeq = (db.prepare("SELECT created_seq FROM messages WHERE id=?").get(srcTurn.messageId) as { created_seq: number }).created_seq;
      const contId = newAgentId("cont");
      db.prepare(
        `INSERT INTO director_continuations(
           id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
           proposal_id, run_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
         ) VALUES(?,?,?,?,?,?,?,?,?,?,'running',1,1,?,?,?)`,
      ).run(
        contId, owner, convId, workA.id, srcTurn.requestId, srcTurn.messageId, srcMsgSeq,
        propId, triggerRunId, wakeupRequestId,
        JSON.stringify({
          mode: "full_film_after_approval",
          sourceText: sourceUserText,
          workId: workA.id,
          allowedRevisionIds,
          allowedBlobIds: [],
          allowedMusicCandidateIds: [],
        }),
        now(), now(),
      );
      return { contId, wakeupTurn: { requestId: wakeupRequestId, ctx: wakeupCtx } };
    };

    const allowedWithSub = [talkingA.revisionId, talkingB.revisionId, broll.revisionId, dub.revisionId, subReceipt.artifact.revisionId];
    const contSegs: MixedConcatSegments = [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4200, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 600, durationMs: 6000, originalGain: 0 },
      { kind: "video", inputSlot: 2, startMs: 0, durationMs: 600, originalGain: 0 },
    ];

    // 7a) 源用户原话为合法完整成片委托但携带负向/显式切点（保留原切点/直接按顺序原样拼接/不要字幕）->
    // 即使唤醒文案含“自动精剪加同步字幕”，也必须完全原样保留且不绑字幕；plan_mixed_cut 仍受 6 工具白名单拦截
    const negCont = seedContinuationTurn(
      "全权委托你生成配音，完成后直接按顺序原样拼接成完整成片并交付，保留原切点，不要字幕。",
      allowedWithSub,
    );
    await assert.rejects(
      () => tools.planMixedCut(negCont.wakeupTurn.ctx, {
        workId: workA.id,
        inputs: [refA, refDub],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4200, originalGain: 0 }],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      }),
      (err: { code?: string }) => err.code === "AUTHORIZATION_REQUIRED",
      "activeContinuation 必须保持原 6 工具白名单，禁止调用 plan_mixed_cut",
    );
    const negRes = await tools.renderProject(negCont.wakeupTurn.ctx, {
      workId: workA.id,
      title: "续剪保留原切点无字幕",
      scope: "续剪原样拼接",
      purpose: "draft",
      inputSources: [refA, refB, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "cont-neg-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["cn1", "cn2", "cn3"],
          segments: contSegs,
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
        },
        target: {
          group: { mode: "create", key: "gcn", title: "续剪保守", nextIntent: null },
          item: { mode: "create", key: "icn", label: "续剪保守", role: "video", required: true },
        },
      }],
    });
    const negFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(negRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.deepEqual(negFrozen.segments, contSegs, "续剪源消息要求保留切点/直接拼接时，严禁被唤醒文案触发自动改切点或吸收尾镜");
    assert.equal(negFrozen.narration?.timelineStartMs, 0);
    assert.equal(negFrozen.subtitles, undefined, "续剪源消息要求不要字幕时，严禁自动绑定字幕");
    markRunFinished(negRes.run.id);
    db.prepare("UPDATE director_continuations SET state='completed' WHERE id=?").run(negCont.contId);

    // 7b) 源用户原话明确全权委托自动混剪完整成片并加同步字幕（且字幕修订在冻结白名单内）-> 自动走服务端内部优化
    const posCont = seedContinuationTurn(
      "全权委托你生成配音，完成后自动剪成完整成片并加同步字幕。",
      allowedWithSub,
    );
    const posRes = await tools.renderProject(posCont.wakeupTurn.ctx, {
      workId: workA.id,
      title: "续剪自动精剪成片",
      scope: "续剪自动对齐与字幕绑定",
      purpose: "draft",
      inputSources: [refA, refB, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "cont-pos-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["cp1", "cp2", "cp3"],
          segments: contSegs,
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
        },
        target: {
          group: { mode: "create", key: "gcp", title: "续剪成片", nextIntent: null },
          item: { mode: "create", key: "icp", label: "续剪成片", role: "video", required: true },
        },
      }],
    });
    const posFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(posRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    const posSeg0 = posFrozen.segments[0]!;
    assert.equal(posSeg0.kind, "video");
    assert.ok(posSeg0.startMs >= 300 || (posSeg0.timeAnchors && posSeg0.timeAnchors.length >= 2), "明确委托自动精剪的续剪须自动对齐口播首镜");
    assert.ok(posFrozen.segments.at(-1)!.durationMs >= 1000, "明确委托自动精剪的续剪须吸收无声 <1s 补齐短尾");
    assert.deepEqual(posFrozen.subtitles?.track, subReceipt.artifact, "在冻结白名单内且源消息要求同步字幕时应自动绑定");
    markRunFinished(posRes.run.id);
    db.prepare("UPDATE director_continuations SET state='completed' WHERE id=?").run(posCont.contId);

    // 7c) 字幕修订不在冻结白名单内时，即使源消息要求加同步字幕，自动续剪也绝不越权自动绑定未冻结字幕修订
    const noSubFreezeCont = seedContinuationTurn(
      "全权委托你生成配音，完成后自动剪成完整成片并加同步字幕。",
      [talkingA.revisionId, talkingB.revisionId, broll.revisionId, dub.revisionId],
    );
    const noSubFreezeRes = await tools.renderProject(noSubFreezeCont.wakeupTurn.ctx, {
      workId: workA.id,
      title: "续剪冻结边界守卫",
      scope: "未冻结字幕不可自动绑定",
      purpose: "draft",
      inputSources: [refA, refB, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "cont-freeze-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["cf1", "cf2", "cf3"],
          segments: contSegs,
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
        },
        target: {
          group: { mode: "create", key: "gcf", title: "冻结守卫", nextIntent: null },
          item: { mode: "create", key: "icf", label: "冻结守卫", role: "video", required: true },
        },
      }],
    });
    const noSubFreezeFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(noSubFreezeRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.equal(noSubFreezeFrozen.subtitles, undefined, "未进入冻结允许清单的字幕修订在自动续剪中绝不可越权自动绑定");
    markRunFinished(noSubFreezeRes.run.id);
    db.prepare("UPDATE director_continuations SET state='completed' WHERE id=?").run(noSubFreezeCont.contId);
  });

  await t.test("8) ② 链式双 mixed_concat（operation_output + 主题乐/字卡）：同工程前置视频输出放行且不可调，不支持组合引导单操作，单调 plan_mixed_cut 仍拒未生成", async () => {
    const themeWavPath = path.join(dir, "theme.wav");
    const themeMp3Path = path.join(dir, "theme.mp3");
    await runExec("ffmpeg", [
      "-nostdin", "-y", "-v", "error",
      "-f", "lavfi", "-i", "aevalsrc='0.22*sin(2*PI*220*t)+0.14*sin(2*PI*330*t)':s=16000:d=14.0",
      "-ac", "1", "-ar", "16000", themeWavPath,
    ]);
    await synthesizeMp3FromWav(themeWavPath, themeMp3Path);
    const themeMusic = await registerLocalMedia(runtime, owner, convId, workA.id, themeMp3Path, {
      title: "主题配乐", kind: "audio", mimeType: "audio/mpeg", durationMs: 14000,
    });
    const refTheme = { kind: "artifact_revision" as const, artifactId: themeMusic.artifactId, revisionId: themeMusic.revisionId, digest: themeMusic.digest };
    const refWorkB = { kind: "artifact_revision" as const, artifactId: workBVideo.artifactId, revisionId: workBVideo.revisionId, digest: workBVideo.digest };
    const chainedTurn = createRunningTurn(runtime, owner, convId, "请自动精剪成完整成片，叠主题乐和字卡。");

    // 8a) 合法双 mixed_concat：op1 剪辑+配音+已认可字幕，op2 以 operation_output + 主题乐 + 字卡输出最终成片
    const chainedRes = await tools.renderProject(chainedTurn.ctx, {
      workId: workA.id,
      title: "双操作链式混剪",
      scope: "op1 精剪，op2 叠加主题乐与字卡",
      purpose: "draft",
      inputSources: [refA, refB, refDub, refTheme],
      reviewInputs: [],
      operations: [
        {
          operationId: "cut-base",
          outputSlot: "cut_video",
          inputs: [refA, refB, refDub],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
            segmentIds: ["c1", "c2"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 },
              { kind: "video", inputSlot: 1, startMs: 600, durationMs: 6000, originalGain: 0 },
            ],
            narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
            subtitles: { track: subReceipt.artifact, mode: "burn_in" },
          },
          target: {
            group: { mode: "create", key: "g-chain", title: "链式成片", nextIntent: null },
            item: { mode: "create", key: "i-cut", label: "基础混剪", role: "video", required: false },
          },
        },
        {
          operationId: "final-finish",
          outputSlot: "final_video",
          inputs: [
            { kind: "operation_output", producerOperationId: "cut-base", outputSlot: "cut_video" },
            refTheme,
          ],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
            segmentIds: ["wrapped"],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 11000, originalGain: 1 }],
            music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 11000, timelineStartMs: 0, playDurationMs: 11000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
            dataCards: [{ id: "card-1", startMs: 500, endMs: 2500, label: "节拍", value: "18.5", unit: "s" }],
          },
          target: {
            group: { mode: "create", key: "g-chain", title: "链式成片", nextIntent: null },
            item: { mode: "create", key: "i-final", label: "主题乐字卡版", role: "video", required: true },
          },
        },
      ],
    });
    const chainSnap = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(chainedRes.run.id) as never);
    const op2Frozen = chainSnap.spec.operations[1]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.deepEqual(op2Frozen.segments, [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 11000, originalGain: 1 }], "未来槽片段必须保持不可调整");
    assert.equal(op2Frozen.dataCards?.length, 1);

    // 真实驱动两步本地渲染，验证链式双 mixed_concat 能真实产出 MP4（不破坏原本能产出的操作）
    await runtime.worker!.pollOnce();
    await runtime.worker!.pollOnce();
    const chainRunAfter = db.prepare("SELECT state, issue_json FROM production_runs WHERE id=?").get(chainedRes.run.id) as { state: string; issue_json: string | null };
    assert.equal(chainRunAfter.state, "succeeded", `合法双 mixed_concat 链应端到端成功产出: ${chainRunAfter.issue_json}`);
    const chainOp2Row = db.prepare("SELECT output_blob_id FROM production_operations WHERE run_id=? AND id='final-finish'").get(chainedRes.run.id) as { output_blob_id: string };
    assert.ok(chainOp2Row.output_blob_id);

    // 8b) op2 夹带跨作品真实素材仍必须按权限拒绝
    await assert.rejects(
      () => tools.renderProject(chainedTurn.ctx, {
        workId: workA.id,
        title: "链式跨作品越权",
        scope: "op2 混入跨作品素材",
        purpose: "draft",
        inputSources: [refA, refWorkB],
        reviewInputs: [],
        operations: [
          {
            operationId: "cut-ok",
            outputSlot: "cut_ok",
            inputs: [refA],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["s1"],
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
            },
            target: {
              group: { mode: "create", key: "g-cx", title: "越权", nextIntent: null },
              item: { mode: "create", key: "i-cx1", label: "上一步", role: "video", required: false },
            },
          },
          {
            operationId: "final-cx",
            outputSlot: "final_cx",
            inputs: [{ kind: "operation_output", producerOperationId: "cut-ok", outputSlot: "cut_ok" }, refWorkB],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["f1", "f2"],
              segments: [
                { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 },
                { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 0 },
              ],
            },
            target: {
              group: { mode: "create", key: "g-cx", title: "越权", nextIntent: null },
              item: { mode: "create", key: "i-cx2", label: "下一步", role: "video", required: true },
            },
          },
        ],
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    );

    // 8c) 不能支持的组合提交前精确引导 Pi 合成单操作 mixed_concat：
    //   (i) 下游 operation_output 绑上游音源字幕；(ii) 上下两步重复叠加音乐；(iii) 把渲染输出放进音乐槽
    await assert.rejects(
      () => tools.renderProject(chainedTurn.ctx, {
        workId: workA.id,
        title: "下游误绑上游字幕",
        scope: "op2 绑 op1 配音字幕",
        purpose: "draft",
        inputSources: [refA, refB, refDub],
        reviewInputs: [],
        operations: [
          {
            operationId: "cut-sub",
            outputSlot: "cut_sub",
            inputs: [refA, refB, refDub],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["s1", "s2"],
              segments: [
                { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4800, originalGain: 0 },
                { kind: "video", inputSlot: 1, startMs: 600, durationMs: 6000, originalGain: 0 },
              ],
              narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
            },
            target: {
              group: { mode: "create", key: "g-sub2", title: "字幕拆步", nextIntent: null },
              item: { mode: "create", key: "i-sub1", label: "第一步", role: "video", required: false },
            },
          },
          {
            operationId: "final-sub",
            outputSlot: "final_sub",
            inputs: [{ kind: "operation_output", producerOperationId: "cut-sub", outputSlot: "cut_sub" }],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["f1"],
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10800, originalGain: 1 }],
              subtitles: { track: subReceipt.artifact, mode: "burn_in" },
            },
            target: {
              group: { mode: "create", key: "g-sub2", title: "字幕拆步", nextIntent: null },
              item: { mode: "create", key: "i-sub2", label: "第二步", role: "video", required: true },
            },
          },
        ],
      }),
      (err: { code?: string; message?: string }) =>
        err.code === "INVALID_INPUT" && /单个|单操作|合并为/.test(err.message ?? "") && /字幕/.test(err.message ?? ""),
      "下游 operation_output 绑上游音源字幕须提交前精确引导合成单操作",
    );

    await assert.rejects(
      () => tools.renderProject(chainedTurn.ctx, {
        workId: workA.id,
        title: "双步叠加音乐",
        scope: "op1 和 op2 均加音乐",
        purpose: "draft",
        inputSources: [refA, refTheme],
        reviewInputs: [],
        operations: [
          {
            operationId: "cut-bgm",
            outputSlot: "cut_bgm",
            inputs: [refA, refTheme],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["s1"],
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
              music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 4000, timelineStartMs: 0, playDurationMs: 4000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
            },
            target: {
              group: { mode: "create", key: "g-bgm2", title: "叠乐", nextIntent: null },
              item: { mode: "create", key: "i-bgm1", label: "第一步", role: "video", required: false },
            },
          },
          {
            operationId: "final-bgm",
            outputSlot: "final_bgm",
            inputs: [{ kind: "operation_output", producerOperationId: "cut-bgm", outputSlot: "cut_bgm" }, refTheme],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["f1"],
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
              music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 4000, timelineStartMs: 0, playDurationMs: 4000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
            },
            target: {
              group: { mode: "create", key: "g-bgm2", title: "叠乐", nextIntent: null },
              item: { mode: "create", key: "i-bgm2", label: "第二步", role: "video", required: true },
            },
          },
        ],
      }),
      (err: { code?: string; message?: string }) =>
        err.code === "INVALID_INPUT" && /单个|单操作|合并为/.test(err.message ?? "") && /音乐/.test(err.message ?? ""),
      "双步重复叠加音乐须提交前精确引导合成单操作",
    );

    await assert.rejects(
      () => tools.renderProject(chainedTurn.ctx, {
        workId: workA.id,
        title: "渲染输出误入音乐槽",
        scope: "op2 把 op1 输出放音乐槽",
        purpose: "draft",
        inputSources: [refA],
        reviewInputs: [],
        operations: [
          {
            operationId: "cut-v",
            outputSlot: "cut_v",
            inputs: [refA],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["s1"],
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
            },
            target: {
              group: { mode: "create", key: "g-mslot", title: "错槽", nextIntent: null },
              item: { mode: "create", key: "i-mslot1", label: "第一步", role: "video", required: false },
            },
          },
          {
            operationId: "final-mslot",
            outputSlot: "final_mslot",
            inputs: [refA, { kind: "operation_output", producerOperationId: "cut-v", outputSlot: "cut_v" }],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
              segmentIds: ["f1"],
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
              music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 4000, timelineStartMs: 0, playDurationMs: 4000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
            },
            target: {
              group: { mode: "create", key: "g-mslot", title: "错槽", nextIntent: null },
              item: { mode: "create", key: "i-mslot2", label: "第二步", role: "video", required: true },
            },
          },
        ],
      }),
      (err: { code?: string; message?: string }) =>
        err.code === "INVALID_INPUT" && /单个|单操作|合并为|视频/.test(err.message ?? ""),
      "operation_output 用在非视频槽须拒绝并给出精确引导",
    );

    // 8d) 单调 plan_mixed_cut 绝不放开未生成 operation_output
    await assert.rejects(
      () => tools.planMixedCut(chainedTurn.ctx, {
        workId: workA.id,
        inputs: [{ kind: "operation_output", producerOperationId: "cut-base", outputSlot: "cut_video" }, refTheme],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
        music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 4000, timelineStartMs: 0, playDurationMs: 4000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
      }),
      (err: { code?: string; message?: string }) =>
        err.code === "INVALID_INPUT" && /第 1 个输入类型不受混剪规划支持/.test(err.message ?? ""),
      "单调 plan_mixed_cut 必须继续拒绝未生成 operation_output",
    );
  });

  await t.test("9) ③ 复用已验证事实：有原声不跳过全部精剪，复用作品物理锁点、静音与字幕决策（只优化获准部分）", async () => {
    // 9a) 无独立旁白的有原声成片：多段原声 + 无声短尾（省略 originalGain）+ 原声已认可字幕
    const origSubCues: SubtitleCues = [
      { id: "os1", startMs: 800, endMs: 1850, text: "原声第一句。" },
      { id: "os2", startMs: 2250, endMs: 3550, text: "原声第二句。" },
    ];
    const origSubTrack: SubtitleTrack = {
      format: "subtitles",
      source: { artifactId: talkingA.artifactId, revisionId: talkingA.revisionId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: origSubCues,
    };
    const origSubReceipt = registerSubtitle(
      db, now(), { ownerId: owner, conversationId: convId },
      requireWork(db, owner, convId, workA.id),
      { artifactId: talkingA.artifactId, revisionId: talkingA.revisionId },
      origSubTrack, null,
    );
    const workRowOrig = requireWork(db, owner, convId, workA.id);
    const origSubState = parseCreationState(workRowOrig);
    const origSubGroup = origSubState.groups.find(g => g.items.some(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === origSubReceipt.artifact.revisionId))!;
    const origSubItem = origSubGroup.items.find(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === origSubReceipt.artifact.revisionId)!;
    const origSubMsgId = newAgentId("msg");
    insertMessage(db, now(), {
      id: origSubMsgId, ownerId: owner, conversationId: convId, requestId: null,
      role: "user", kind: "chat", state: "completed", text: "认可原声字幕。", target: null,
      references: emptyReferences(), createdSeq: nextSeq(db, "messages", convId),
    });
    recordReviewConfirmation(db, now(), { ownerId: owner, conversationId: convId }, {
      workId: workA.id, groupId: origSubGroup.id,
      items: [{ itemId: origSubItem.id, source: origSubItem.draft! }], action: "approve",
    }, { kind: "user_message", messageId: origSubMsgId });

    const origTurn = createRunningTurn(runtime, owner, convId, "请自动精剪成完整成片并加上字幕。");
    const origRes = await tools.renderProject(origTurn.ctx, {
      workId: workA.id,
      title: "有原声精剪与字幕复用",
      scope: "有原声时仍执行获准精剪并复用已认可字幕",
      purpose: "draft",
      inputSources: [refA, refB, refBroll],
      reviewInputs: [],
      operations: [{
        operationId: "orig-polish-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["o1", "o2", "o3"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 },
            { kind: "video", inputSlot: 1, startMs: 600, durationMs: 5200, originalGain: 1 },
            // 省略 originalGain 的原生无音轨 600ms 短尾
            { kind: "video", inputSlot: 2, startMs: 0, durationMs: 600 },
          ],
        },
        target: {
          group: { mode: "create", key: "g-orig9", title: "有原声精剪", nextIntent: null },
          item: { mode: "create", key: "i-orig9", label: "有原声版", role: "video", required: false },
        },
      }],
    });
    const origFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(origRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.equal(origFrozen.segments.length, 2, "有原声时仍须吸收无声 <1s 补齐短尾");
    assert.equal(origFrozen.segments[0]!.kind === "video" ? origFrozen.segments[0]!.startMs : -1, 0, "有原声首段不得重定时或移动入点");
    assert.equal(origFrozen.segments[0]!.kind === "video" ? origFrozen.segments[0]!.timeAnchors : null, undefined, "有原声段不得注入 timeAnchors");
    assert.equal(origFrozen.segments[1]!.durationMs, 5800, "前段应吸收 600ms 无声短尾保持总长 10800ms");
    assert.equal(origFrozen.audioMix?.cutCrossfadeMs, 18, "多段有声拼接应补 18ms 防爆音交叉淡化");
    assert.deepEqual(origFrozen.subtitles?.track, origSubReceipt.artifact, "有原声成片要求字幕时应复用本作品已认可原声字幕轨");
    markRunFinished(origRes.run.id);

    // 9b) 复用作品物理锁点（director_work_memory.shotDecisions.lockCut=true）：只锁该段，未锁定段仍正常优化
    db.prepare(
      `INSERT OR REPLACE INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).run(
      workA.id, owner, convId,
      JSON.stringify({
        characters: [], dialogues: [], shots: [],
        constraints: ["不要字幕"],
        referenceSamples: [],
        shotDecisions: [{
          shotLabel: "shot-locked-1",
          receiptId: "rcpt-lock-9b",
          artifactId: talkingA.artifactId,
          revisionId: talkingA.revisionId,
          blobId: talkingA.blobId,
          digest: talkingA.digest,
          checkedTimesMs: [500],
          verdict: "selected",
          rationale: "物理锁定首镜入点",
          lockCut: true,
          visualVerified: true,
        }],
      }),
      now(),
    );
    const lockTurn = createRunningTurn(runtime, owner, convId, "请自动精剪成完整成片。");
    const lockRes = await tools.renderProject(lockTurn.ctx, {
      workId: workA.id,
      title: "物理锁点部分优化",
      scope: "锁首段优化后段并尊重作品不要字幕约束",
      purpose: "draft",
      inputSources: [refA, refB, refBroll, refDub],
      reviewInputs: [],
      operations: [{
        operationId: "lock-partial-1",
        outputSlot: "final",
        inputs: [refA, refB, refBroll, refDub],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["l1", "l2", "l3"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4200, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 600, durationMs: 6000, originalGain: 0 },
            { kind: "video", inputSlot: 2, startMs: 0, durationMs: 600, originalGain: 0 },
          ],
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 1 },
        },
        target: {
          group: { mode: "create", key: "g-lock9", title: "锁点优化", nextIntent: null },
          item: { mode: "create", key: "i-lock9", label: "锁点版", role: "video", required: false },
        },
      }],
    });
    const lockFrozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(lockRes.run.id) as never)
      .spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    const lockSeg0 = lockFrozen.segments[0]!;
    assert.equal(lockSeg0.kind === "video" ? lockSeg0.startMs : -1, 0, "作品记忆物理锁定的首镜不得改入点");
    assert.equal(lockSeg0.kind === "video" ? lockSeg0.timeAnchors : null, undefined, "作品记忆物理锁定的首镜不得重定时");
    assert.equal(lockFrozen.narration?.timelineStartMs, 0, "首镜物理锁定时不得偏移首段配音起播");
    assert.equal(lockFrozen.segments.length, 2, "未锁定的后段与无声短尾仍应获准优化并吸收短尾");
    assert.equal(lockFrozen.subtitles, undefined, "作品约束“不要字幕”且本轮未要求加字幕时不得自动绑字幕");
    markRunFinished(lockRes.run.id);
    db.prepare("DELETE FROM director_work_memory WHERE work_id=?").run(workA.id);
  });
});

test("Pi 导演指引与技能文档：覆盖 plan_mixed_cut、image_patch sourceCrop+trackRegion 与先配音字幕先不渲染直提提案", async () => {
  const skillPath = path.resolve(import.meta.dirname, "../skills/multi-source-director/SKILL.md");
  const skillMd = await readFile(skillPath, "utf8");
  assert.match(skillMd, /sourceCrop/, "SKILL.md 须引导 Pi 使用 image_patch 的 sourceCrop");
  assert.match(skillMd, /trackRegion/, "SKILL.md 须引导 Pi 使用 image_patch 的 trackRegion: true");
  assert.match(skillMd, /plan_mixed_cut/, "SKILL.md 须引导 Pi 在混剪前使用 plan_mixed_cut");
  assert.match(skillMd, /先不渲染.*prepare_production|prepare_production.*speech/s, "SKILL.md 须说明先配音字幕先不渲染直提配音提案");
  assert.match(AGENT_SYSTEM_PROMPT, /sourceCrop.*trackRegion|trackRegion.*sourceCrop/, "系统提示词须包含 sourceCrop + trackRegion 引导");
  assert.match(AGENT_SYSTEM_PROMPT, /先.*配音.*先不渲染|配音.*字幕.*先不渲染/, "系统提示词须明确先配音字幕先不渲染时先提配音勿先交稿");
});
