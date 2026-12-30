import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { promisify } from "node:util";
import React, { type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  getArtifactRow,
  getRevisionRow,
  insertRevision,
  rowToArtifactRevision,
} from "../src/server/agent/artifact-store.js";
import {
  completeUploadSession,
  initUploadSession,
  uploadSessionChunk,
} from "../src/server/agent/conversation-uploads.js";
import { codeProjectInputPath } from "../src/server/agent/creative-runner.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { parseAudioPodcastReceipt } from "../src/server/agent/local-render.js";
import { InvalidAudioOutput, probeAudioOutputFile } from "../src/server/agent/media-probe.js";
import { defaultSkillsRoot } from "../src/server/agent/offline.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { buildPodcastShownotes, subtitleText } from "../src/server/agent/subtitle-track.js";
import { newAgentId } from "../src/server/agent/util.js";
import type {
  ArtifactRevision,
  InputRef,
  MediaContent,
  RevisionRef,
} from "../src/shared/agent/generated/contracts.js";
import { projectFileMime } from "../src/shared/agent/project-files.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
(globalThis as { React?: typeof React }).React = React;

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export {};" };
    }
    return nextLoad(url, context);
  },
});

test("① .m4a (audio/mp4) 全链路放行与防伪校验：纯音频 M4A 探测/分片上传（含 audio/x-m4a 规范化）成功，含视频轨伪装 .m4a 严格拒绝", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage4-m4a-upload-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(projectFileMime("memo/voice-note.m4a"), "audio/mp4");
  assert.equal(codeProjectInputPath(3, "audio/mp4"), "inputs/3.m4a");

  // 1) 生成真实 44.1kHz 双声道 AAC .m4a 纯音频
  const pureM4aPath = path.join(dir, "interview.m4a");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=44100:duration=1.6",
    "-ac", "2",
    "-c:a", "aac",
    "-b:a", "128k",
    pureM4aPath,
  ]);

  const m4aFacts = await probeAudioOutputFile(pureM4aPath);
  assert.equal(m4aFacts.mimeType, "audio/mp4");
  assert.equal(m4aFacts.sampleRate, 44100);
  assert.equal(m4aFacts.channels, 2);
  assert.ok(m4aFacts.durationMs >= 1500 && m4aFacts.durationMs <= 1750, `预期约 1600ms，实测 ${m4aFacts.durationMs}ms`);

  // 2) 生成带 H.264 视频轨的 MP4 并伪装命名为 .m4a -> 必须被 probeAudioOutputFile 与上传完成验收拦截
  const disguisedVideoPath = path.join(dir, "fake-audio.m4a");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "color=c=black:s=320x240:r=10:d=1.0",
    "-f", "lavfi",
    "-i", "sine=frequency=500:sample_rate=44100:duration=1.0",
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-f", "mp4",
    disguisedVideoPath,
  ]);

  await assert.rejects(
    () => probeAudioOutputFile(disguisedVideoPath),
    (err: unknown) => err instanceof InvalidAudioOutput && /视频画面轨/.test(err.message),
  );

  // 3) 走真实分片上传会话（模拟浏览器上报 audio/x-m4a）完成入库
  const owner = "local-owner";
  const createdConv = runtime.service.createConversation(owner, {
    commandId: newAgentId("cmd"),
    title: "手机录音上传会话",
  }).conversation;
  const m4aBytes = await readFile(pureM4aPath);
  const m4aDigest = createHash("sha256").update(m4aBytes).digest("hex");
  const uploadCmdId = newAgentId("cmd");
  const hub = new EventHub();
  const ac = new AbortController();

  const init = await initUploadSession(
    runtime.database,
    runtime.production!.blobs,
    () => "2026-12-29T12:00:00.000Z",
    owner,
    createdConv.id,
    {
      commandId: uploadCmdId,
      expectedRevision: createdConv.revision,
      rights: "owned_or_licensed",
      fileName: "podcast-raw.m4a",
      mimeType: "audio/x-m4a",
      sizeBytes: m4aBytes.byteLength,
      digest: m4aDigest,
    },
  );
  assert.equal(init.totalChunks, 1);

  await uploadSessionChunk(
    runtime.database,
    runtime.production!.blobs,
    owner,
    createdConv.id,
    init.uploadId,
    "0",
    Readable.from(m4aBytes),
    ac.signal,
  );

  const uploadReceipt = await completeUploadSession(
    runtime.database,
    runtime.production!.blobs,
    () => "2026-12-29T12:00:01.000Z",
    hub,
    owner,
    createdConv.id,
    init.uploadId,
    {
      commandId: uploadCmdId,
      expectedRevision: createdConv.revision,
      digest: m4aDigest,
    },
    ac.signal,
  );

  assert.equal(uploadReceipt.attachment.mimeType, "audio/mp4");
  assert.equal(uploadReceipt.attachment.facts.sampleRate, 44100);
  assert.equal(uploadReceipt.attachment.facts.channels, 2);
  const uploadedArt = getArtifactRow(runtime.database, owner, uploadReceipt.attachment.source.artifactId)!;
  assert.equal(uploadedArt.kind, "audio");
});

test("② assembly='audio_podcast'：双主播（WAV+M4A）裁切 + 自然气口 + 配乐闪避 + -16 LUFS 标准化（MP3 & 40段 WAV 48槽扩容）+ 零漂移 Shownotes 与整集多人字幕派生", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage4-podcast-render-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-29T12:10:00.000Z";
  const convId = runtime.service.createConversation(owner, {
    commandId: newAgentId("cmd"),
    title: "双人对谈播客制作",
  }).conversation.id;
  const { workId } = seedConfirmedWork(db, now, { ownerId: owner, conversationId: convId });

  // 生成主持人 A（2.0s WAV，带 TTS 词级时间戳）、嘉宾 B（2.5s M4A）与背景配乐（5.0s WAV）
  const hostWavPath = path.join(dir, "host-a.wav");
  const guestM4aPath = path.join(dir, "guest-b.m4a");
  const bgmWavPath = path.join(dir, "podcast-bgm.wav");

  await Promise.all([
    runExec("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2.0",
      "-af", "volume=0.5", "-ac", "1", "-c:a", "pcm_s16le", hostWavPath,
    ]),
    runExec("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=44100:duration=2.5",
      "-af", "volume=0.5", "-ac", "2", "-c:a", "aac", "-b:a", "128k", guestM4aPath,
    ]),
    runExec("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=5.0",
      "-af", "volume=0.35", "-ac", "2", "-c:a", "pcm_s16le", bgmWavPath,
    ]),
  ]);

  const seedAudioRevision = async (
    filePath: string,
    mimeType: "audio/wav" | "audio/mp4",
    durationMs: number,
    title: string,
    withDubWords?: boolean,
  ): Promise<RevisionRef & { digest: string; blobId: string }> => {
    const blob = await blobs.persistFromFileAsync(owner, convId, filePath, mimeType, durationMs);
    const artId = newAgentId("art");
    const seq = (
      db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS n FROM artifacts WHERE conversation_id = ?").get(convId) as { n: number }
    ).n;
    db.prepare(
      "INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at) VALUES (?, ?, ?, ?, 'audio', ?, NULL, 0, ?, ?, ?)",
    ).run(artId, convId, owner, title, workId, seq, now, now);
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType,
      durationMs,
      ...(withDubWords
        ? {
            dub: {
              voice: "zh-CN-XiaoxiaoNeural",
              rate: "+0%",
              granularity: "word",
              text: "欢迎来到本期多模态创作者播客。",
              boundaries: [
                { text: "欢迎来到", offsetMs: 60, durationMs: 620 },
                { text: "本期多模态", offsetMs: 740, durationMs: 560 },
                { text: "创作者播客。", offsetMs: 1340, durationMs: 540 },
              ],
            },
          }
        : {}),
    };
    const rev = insertRevision(
      db,
      now,
      getArtifactRow(db, owner, artId)!,
      null,
      { title, kind: "audio", content },
      null,
      "production_output",
    );
    return { artifactId: artId, revisionId: rev.id, digest: rev.digest, blobId: blob.id };
  };

  const hostRev = await seedAudioRevision(hostWavPath, "audio/wav", 2000, "主持人开场", true);
  const guestRev = await seedAudioRevision(guestM4aPath, "audio/mp4", 2500, "嘉宾实录 M4A", false);
  const bgmRev = await seedAudioRevision(bgmWavPath, "audio/wav", 5000, "播客垫乐", false);

  const driveRun = async (runId: string) => {
    for (let i = 0; i < 60; i++) {
      await runtime.worker!.pollOnce();
      const current = runtime.service.getRun(owner, runId);
      if (current.state === "succeeded" || current.state === "failed" || current.state === "cancelled") {
        return current;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return runtime.service.getRun(owner, runId);
  };

  // Case A：MP3 192kbps / 44.1kHz / -16 LUFS + 气口 400ms & 300ms + M4A 裁切 (500ms..2000ms = 1500ms) + 配乐侧链闪避
  const probeMap = new Map([
    [hostRev.blobId, { ok: true as const, kind: "audio" as const, durationMs: 2000, mimeType: "audio/wav" as const }],
    [guestRev.blobId, { ok: true as const, kind: "audio" as const, durationMs: 2500, mimeType: "audio/mp4" as const }],
    [bgmRev.blobId, { ok: true as const, kind: "audio" as const, durationMs: 5000, mimeType: "audio/wav" as const }],
  ]);

  const mp3Admission = runtime.production!.admitLocalRender(
    owner,
    convId,
    { requestId: "req-pod-mp3", messageId: "msg-pod-mp3" },
    {
      workId,
      title: "EP01 创作者多端工作流深潜",
      scope: "合成 -16 LUFS 双人对谈整集 MP3",
      purpose: "draft",
      inputSources: [
        { kind: "artifact_revision", artifactId: hostRev.artifactId, revisionId: hostRev.revisionId, digest: hostRev.digest },
        { kind: "artifact_revision", artifactId: guestRev.artifactId, revisionId: guestRev.revisionId, digest: guestRev.digest },
        { kind: "artifact_revision", artifactId: bgmRev.artifactId, revisionId: bgmRev.revisionId, digest: bgmRev.digest },
      ],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_podcast_mp3",
          outputSlot: "podcast_mp3",
          inputs: [
            { kind: "artifact_revision", artifactId: hostRev.artifactId, revisionId: hostRev.revisionId, digest: hostRev.digest },
            { kind: "artifact_revision", artifactId: guestRev.artifactId, revisionId: guestRev.revisionId, digest: guestRev.digest },
            { kind: "artifact_revision", artifactId: bgmRev.artifactId, revisionId: bgmRev.revisionId, digest: bgmRev.digest },
          ],
          parameters: {
            assembly: "audio_podcast",
            segments: [
              {
                inputSlot: 0,
                pauseAfterMs: 400,
                speaker: "晓晓",
                chapterTitle: "开场：内容分发的隐形损耗",
              },
              {
                inputSlot: 1,
                startMs: 500,
                durationMs: 1500,
                pauseAfterMs: 300,
                speaker: "云希",
                chapterTitle: "方法论：自托管 Podcast RSS 一源四同步",
              },
            ],
            music: {
              inputSlot: 2,
              gain: 0.22,
              fadeInMs: 300,
              fadeOutMs: 500,
              duckUnderSpeech: true,
            },
            targetLufs: -16,
            sampleRate: 44100,
            bitrateKbps: 192,
            format: "mp3",
          },
          target: {
            group: { mode: "create", key: "pod-grp", title: "播客成片", nextIntent: null },
            item: { mode: "create", key: "pod-mp3", label: "整集播客 MP3", role: "voice", required: true },
          },
        },
      ],
    },
    probeMap,
  );

  const mp3Run = await driveRun(mp3Admission.run.id);
  assert.equal(mp3Run.state, "succeeded", `播客 MP3 合成应成功，实际 issue=${JSON.stringify(mp3Run.issue)}`);

  const opRow = db
    .prepare("SELECT output_blob_id, output_revision_id FROM production_operations WHERE run_id = ? AND id = 'op_podcast_mp3'")
    .get(mp3Admission.run.id) as { output_blob_id: string; output_revision_id: string };
  assert.ok(opRow.output_blob_id && opRow.output_revision_id);

  const mp3OutBlob = blobs.get(owner, opRow.output_blob_id);
  const mp3Probed = await probeAudioOutputFile(blobs.filePath(mp3OutBlob.digest));
  assert.equal(mp3Probed.mimeType, "audio/mpeg");
  assert.equal(mp3Probed.sampleRate, 44100);
  assert.equal(mp3Probed.channels, 2);
  // 2000ms + 400ms + 1500ms + 300ms = 4200ms（MP3 帧边界容差 ±80ms）
  assert.ok(
    Math.abs(mp3Probed.durationMs - 4200) <= 80,
    `拼接后总长预期约 4200ms，实测 ${mp3Probed.durationMs}ms`,
  );

  // 用 FFmpeg ebur128 滤镜实测输出响度（验证 -16 LUFS loudnorm 真实生效）
  const { stderr: ebuStderr } = await runExec("ffmpeg", [
    "-nostdin",
    "-hide_banner",
    "-i", blobs.filePath(mp3OutBlob.digest),
    "-af", "ebur128=peak=true",
    "-f", "null",
    "-",
  ]);
  const lufsMatch = /Integrated loudness:\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/.exec(ebuStderr);
  assert.ok(lufsMatch, `应能从 ebur128 Summary 读取集成响度：${ebuStderr.slice(-400)}`);
  const measuredLufs = Number(lufsMatch[1]);
  assert.ok(
    measuredLufs >= -19.5 && measuredLufs <= -13.0,
    `预期响度收敛在 -16 LUFS 附近，实测 ${measuredLufs} LUFS`,
  );

  // 校验零漂移章节时间轴回执 + 自动派生的 Shownotes 文稿修订 + 多人平移字幕轨绑定
  const attRow = db
    .prepare("SELECT id FROM production_attempts WHERE run_id = ? LIMIT 1")
    .get(mp3Admission.run.id) as { id: string };
  const podReceipt = parseAudioPodcastReceipt(attemptOutput(db, attRow.id)?.detail);
  assert.ok(podReceipt, "应持久化结构化 audioPodcast 回执");
  assert.equal(podReceipt.chapters.length, 2);
  assert.equal(podReceipt.chapters[0]!.offsetMs, 0);
  assert.equal(podReceipt.chapters[1]!.offsetMs, 2400, "第 2 章起始偏移必须精确等于 2000ms + 400ms = 2400ms 零漂移");
  assert.match(podReceipt.shownotes.markdown, /00:00 开场：内容分发的隐形损耗（晓晓）/);
  assert.match(podReceipt.shownotes.markdown, /00:02 方法论：自托管 Podcast RSS 一源四同步（云希）/);

  const mainAudioRevRow = db
    .prepare("SELECT artifact_id, id, content_json FROM artifact_revisions WHERE id = ?")
    .get(opRow.output_revision_id) as { artifact_id: string; id: string; content_json: string };
  const mainAudioArt = getArtifactRow(db, owner, mainAudioRevRow.artifact_id)!;
  assert.equal(mainAudioArt.kind, "audio");
  const mainAudioContent = JSON.parse(mainAudioRevRow.content_json) as MediaContent;
  assert.ok(mainAudioContent.subtitles?.track, "含 TTS 词边界的分段应自动派生并绑定整集 SubtitleTrack");

  const subRev = rowToArtifactRevision(
    getRevisionRow(db, mainAudioContent.subtitles!.track.artifactId, mainAudioContent.subtitles!.track.revisionId)!,
  );
  assert.equal(subRev.content.format, "subtitles");
  if (subRev.content.format === "subtitles") {
    assert.equal(subRev.content.cues[0]?.speaker, "晓晓");
  }

  const shownotesRow = db
    .prepare(
      `SELECT r.content_json
         FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
        WHERE r.run_id = ? AND a.kind = 'script' AND json_extract(r.content_json, '$.format') = 'markdown'`,
    )
    .get(mp3Admission.run.id) as { content_json: string } | undefined;
  assert.ok(shownotesRow, "应自动落盘配套零漂移 Shownotes 文稿产物修订");
  assert.match(shownotesRow.content_json, /00:02 方法论：自托管 Podcast RSS 一源四同步/);

  // Case B：40 槽位扩容上限验证（突破旧 24/36 限制，直通 48 槽容量）+ 48kHz WAV 无损输出
  const fortyInputs: InputRef[] = [];
  const fortyInputSources: Array<{ kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string }> = [];
  for (let i = 0; i < 40; i++) {
    const rev = await seedAudioRevision(
      i % 2 === 0 ? hostWavPath : guestM4aPath,
      i % 2 === 0 ? "audio/wav" : "audio/mp4",
      i % 2 === 0 ? 2000 : 2500,
      `对谈段 ${i + 1}`,
      false,
    );
    probeMap.set(rev.blobId, {
      ok: true,
      kind: "audio",
      durationMs: i % 2 === 0 ? 2000 : 2500,
      mimeType: i % 2 === 0 ? "audio/wav" : "audio/mp4",
    });
    fortyInputs.push({ kind: "artifact_revision", artifactId: rev.artifactId, revisionId: rev.revisionId, digest: rev.digest });
    fortyInputSources.push({ kind: "artifact_revision", artifactId: rev.artifactId, revisionId: rev.revisionId, digest: rev.digest });
  }

  const wav40Admission = runtime.production!.admitLocalRender(
    owner,
    convId,
    { requestId: "req-pod-wav40", messageId: "msg-pod-wav40" },
    {
      workId,
      title: "40段深度圆桌 WAV 母带",
      scope: "验证 48 槽位扩容与 48kHz WAV 输出",
      purpose: "draft",
      inputSources: fortyInputSources,
      reviewInputs: [],
      operations: [
        {
          operationId: "op_podcast_wav40",
          outputSlot: "podcast_wav",
          inputs: fortyInputs as [InputRef, ...InputRef[]],
          parameters: {
            assembly: "audio_podcast",
            segments: Array.from({ length: 40 }, (_, slot) => ({
              inputSlot: slot,
              startMs: 0,
              durationMs: 120,
              pauseAfterMs: 30,
              speaker: slot % 2 === 0 ? "主播A" : "主播B",
              ...(slot % 10 === 0 ? { chapterTitle: `章节 ${slot / 10 + 1}` } : {}),
            })) as [
              { inputSlot: number; startMs: number; durationMs: number; pauseAfterMs: number; speaker: string; chapterTitle?: string },
              ...Array<{ inputSlot: number; startMs: number; durationMs: number; pauseAfterMs: number; speaker: string; chapterTitle?: string }>,
            ],
            targetLufs: -16,
            sampleRate: 48000,
            format: "wav",
          },
          target: {
            group: { mode: "create", key: "pod-wav-grp", title: "WAV 母带", nextIntent: null },
            item: { mode: "create", key: "pod-wav40", label: "40段 WAV 整集", role: "voice", required: false },
          },
        },
      ],
    },
    probeMap,
  );

  const wav40Run = await driveRun(wav40Admission.run.id);
  assert.equal(wav40Run.state, "succeeded", `40 段 WAV 播客合成应成功，实际 issue=${JSON.stringify(wav40Run.issue)}`);
  const wavOpRow = db
    .prepare("SELECT output_blob_id FROM production_operations WHERE run_id = ? AND id = 'op_podcast_wav40'")
    .get(wav40Admission.run.id) as { output_blob_id: string };
  const wavProbed = await probeAudioOutputFile(blobs.filePath(blobs.get(owner, wavOpRow.output_blob_id).digest));
  assert.equal(wavProbed.mimeType, "audio/wav");
  assert.equal(wavProbed.sampleRate, 48000);
  // 40 * (120 + 30) = 6000ms
  assert.ok(Math.abs(wavProbed.durationMs - 6000) <= 30, `40 段 WAV 预期 6000ms，实测 ${wavProbed.durationMs}ms`);
});

test("③ LRC 歌词导出、零漂移 Shownotes 跨小时格式化、前端 LRC/音频「国内分发」入口及两套新音频技能发现", async (t) => {
  const skillDir = await mkdtemp(path.join(tmpdir(), "stage4-skills-"));
  t.after(async () => {
    await rm(skillDir, { recursive: true, force: true });
  });
  const packages = new SkillPackages(path.join(skillDir, "settings"), defaultSkillsRoot);
  await packages.initialize();
  const catalogView = await packages.refresh();
  const builtin = catalogView.packages.find(p => p.origin === "builtin");
  assert.ok(builtin);
  assert.equal(builtin.status, "ready");
  assert.deepEqual(builtin.diagnostics, []);
  assert.ok(builtin.skillIds.includes("podcast-workshop"));
  assert.ok(builtin.skillIds.includes("music-release-pack"));

  // 1) LRC 导出
  const lrc = subtitleText(
    [
      { id: "1", startMs: 8050, endMs: 12000, text: "穿过夜航的星轨\n点亮寂静海面" },
      { id: "2", startMs: 3905430, endMs: 3910000, text: "跨越一小时的尾奏", speaker: "合唱" },
    ],
    "lrc",
    { title: "夜航]\n星轨", artist: "Frame Musician" },
  );
  assert.equal(
    lrc,
    "[ti:夜航 星轨]\n[ar:Frame Musician]\n[00:08.05]穿过夜航的星轨 点亮寂静海面\n[65:05.43]合唱：跨越一小时的尾奏\n",
  );

  // 2) Shownotes 跨小时时间戳与 HTML 转义
  const notes = buildPodcastShownotes({
    summary: "深度探讨 <Podcast RSS 2.0> 与独立音乐发行。",
    highlights: ["自托管订阅源", "3000×3000 商业专辑封面"],
    chapters: [
      { offsetMs: 25_000, title: "为什么播客需要 -16 LUFS", speaker: "晓晓" },
      { offsetMs: 754_000, title: "小宇宙与喜马拉雅 RSS 同步机制", speaker: "云希" },
      { offsetMs: 3_725_000, title: "超长尾章：独立音乐人三件套" },
    ],
  });
  assert.match(notes.markdown, /00:00 开场导览/);
  assert.match(notes.markdown, /00:25 为什么播客需要 -16 LUFS（晓晓）/);
  assert.match(notes.markdown, /12:34 小宇宙与喜马拉雅 RSS 同步机制（云希）/);
  assert.match(notes.markdown, /01:02:05 超长尾章：独立音乐人三件套/);
  assert.match(notes.html, /&lt;Podcast RSS 2\.0&gt;/);
  assert.doesNotMatch(notes.html, /<Podcast RSS/);

  // 3) 前端 SubtitleDownloads 与 RevisionExports（音频「国内分发」+ LRC 次级导出不短路）
  const clientBase = "../src/client/agent";
  const subPanelMod = (await import(`${clientBase}/SubtitleTrackPanel.js`)) as {
    SubtitleDownloads: ComponentType<{ source: RevisionRef }>;
  };
  const exportsMod = (await import(`${clientBase}/RevisionExports.js`)) as {
    RevisionExports: ComponentType<{ title?: string; revision: ArtifactRevision; hideDirectDownload?: boolean }>;
  };

  const subDownloadsHtml = renderToStaticMarkup(
    React.createElement(subPanelMod.SubtitleDownloads, {
      source: { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
    }),
  );
  assert.match(subDownloadsHtml, /下载 SRT/);
  assert.match(subDownloadsHtml, /下载 VTT/);
  assert.match(subDownloadsHtml, /下载 LRC/);
  assert.match(subDownloadsHtml, /\/api\/agent\/v1\/artifacts\/art-sub-1\/revisions\/rev-sub-1\/subtitles\?format=lrc/);

  // 带 subtitles 的音频修订：同时具备下载原始文件、次级导出菜单（SRT/VTT/LRC）与「国内分发」按钮
  const audioWithSubtitlesRev: ArtifactRevision = {
    artifactId: "art-pod-1",
    revisionId: "rev-pod-1",
    revisionNumber: 1,
    baseRevisionId: null,
    requestId: "req-pod",
    runId: "run-pod",
    digest: "sha256:pod1",
    createdAt: "2026-12-29T12:20:00.000Z",
    content: {
      format: "media",
      blobId: "blob-pod-mp3",
      mimeType: "audio/mpeg",
      durationMs: 600_000,
      subtitles: {
        track: { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
        mode: "soft",
      },
    },
  };
  const audioSubExportsHtml = renderToStaticMarkup(
    React.createElement(exportsMod.RevisionExports, {
      title: "EP01 播客单集",
      revision: audioWithSubtitlesRev,
    }),
  );
  assert.match(audioSubExportsHtml, /下载原始文件/);
  assert.match(audioSubExportsHtml, /下载 SRT/);
  assert.match(audioSubExportsHtml, /下载 VTT/);
  assert.match(audioSubExportsHtml, /下载 LRC/);
  assert.match(audioSubExportsHtml, /国内分发/);

  // 普通 M4A / WAV 音频修订（无字幕）同样开放「国内分发」按钮，已归档时隐藏
  const plainM4aRev: ArtifactRevision = {
    ...audioWithSubtitlesRev,
    artifactId: "art-m4a-1",
    revisionId: "rev-m4a-1",
    runId: null,
    content: {
      format: "media",
      blobId: "blob-m4a-1",
      mimeType: "audio/mp4",
      durationMs: 45_000,
    },
  };
  const plainM4aHtml = renderToStaticMarkup(
    React.createElement(exportsMod.RevisionExports, {
      title: "实录语音备忘录",
      revision: plainM4aRev,
    }),
  );
  assert.match(plainM4aHtml, /下载文件/);
  assert.match(plainM4aHtml, /国内分发/);

  const archivedAudioHtml = renderToStaticMarkup(
    React.createElement(exportsMod.RevisionExports, {
      title: "归档旧音频",
      revision: { ...plainM4aRev, archivedAt: "2026-12-29T13:00:00.000Z" },
    }),
  );
  assert.doesNotMatch(archivedAudioHtml, /国内分发/);
});
