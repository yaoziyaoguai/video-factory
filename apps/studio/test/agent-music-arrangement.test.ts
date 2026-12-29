import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MixedConcatMusic, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import {
  musicFilters,
  musicSeamCrossfades,
  recutMusic,
  validateMusicTiming,
} from "../src/server/agent/music-timeline.js";
import {
  analyzeMusicPcm,
  analyzeMusicStructure,
  applyMusicArrangementPlan,
  clearMusicStructureCache,
  getMusicStructureCacheStats,
  planMusicArrangement,
  resolveFrameForMs,
} from "../src/server/agent/music-structure.js";
import {
  analyzeMixedAudioPcm,
  inspectMixedMusicOutput,
} from "../src/server/agent/music-qc.js";
import {
  hasUserExplicitMusicSelection,
  planMixedCut,
  refineMixedConcatForRender,
  userForbidsMusicArrangement,
  userForbidsMusicDucking,
} from "../src/server/agent/mixed-cut-planner.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { exportTimeline } from "../src/server/agent/edit-timeline.js";
import { probeRenderInputs, stereoWav } from "../src/server/agent/media-probe.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { writeFileSync } from "node:fs";

const run = promisify(execFile);

/** 写入单声道/立体声 16-bit PCM WAV 供真实 FFmpeg 端到端测试使用。 */
function writeStereoWavFromFloat(filePath: string, samplesMonoOrStereo: Float32Array, sampleRate: number, channels: 1 | 2): void {
  const frames = channels === 1 ? samplesMonoOrStereo.length : Math.floor(samplesMonoOrStereo.length / 2);
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const l = channels === 1 ? samplesMonoOrStereo[i]! : samplesMonoOrStereo[i * 2]!;
    const r = channels === 1 ? samplesMonoOrStereo[i]! : samplesMonoOrStereo[i * 2 + 1]!;
    const il = Math.max(-32768, Math.min(32767, Math.round(l * 32767)));
    const ir = Math.max(-32768, Math.min(32767, Math.round(r * 32767)));
    pcm.writeInt16LE(il, i * 4);
    pcm.writeInt16LE(ir, i * 4 + 2);
  }
  if (sampleRate === 48_000) {
    writeFileSync(filePath, stereoWav(pcm));
    return;
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(filePath, Buffer.concat([header, pcm]));
}

/** 合成带明显片头/中段/片尾和声与强弱拍鼓点的稳拍或变速测试乐曲。 */
function synthesizeRhythmicTrack(options: {
  durationSec: number;
  sampleRate?: number;
  bpmAtSec: (sec: number) => number;
  /** 返回片头/中段/片尾不同的主旋律频率，用于端到端验证保首尾、删中段。 */
  sectionFreqHz?: (sec: number, totalSec: number) => number;
}): Float32Array {
  const sr = options.sampleRate ?? 48_000;
  const totalSamples = Math.round(options.durationSec * sr);
  const out = new Float32Array(totalSamples);
  const beatTimesSec: number[] = [];
  let t = 0;
  while (t < options.durationSec) {
    beatTimesSec.push(t);
    const bpm = Math.max(55, Math.min(190, options.bpmAtSec(t)));
    t += 60 / bpm;
  }

  let phase1 = 0;
  let phase2 = 0;
  for (let i = 0; i < totalSamples; i++) {
    const sec = i / sr;
    const baseHz = options.sectionFreqHz
      ? options.sectionFreqHz(sec, options.durationSec)
      : sec < options.durationSec * 0.35
        ? 261.63 // C4
        : sec < options.durationSec * 0.68
          ? 329.63 // E4
          : 261.63; // C4 回归片尾
    phase1 += (2 * Math.PI * baseHz) / sr;
    phase2 += (2 * Math.PI * (baseHz * 1.5)) / sr;
    // 乐句级平滑包络（片头渐入、片尾收束）
    const envHead = Math.min(1, sec / 0.15);
    const envTail = Math.min(1, Math.max(0, (options.durationSec - sec) / 0.45));
    out[i] = (0.16 * Math.sin(phase1) + 0.08 * Math.sin(phase2)) * envHead * envTail;
  }

  // 叠加真实瞬态鼓点（每 4 拍强拍更重的低频冲击 + 高频点击）
  for (let b = 0; b < beatTimesSec.length; b++) {
    const isDownbeat = b % 4 === 0;
    const startIdx = Math.round(beatTimesSec[b]! * sr);
    const hitLen = Math.round(0.095 * sr);
    for (let k = 0; k < hitLen && startIdx + k < totalSamples; k++) {
      const u = k / sr;
      const decay = Math.exp(-u * (isDownbeat ? 28 : 42));
      const kickFreq = isDownbeat ? 130 - 65 * Math.min(1, u / 0.06) : 185;
      const click = Math.sin(2 * Math.PI * 1650 * u) * Math.exp(-u * 95) * (isDownbeat ? 0.18 : 0.11);
      const kick = Math.sin(2 * Math.PI * kickFreq * u) * decay * (isDownbeat ? 0.44 : 0.24);
      out[startIdx + k] = Math.max(-0.92, Math.min(0.92, out[startIdx + k]! + kick + click));
    }
  }
  return out;
}

/** 合成无稳拍氛围铺底曲（平滑慢变和声 + 明显能量谷，无周期打击乐脉冲）。 */
function synthesizeAmbientBeatlessTrack(durationSec: number, sampleRate = 48_000): Float32Array {
  const totalSamples = Math.round(durationSec * sampleRate);
  const out = new Float32Array(totalSamples);
  let p1 = 0;
  let p2 = 0;
  for (let i = 0; i < totalSamples; i++) {
    const sec = i / sampleRate;
    // 非周期慢变包络，在 7.5s 与 16.5s 形成自然能量谷
    const dip1 = 1 - 0.65 * Math.exp(-0.5 * ((sec - 7.5) / 0.9) ** 2);
    const dip2 = 1 - 0.65 * Math.exp(-0.5 * ((sec - 16.5) / 0.9) ** 2);
    const slowSwell = 0.72 + 0.25 * Math.sin(2 * Math.PI * 0.07 * sec);
    const env = slowSwell * dip1 * dip2 * Math.min(1, sec / 0.6) * Math.min(1, Math.max(0, (durationSec - sec) / 0.8));
    const f1 = 220 + 2.5 * Math.sin(2 * Math.PI * 0.11 * sec);
    const f2 = 330 + 3.0 * Math.cos(2 * Math.PI * 0.08 * sec);
    p1 += (2 * Math.PI * f1) / sampleRate;
    p2 += (2 * Math.PI * f2) / sampleRate;
    out[i] = (0.20 * Math.sin(p1) + 0.13 * Math.sin(p2)) * env;
  }
  return out;
}

async function measureBandRms(file: string, startSec: number, durSec: number, bandFilter?: string): Promise<number> {
  const af = bandFilter ? ["-af", bandFilter] : [];
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", String(startSec), "-t", String(durSec), "-i", file, "-vn", "-map", "0:a:0", ...af, "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"],
    { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
  );
  const samples = new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
  if (!samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += samples[i]! * samples[i]!;
  return Math.sqrt(sumSq / samples.length);
}

test("music-timeline：允许相邻等功率交叉淡化重叠、拦截三段重叠与非法顺序、支持 >120s 曲目与二次裁切", async () => {
  // 1) 180s 长曲缩编为 60s（保片头 + 片尾 + 1.2s 重叠交叉淡化）
  const arrangedLong: MixedConcatMusic = {
    inputSlot: 1,
    sourceStartMs: 0,
    sourceDurationMs: 180_000,
    timelineStartMs: 0,
    playDurationMs: 180_000,
    repeat: false,
    gain: 0.25,
    fadeInMs: 400,
    fadeOutMs: 1200,
    duckUnderNarration: false,
    windows: [
      { offsetMs: 0, durationMs: 31_200, timelineStartMs: 0 },
      { offsetMs: 150_000, durationMs: 30_000, timelineStartMs: 30_000 },
    ],
  };
  assert.doesNotThrow(() => validateMusicTiming(arrangedLong, 60_000));
  const seams = musicSeamCrossfades(arrangedLong);
  assert.equal(seams.length, 1);
  assert.equal(seams[0]!.kind, "crossfade");
  assert.equal(seams[0]!.overlapMs, 1200);
  assert.equal(seams[0]!.timelineStartMs, 30_000);
  assert.equal(seams[0]!.timelineEndMs, 31_200);

  // 2) 禁止三段同时重叠与完全包含
  assert.throws(() => validateMusicTiming({
    ...arrangedLong,
    windows: [
      { offsetMs: 0, durationMs: 10_000, timelineStartMs: 0 },
      { offsetMs: 20_000, durationMs: 10_000, timelineStartMs: 8000 },
      { offsetMs: 40_000, durationMs: 10_000, timelineStartMs: 9000 },
    ],
  }, 60_000), /三段同时重叠/);
  assert.throws(() => validateMusicTiming({
    ...arrangedLong,
    windows: [
      { offsetMs: 0, durationMs: 10_000, timelineStartMs: 0 },
      { offsetMs: 20_000, durationMs: 3000, timelineStartMs: 2000 },
    ],
  }, 60_000));

  // 3) recutMusic：保留区包含完整交叉淡化时保留重叠；裁切边界切穿淡化区时剔除残片且仍合法
  const keptWithSeam = recutMusic(arrangedLong, [{ startMs: 10_000, endMs: 50_000 }], 0);
  assert.ok(keptWithSeam?.windows && keptWithSeam.windows.length === 2);
  assert.doesNotThrow(() => validateMusicTiming(keptWithSeam!, 40_000));
  assert.equal(musicSeamCrossfades(keptWithSeam!)[0]!.overlapMs, 1200);

  const slicedAtSeam = recutMusic(arrangedLong, [{ startMs: 0, endMs: 30_500 }], 0);
  assert.ok(slicedAtSeam);
  assert.doesNotThrow(() => validateMusicTiming(slicedAtSeam!, 30_500));

  // 4) 真实 FFmpeg 校验 musicFilters 等功率交叉淡化无能量跌落/爆音
  const dir = mkdtempSync(path.join(tmpdir(), "frame-music-xfade-"));
  try {
    const srcWav = path.join(dir, "two-tones.wav");
    // 前 3s 为 440Hz，后 3s 为 660Hz（互不相关，等功率叠加 RMS 应严格恒定）
    await run("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "aevalsrc=if(lt(t\\,3)\\,0.35*sin(2*PI*440*t)\\,0.35*sin(2*PI*660*t)):s=48000:d=6",
      "-ac", "2", srcWav,
    ]);
    const plan: MixedConcatMusic = {
      inputSlot: 0,
      sourceStartMs: 0,
      sourceDurationMs: 6000,
      timelineStartMs: 0,
      playDurationMs: 6000,
      repeat: false,
      gain: 0.8,
      fadeInMs: 0,
      fadeOutMs: 0,
      duckUnderNarration: false,
      windows: [
        { offsetMs: 0, durationMs: 2500, timelineStartMs: 0 },
        { offsetMs: 3500, durationMs: 2500, timelineStartMs: 1500 },
      ],
    };
    const outWav = path.join(dir, "xfaded.wav");
    const filters = musicFilters(plan, 0, 4.0);
    await run("ffmpeg", ["-y", "-v", "error", "-i", srcWav, "-filter_complex", filters.join(";"), "-map", "[music]", "-ar", "48000", "-ac", "2", outWav]);
    const preRms = await measureBandRms(outWav, 0.3, 0.8);
    const midRms = await measureBandRms(outWav, 1.6, 0.8);
    const postRms = await measureBandRms(outWav, 2.8, 0.8);
    assert.ok(Math.abs(midRms - preRms) / preRms < 0.04, `等功率交叉段能量应平稳：pre=${preRms.toFixed(4)} mid=${midRms.toFixed(4)} post=${postRms.toFixed(4)}`);
    const qc = await inspectMixedMusicOutput(outWav, { music: plan, musicGain: plan.gain });
    assert.equal(qc.ok, true, `等功率交叉淡化不应触发接缝或爆音警告：${qc.warnings.join("; ")}`);
    assert.equal(qc.seams.length, 1);
    assert.equal(qc.seams[0]!.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("music-structure：支持稳拍（非 96 BPM）、变速、无稳拍回退、多长度且不延长/不改用户选区与循环", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-music-struct-"));
  try {
    // 1) 稳拍 128 BPM（24s），分别缩编至 10s、14s、19s；以及目标 30s（不得延长旋律）
    const steady128Path = path.join(dir, "steady128.wav");
    writeStereoWavFromFloat(steady128Path, synthesizeRhythmicTrack({ durationSec: 24, bpmAtSec: () => 128 }), 48_000, 1);
    const a128 = await analyzeMusicStructure(steady128Path);
    assert.equal(a128.rhythmMode, "steady");
    assert.ok(a128.estimatedBpm !== null && Math.abs(a128.estimatedBpm - 128) <= 5, `实测 BPM=${a128.estimatedBpm} 应接近 128`);
    assert.ok(a128.downbeatsMs.length >= 4);

    for (const targetMs of [10_000, 14_000, 19_000]) {
      const plan = planMusicArrangement(a128, { targetDurationMs: targetMs, timelineStartMs: 0 });
      assert.equal(plan.changed, true);
      assert.equal(plan.strategy, "beat_phrase_trim");
      assert.ok(plan.windows && plan.windows.length >= 2);
      assert.equal(plan.windows[0]!.offsetMs, 0, "必须保留片头起点");
      const last = plan.windows.at(-1)!;
      assert.equal(last.offsetMs + last.durationMs, plan.sourceDurationMs, "必须保留片尾终点");
      assert.equal(last.timelineStartMs + last.durationMs, targetMs, `目标时长 ${targetMs}ms 必须精确对齐`);
      const seamOverlap = plan.windows[0]!.timelineStartMs + plan.windows[0]!.durationMs - plan.windows[1]!.timelineStartMs;
      assert.ok(seamOverlap >= 200, `必须生成等功率交叉淡化重叠（实际 ${seamOverlap}ms）`);
    }

    // 目标长于原曲时不延长旋律
    const noExtend = planMusicArrangement(a128, { targetDurationMs: 30_000, timelineStartMs: 0 });
    assert.equal(noExtend.changed, false);
    assert.equal(noExtend.strategy, "unchanged");

    // 精确选区（sourceStartMs > 0）与循环（repeat=true）绝不改写
    const keepSelection = planMusicArrangement(a128, { targetDurationMs: 14_000, timelineStartMs: 0, sourceStartMs: 2000 });
    assert.equal(keepSelection.changed, false);
    const keepRepeat = planMusicArrangement(a128, { targetDurationMs: 14_000, timelineStartMs: 0, repeat: true });
    assert.equal(keepRepeat.changed, false);

    // 2) 稳拍 84 BPM（28s）验证不写死 96 BPM
    const steady84Path = path.join(dir, "steady84.wav");
    writeStereoWavFromFloat(steady84Path, synthesizeRhythmicTrack({ durationSec: 28, bpmAtSec: () => 84 }), 48_000, 1);
    const a84 = await analyzeMusicStructure(steady84Path);
    assert.equal(a84.rhythmMode, "steady");
    assert.ok(a84.estimatedBpm !== null && Math.abs(a84.estimatedBpm - 84) <= 5, `实测 BPM=${a84.estimatedBpm} 应接近 84`);
    const plan84 = planMusicArrangement(a84, { targetDurationMs: 16_000, timelineStartMs: 0 });
    assert.equal(plan84.changed, true);
    assert.equal(plan84.windows![0]!.offsetMs, 0);
    assert.equal(plan84.windows!.at(-1)!.timelineStartMs + plan84.windows!.at(-1)!.durationMs, 16_000);

    // 3) 变速曲目（前半 88 BPM → 后半 132 BPM）
    const tempoVarPath = path.join(dir, "tempo-varying.wav");
    writeStereoWavFromFloat(
      tempoVarPath,
      synthesizeRhythmicTrack({ durationSec: 28, bpmAtSec: sec => (sec < 14 ? 88 : 132) }),
      48_000,
      1,
    );
    const aVar = await analyzeMusicStructure(tempoVarPath);
    assert.equal(aVar.rhythmMode, "tempo_varying", `变速曲应识别为 tempo_varying，实际 ${aVar.rhythmMode} (${JSON.stringify(aVar.bpmRange)})`);
    const planVar = planMusicArrangement(aVar, { targetDurationMs: 15_000, timelineStartMs: 0 });
    assert.equal(planVar.changed, true);
    assert.equal(planVar.strategy, "tempo_varying_phrase_trim");
    assert.equal(planVar.windows![0]!.offsetMs, 0);
    assert.equal(planVar.windows!.at(-1)!.timelineStartMs + planVar.windows!.at(-1)!.durationMs, 15_000);

    // 4) 无稳拍氛围曲（能量谷回退）
    const ambientPath = path.join(dir, "ambient.wav");
    writeStereoWavFromFloat(ambientPath, synthesizeAmbientBeatlessTrack(24), 48_000, 1);
    const aAmb = await analyzeMusicStructure(ambientPath);
    assert.equal(aAmb.rhythmMode, "non_steady", `无稳拍曲应回退为 non_steady，实际 ${aAmb.rhythmMode} (conf=${aAmb.beatConfidence})`);
    const planAmb = planMusicArrangement(aAmb, { targetDurationMs: 13_000, timelineStartMs: 0 });
    assert.equal(planAmb.changed, true);
    assert.equal(planAmb.strategy, "energy_valley_fallback");
    assert.equal(planAmb.windows![0]!.offsetMs, 0);
    assert.equal(planAmb.windows!.at(-1)!.timelineStartMs + planAmb.windows!.at(-1)!.durationMs, 13_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("music-qc：如实检测削波、接缝爆音脉冲、接缝能量跌落与音量过轻并给警告", () => {
  const sr = 48_000;
  const durSec = 4;
  const frames = sr * durSec;

  // 1) 硬削波测试
  const clipped = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = Math.max(-1, Math.min(1, 1.8 * Math.sin((2 * Math.PI * 440 * i) / sr)));
    clipped[i * 2] = v;
    clipped[i * 2 + 1] = v;
  }
  const clipReport = analyzeMixedAudioPcm(clipped, sr, { musicGain: 0.9 });
  assert.equal(clipReport.ok, false);
  assert.ok(clipReport.clippedBurstCount > 0);
  assert.ok(clipReport.warnings.some(w => w.includes("削波")));

  // 2) 接缝能量跌落 + 接缝爆音测试
  const seamBad = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const sec = i / sr;
    // 在 [1.8s, 2.2s] 接缝内故意制造 -14dB 深跌落 + 在 1.80s 注入单帧尖脉冲爆音
    const gain = sec >= 1.8 && sec <= 2.2 ? 0.04 : 0.28;
    let v = gain * Math.sin((2 * Math.PI * 330 * i) / sr);
    if (i === Math.round(1.8 * sr)) v = 0.85;
    seamBad[i * 2] = v;
    seamBad[i * 2 + 1] = v;
  }
  const seamReport = analyzeMixedAudioPcm(seamBad, sr, {
    musicGain: 0.3,
    seams: [{
      index: 0,
      kind: "crossfade",
      timelineStartMs: 1800,
      timelineEndMs: 2200,
      overlapMs: 400,
      prevOffsetEndMs: 2200,
      nextOffsetStartMs: 5000,
    }],
  });
  assert.equal(seamReport.ok, false);
  assert.equal(seamReport.seams[0]!.ok, false);
  assert.ok(seamReport.seams[0]!.dipDb > 6);
  assert.equal(seamReport.seams[0]!.clickDetected, true);
  assert.ok(seamReport.warnings.some(w => w.includes("接缝")));

  // 3) 音量过轻测试
  const quiet = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = 0.002 * Math.sin((2 * Math.PI * 440 * i) / sr);
    quiet[i * 2] = v;
    quiet[i * 2 + 1] = v;
  }
  const quietReport = analyzeMixedAudioPcm(quiet, sr, { musicGain: 0.3 });
  assert.equal(quietReport.ok, false);
  assert.ok(quietReport.warnings.some(w => w.includes("偏低") || w.includes("过轻")));
});

test("端到端自动混剪提交 + 真实渲染 + 授予/拒绝门禁 + 原声/片尾保留 + 工程导出一致", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-music-e2e-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const blobs = production.blobs;
  const ownerId = "local-owner";
  const now = "2026-12-20T14:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "conv-music-e2e", title: "配乐编剪端到端验收" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conversationId) as { requestId: string; messageId: string };

  {
    const seedMedia = async (id: string, filePath: string, mimeType: "video/mp4" | "audio/wav", durationMs: number) => {
      const blob = await blobs.persistFromFileAsync(ownerId, conversationId, filePath, mimeType, durationMs);
      const kind = mimeType.startsWith("video/") ? "video" : "audio";
      db.prepare(
        "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
      ).run(id, conversationId, ownerId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
      const rev = insertRevision(
        db,
        now,
        getArtifactRow(db, ownerId, id)!,
        null,
        { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs } },
        null,
        "user_upload",
      );
      return {
        ref: { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest },
        blobId: blob.id,
      };
    };

    // 1) 构造 12s 原片：前 5s 含清晰对白频段（320Hz 调制脉冲模拟说话语流），后 7s 静音（用于验证按真实对白避让 + 原声保留）
    const talkVideoPath = path.join(dir, "talk12s.mp4");
    await run("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=#1e2b38:s=640x360:r=24:d=12",
      "-f", "lavfi", "-i", "aevalsrc=if(lt(t\\,5)\\,0.42*sin(2*PI*320*t)*(0.55+0.45*sin(2*PI*4*t))\\,0):s=48000:d=12",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2",
      talkVideoPath,
    ]);

    // 2) 构造 24s 完整主题曲（116 BPM）：
    //    片头 0–6s 带 1100Hz 特征音，中段 6–18s 带 1750Hz 特征音，片尾 18–24s 带 2500Hz 特征音！
    //    若只是截歌（前 12s），成片 10–11.5s 只会有 1750Hz 而无 2500Hz；
    //    若真实保首尾缩编，成片 0.5–2.5s 必有 1100Hz（片头），9.5–11.5s 必有 2500Hz（片尾）！
    const themePath = path.join(dir, "theme24s.wav");
    writeStereoWavFromFloat(
      themePath,
      synthesizeRhythmicTrack({
        durationSec: 24,
        bpmAtSec: () => 116,
        sectionFreqHz: (sec) => (sec < 6 ? 1100 : sec < 18 ? 1750 : 2500),
      }),
      48_000,
      1,
    );

    const talk = await seedMedia("talk-12s", talkVideoPath, "video/mp4", 12_000);
    const theme = await seedMedia("theme-24s", themePath, "audio/wav", 24_000);

    // 构造普通 Pi/自动混剪提交（不手填 windows、不手填拍点、未显式填 audioMix，默认只传截头 12s）
    const baseIntent: ToolRenderProject = {
      workId,
      title: "配乐验收短片 · 12 秒",
      scope: "自动混剪配主题曲并保留原声",
      purpose: "draft",
      inputSources: [talk.ref, theme.ref],
      reviewInputs: [],
      operations: [
        {
          operationId: "render-main",
          outputSlot: "video",
          inputs: [talk.ref, theme.ref],
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            segmentIds: ["seg-1"],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 12_000, originalGain: 1 }],
            music: {
              inputSlot: 1,
              sourceStartMs: 0,
              sourceDurationMs: 12_000,
              timelineStartMs: 0,
              playDurationMs: 12_000,
              repeat: false,
              gain: 0.32,
              fadeInMs: 250,
              fadeOutMs: 600,
              duckUnderNarration: false,
            },
          },
          target: {
            group: { mode: "create", key: "draft", title: "成片草稿", nextIntent: null },
            item: { mode: "create", key: "video", label: "配乐验收短片", role: "clip", required: true },
          },
        },
      ],
    };
    const probes = await probeRenderInputs(db, blobs, scope, baseIntent);

    // A) 结构化门禁验证（精确选区/循环/原声保护均原样放行，绝不擅自改写音乐窗口）
    const refusedExplicitOffset = structuredClone(baseIntent);
    if (refusedExplicitOffset.operations[0]!.parameters.assembly === "mixed_concat") {
      refusedExplicitOffset.operations[0]!.parameters.music!.sourceStartMs = 3000;
    }
    const keptOffset = await refineMixedConcatForRender(db, blobs, scope, refusedExplicitOffset, probes, {
      requestText: "合成成片并配主题曲",
    });
    if (keptOffset.operations[0]!.parameters.assembly === "mixed_concat") {
      assert.equal(keptOffset.operations[0]!.parameters.music?.sourceStartMs, 3000);
      assert.equal(keptOffset.operations[0]!.parameters.music?.windows, undefined, "非零精确选区不得改写");
    }

    const refusedRepeat = structuredClone(baseIntent);
    if (refusedRepeat.operations[0]!.parameters.assembly === "mixed_concat") {
      refusedRepeat.operations[0]!.parameters.music!.repeat = true;
    }
    const keptRepeat = await refineMixedConcatForRender(db, blobs, scope, refusedRepeat, probes, {
      requestText: "合成成片并循环配乐",
    });
    if (keptRepeat.operations[0]!.parameters.assembly === "mixed_concat") {
      assert.equal(keptRepeat.operations[0]!.parameters.music?.repeat, true);
      assert.equal(keptRepeat.operations[0]!.parameters.music?.windows, undefined, "循环模式不得改写");
    }

    const refusedCopyProtect = structuredClone(baseIntent);
    if (refusedCopyProtect.operations[0]!.parameters.assembly === "mixed_concat") {
      refusedCopyProtect.operations[0]!.parameters.audioProtection = "copy_if_compatible";
    }
    const keptCopy = await refineMixedConcatForRender(db, blobs, scope, refusedCopyProtect, probes, {
      requestText: "合成成片并保留原音轨",
    });
    if (keptCopy.operations[0]!.parameters.assembly === "mixed_concat") {
      assert.equal(keptCopy.operations[0]!.parameters.music?.windows, undefined, "copy_if_compatible 保护门禁必须放行原样");
    }

    const refusedParent = await refineMixedConcatForRender(db, blobs, scope, baseIntent, probes, {
      parent: "run-parent-1",
      requestText: "局部修一下画面",
    });
    if (refusedParent.operations[0]!.parameters.assembly === "mixed_concat") {
      assert.equal(refusedParent.operations[0]!.parameters.music?.windows, undefined, "局部 patch/recut（有 parent）不得重剪音乐");
    }

    // B) 授予自动混剪提交：planMixedCut + refineMixedConcatForRender（验证自动编剪 + 真实对白避让 + 幂等）
    const planned = await planMixedCut(db, blobs, scope, {
      workId,
      inputs: [talk.ref, theme.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 12_000, originalGain: 1 }],
      music: baseIntent.operations[0]!.parameters.assembly === "mixed_concat" ? baseIntent.operations[0]!.parameters.music : undefined,
      fps: 24,
      width: 640,
      height: 360,
    }, { requestText: "把原片和完整主题曲混剪成 12 秒成片，保原声" });
    assert.ok(planned.musicPlan?.changed, "planMixedCut 应自动缩编完整主题曲");
    assert.ok(planned.recommendedParameters.music?.windows && planned.recommendedParameters.music.windows.length >= 2);
    assert.equal(planned.recommendedParameters.audioMix?.duckMusicUnderOriginal, true, "检测到原片真实对白应自动启用对白避让");

    const submitted = structuredClone(baseIntent);
    assert.deepEqual(await refineMixedConcatForRender(db, blobs, scope, baseIntent, probes), submitted, "不擅改配乐和混音");
    submitted.operations[0]!.parameters = { ...planned.recommendedParameters, segmentIds: planned.recommendedParameters.segmentIds as [string, ...string[]] };
    const refined = await refineMixedConcatForRender(db, blobs, scope, submitted, probes, {
      requestText: "把原片和完整主题曲混剪成 12 秒成片，保原声",
    });
    const refinedOp = refined.operations[0]!;
    assert.equal(refinedOp.parameters.assembly, "mixed_concat");
    if (refinedOp.parameters.assembly !== "mixed_concat") return;
    const arrangedMusic = refinedOp.parameters.music!;
    assert.ok(arrangedMusic.windows && arrangedMusic.windows.length >= 2, "自动混剪提交必须生成保首尾重叠窗口");
    assert.equal(arrangedMusic.windows[0]!.offsetMs, 0, "片头必须从 0 起播");
    assert.equal(arrangedMusic.windows.at(-1)!.offsetMs + arrangedMusic.windows.at(-1)!.durationMs, arrangedMusic.sourceDurationMs, "片尾必须保留到原曲结尾");
    assert.equal(refinedOp.parameters.audioMix?.duckMusicUnderOriginal, true);

    // 幂等验证：再次送入 refineMixedConcatForRender 不得重复编剪
    const refinedAgain = await refineMixedConcatForRender(db, blobs, scope, refined, probes, {
      requestText: "把原片和完整主题曲混剪成 12 秒成片，保原声",
    });
    assert.deepEqual(refinedAgain, refined, "已编剪配乐再次提交必须幂等不变");

    // C) 真实 LocalRenderPort 渲染 MP4 并核验原声保留、对白避让、片头/片尾保留与混音后 QC
    const receipt = production.admitLocalRender(ownerId, conversationId, request, refined, probes);
    for (let i = 0; i < 20 && service.getRun(ownerId, receipt.run.id).state !== "succeeded"; i++) {
      const state = service.getRun(ownerId, receipt.run.id).state;
      if (state === "failed" || state === "cancelled") break;
      await runtime.worker!.pollOnce();
    }
    const doneRun = service.getRun(ownerId, receipt.run.id);
    assert.equal(doneRun.state, "succeeded", JSON.stringify(doneRun.issue));

    const outRef = doneRun.outputRevisions.at(-1)!;
    const outRev = service.readRevision(ownerId, outRef.artifactId, outRef.revisionId);
    assert.equal(outRev.content.format, "media");
    if (outRev.content.format !== "media") return;
    const outMp4 = service.readBlob(ownerId, outRev.content.blobId).path;

    // 1. 原声（320Hz）在前 5s 必须清晰保留
    const origVoiceRms = await measureBandRms(outMp4, 1.0, 2.5, "bandpass=f=320:width_type=h:w=120");
    assert.ok(origVoiceRms > 0.12, `原声对白（320Hz）必须完整保留，实际 RMS=${origVoiceRms.toFixed(4)}`);

    // 2. 片头（1100Hz）保留 + 对白期间（1.0–3.5s）明显低于非对白段；片尾（2500Hz）必须出现在成片尾段（9.2–11.2s）！
    const introDuringSpeech = await measureBandRms(outMp4, 1.0, 2.5, "bandpass=f=1100:width_type=h:w=180");
    const outroMusicRms = await measureBandRms(outMp4, 9.2, 2.0, "bandpass=f=2500:width_type=h:w=220");
    const middleCutFreqAtTail = await measureBandRms(outMp4, 9.2, 2.0, "bandpass=f=1750:width_type=h:w=180");
    assert.ok(outroMusicRms > 0.025, `成片尾段必须保留真实片尾旋律（2500Hz），实际 RMS=${outroMusicRms.toFixed(4)}`);
    assert.ok(outroMusicRms > middleCutFreqAtTail * 2.5, `成片尾段应为原曲片尾（2500Hz=${outroMusicRms.toFixed(4)}）而非截断中段（1750Hz=${middleCutFreqAtTail.toFixed(4)}）`);
    assert.ok(introDuringSpeech < outroMusicRms * 0.78, `对白期配乐应受真实对白避让压低（during=${introDuringSpeech.toFixed(4)} vs non-speech=${outroMusicRms.toFixed(4)}）`);

    // 3. 混音后质检无削波/爆音/接缝异常
    const postQc = await inspectMixedMusicOutput(outMp4, { music: arrangedMusic, musicGain: arrangedMusic.gain });
    assert.equal(postQc.clippedBurstCount, 0, "成片不得出现硬削波");
    assert.ok(postQc.seams.length >= 1 && postQc.seams.every(s => !s.clickDetected && s.dipDb <= 6), JSON.stringify(postQc.seams));

    // D) 工程导出重放一致（exportTimeline 导出 OTIO 内的预渲染配乐轨必须与渲染轴同源包含片头 1100Hz 与片尾 2500Hz）
    const zipStream = await exportTimeline(db, blobs, ownerId, receipt.run.id, "otio", outRef.revisionId);
    const zipChunks: Buffer[] = [];
    for await (const chunk of zipStream) zipChunks.push(Buffer.from(chunk));
    const zipPath = path.join(dir, "export-otio.zip");
    writeFileSync(zipPath, Buffer.concat(zipChunks));
    const unzipDir = path.join(dir, "unzipped");
    await run("unzip", ["-q", zipPath, "-d", unzipDir]);
    const otioText = readFileSync(path.join(unzipDir, "Frame.otio"), "utf8");
    const stemMatch = /media\/[a-f0-9]+\.wav/.exec(otioText);
    assert.ok(stemMatch, "导出工程应打包经 musicFilters 同源渲染的配乐 stem WAV");
    const exportedStem = path.join(unzipDir, stemMatch![0]);
    const stemIntro = await measureBandRms(exportedStem, 0.5, 2.0, "bandpass=f=1100:width_type=h:w=180");
    const stemOutro = await measureBandRms(exportedStem, 9.2, 2.0, "bandpass=f=2500:width_type=h:w=220");
    // 导出配乐 stem 与主渲染同源应用原声闪避（duckMusicUnderOriginal），对白期片头 1100Hz 旋律仍在且相对非对白尾段明显压低。
    assert.ok(stemIntro > 0.010, `导出工程配乐轨必须包含片头旋律（1100Hz=${stemIntro.toFixed(4)}）`);
    assert.ok(stemIntro < stemOutro * 0.78, `导出工程配乐轨在对白期应与主渲染一致受原声闪避压低（intro=${stemIntro.toFixed(4)} vs outro=${stemOutro.toFixed(4)}）`);
    assert.ok(stemOutro > 0.025, `导出工程配乐轨必须包含片尾旋律（2500Hz=${stemOutro.toFixed(4)}）`);
  }
});

test("analyzeMusicPcm 纯内存 DSP 与空/短音频安全边界", () => {
  const short = new Float32Array(22050 * 2); // 2s 静音
  const res = analyzeMusicPcm(short, 22050, 2000);
  assert.equal(res.rhythmMode, "non_steady");
  const plan = planMusicArrangement(res, { targetDurationMs: 1500, timelineStartMs: 0 });
  assert.equal(plan.changed, false);
});

test("长曲分段实测首尾证据、未核尾段不冒充核验、digest/归属有界 LRU 缓存与 repeat/120s 边界", async () => {
  // 1) repeat+aloop 与 120s 成片/20min 来源定位边界校验
  const validLongSongWindow: MixedConcatMusic = {
    inputSlot: 0,
    sourceStartMs: 0,
    sourceDurationMs: 600_000,
    timelineStartMs: 0,
    playDurationMs: 600_000,
    repeat: false,
    gain: 0.25,
    fadeInMs: 300,
    fadeOutMs: 800,
    duckUnderNarration: false,
    windows: [
      { offsetMs: 0, durationMs: 31_000, timelineStartMs: 0 },
      { offsetMs: 570_000, durationMs: 30_000, timelineStartMs: 30_000 },
    ],
  };
  assert.doesNotThrow(() => validateMusicTiming(validLongSongWindow, 60_000));

  // repeat=true 不得突破 120s 循环选区或 120s 成片播放边界（防 aloop 缓存/解码数小时）
  const { windows: _dropWindows, ...baseNoWindows } = validLongSongWindow;
  const repeatHugeSource: MixedConcatMusic = {
    ...baseNoWindows,
    repeat: true,
    sourceDurationMs: 600_000,
    playDurationMs: 60_000,
  };
  assert.throws(() => validateMusicTiming(repeatHugeSource, 60_000), /120 秒/);
  assert.throws(() => musicFilters(repeatHugeSource, 0, 60), /120 秒/);

  const repeatHugePlay: MixedConcatMusic = {
    ...baseNoWindows,
    repeat: true,
    sourceDurationMs: 30_000,
    playDurationMs: 300_000,
  };
  assert.throws(() => validateMusicTiming(repeatHugePlay, 300_000), /120 秒/);
  assert.throws(() => musicFilters(repeatHugePlay, 0, 120), /120 秒/);

  // 非循环超 20min 来源定位被拒绝；长片时间轴（<=30min）合法放行，超实际片长或超 30min 上限被拒绝
  assert.throws(() => validateMusicTiming({
    ...validLongSongWindow,
    sourceDurationMs: 1_500_000,
    playDurationMs: 1_500_000,
    windows: [
      { offsetMs: 0, durationMs: 31_000, timelineStartMs: 0 },
      { offsetMs: 1_470_000, durationMs: 30_000, timelineStartMs: 30_000 },
    ],
  }, 60_000), /20 分钟/);
  assert.doesNotThrow(() => validateMusicTiming({
    ...validLongSongWindow,
    windows: [
      { offsetMs: 0, durationMs: 70_000, timelineStartMs: 0 },
      { offsetMs: 540_000, durationMs: 60_000, timelineStartMs: 65_000 },
    ],
  }, 130_000));
  assert.throws(() => validateMusicTiming({
    ...validLongSongWindow,
    windows: [
      { offsetMs: 0, durationMs: 70_000, timelineStartMs: 0 },
      { offsetMs: 540_000, durationMs: 60_000, timelineStartMs: 75_000 },
    ],
  }, 130_000), /超出选区或画面时长/);
  assert.throws(() => validateMusicTiming({
    ...validLongSongWindow,
    timelineStartMs: 1_750_000,
    windows: [
      { offsetMs: 0, durationMs: 60_000, timelineStartMs: 1_750_000 },
    ],
  }, 1_820_000), /超出选区或画面时长/);

  // 2) 长曲分段实测真实首尾窗口（严禁把截断前段冒充尾段）+ 超限未核尾段如实留原并提示
  const dir = mkdtempSync(path.join(tmpdir(), "frame-music-v2-"));
  clearMusicStructureCache();
  try {
    const longTrackPath = path.join(dir, "long30s.wav");
    writeStereoWavFromFloat(
      longTrackPath,
      synthesizeRhythmicTrack({
        durationSec: 30,
        bpmAtSec: () => 112,
        sectionFreqHz: (sec) => (sec < 10 ? 950 : sec < 20 ? 1600 : 2400),
      }),
      48_000,
      1,
    );

    // 触发分段模式（maxFullAnalyzeMs=12s < 30s），仅解真实头 10s + 真实尾 10s
    const segAnalysis = await analyzeMusicStructure(longTrackPath, {
      durationMs: 30_000,
      targetDurationMs: 10_000,
      maxFullAnalyzeMs: 12_000,
      segmentWindowMs: 10_000,
    });
    assert.equal(segAnalysis.coverage.mode, "head_tail_segments");
    assert.equal(segAnalysis.tailVerified, true);
    assert.equal(resolveFrameForMs(15_000, segAnalysis), null, "未解码中段必须返回 null，禁止静默钳制");
    assert.notEqual(resolveFrameForMs(28_000, segAnalysis), null, "真实实测尾段必须有合法帧索引");

    const segPlan = planMusicArrangement(segAnalysis, { targetDurationMs: 12_000, timelineStartMs: 0 });
    assert.equal(segPlan.changed, true);
    assert.ok(segPlan.windows && segPlan.windows.length === 2);
    assert.equal(segPlan.windows[0]!.offsetMs, 0);
    assert.equal(segPlan.windows[1]!.offsetMs + segPlan.windows[1]!.durationMs, segPlan.sourceDurationMs);
    assert.equal(segPlan.windows[1]!.timelineStartMs + segPlan.windows[1]!.durationMs, 12_000);

    // 真实 FFmpeg 渲染该分段方案：确认片头（950Hz）与真实片尾（2400Hz）保留、无中段（1600Hz）
    const arrangedMusic: MixedConcatMusic = {
      inputSlot: 0,
      sourceStartMs: 0,
      sourceDurationMs: segPlan.sourceDurationMs,
      timelineStartMs: 0,
      playDurationMs: segPlan.playDurationMs,
      repeat: false,
      gain: 0.4,
      fadeInMs: 200,
      fadeOutMs: 400,
      duckUnderNarration: false,
      windows: segPlan.windows,
    };
    const outSegWav = path.join(dir, "seg-out.wav");
    await run("ffmpeg", [
      "-y", "-v", "error", "-i", longTrackPath,
      "-filter_complex", musicFilters(arrangedMusic, 0, 12).join(";"),
      "-map", "[music]", "-ar", "48000", "-ac", "2", outSegWav,
    ]);
    const headTone = await measureBandRms(outSegWav, 0.8, 2.0, "bandpass=f=950:width_type=h:w=180");
    const tailTone = await measureBandRms(outSegWav, 9.2, 2.0, "bandpass=f=2400:width_type=h:w=220");
    const midToneAtTail = await measureBandRms(outSegWav, 9.2, 2.0, "bandpass=f=1600:width_type=h:w=180");
    assert.ok(headTone > 0.02 && tailTone > 0.02 && tailTone > midToneAtTail * 2.2, `分段实测后成片须保留真实头尾：head=${headTone.toFixed(4)} tail=${tailTone.toFixed(4)} mid=${midToneAtTail.toFixed(4)}`);

    // 超 20min 或未知总长被上限截断：必须标记 tailVerified=false，不伪造尾段，如实留原并给警告
    const overLimitAnalysis = await analyzeMusicStructure(longTrackPath, {
      durationMs: 1_500_000,
      maxFullAnalyzeMs: 12_000,
      segmentWindowMs: 8_000,
    });
    assert.equal(overLimitAnalysis.coverage.mode, "partial_head_only");
    assert.equal(overLimitAnalysis.tailVerified, false);
    assert.equal(resolveFrameForMs(1_400_000, overLimitAnalysis), null);
    const overLimitPlan = planMusicArrangement(overLimitAnalysis, { targetDurationMs: 12_000, timelineStartMs: 0 });
    assert.equal(overLimitPlan.changed, false);
    assert.equal(overLimitPlan.strategy, "unchanged");
    assert.ok(overLimitPlan.warnings.length > 0);

    const unknownTruncated = await analyzeMusicStructure(longTrackPath, {
      maxFullAnalyzeMs: 8_000,
    });
    assert.equal(unknownTruncated.coverage.mode, "partial_head_only");
    assert.equal(unknownTruncated.tailVerified, false);
    const truncPlan = planMusicArrangement(unknownTruncated, { targetDurationMs: 6_000, timelineStartMs: 0 });
    assert.equal(truncPlan.changed, false);
    assert.ok(truncPlan.warnings.some(w => w.includes("未完成")));

    // 3) 按实际授权内容版本/digest + owner/conv 隔离的有界 LRU 缓存测试
    clearMusicStructureCache();
    // 未传 cacheKey 不进缓存
    await analyzeMusicStructure(longTrackPath, { durationMs: 30_000, maxFullAnalyzeMs: 12_000, segmentWindowMs: 8_000 });
    assert.equal(getMusicStructureCacheStats().size, 0);

    // 同归属同 digest 复用缓存（命中）
    const cacheA1 = await analyzeMusicStructure(longTrackPath, {
      durationMs: 30_000, maxFullAnalyzeMs: 12_000, segmentWindowMs: 8_000,
      cacheKey: { ownerId: "u1", conversationId: "c1", workId: "w1", contentDigest: "sha-v1" },
    });
    const cacheA2 = await analyzeMusicStructure(longTrackPath, {
      durationMs: 30_000, maxFullAnalyzeMs: 12_000, segmentWindowMs: 8_000,
      cacheKey: { ownerId: "u1", conversationId: "c1", workId: "w1", contentDigest: "sha-v1" },
    });
    assert.equal(cacheA1, cacheA2);
    assert.equal(getMusicStructureCacheStats().hits, 1);
    assert.equal(getMusicStructureCacheStats().misses, 1);

    // 跨用户/跨会话不复用同 digest 缓存（防跨权）
    const cacheOtherOwner = await analyzeMusicStructure(longTrackPath, {
      durationMs: 30_000, maxFullAnalyzeMs: 12_000, segmentWindowMs: 8_000,
      cacheKey: { ownerId: "u2", conversationId: "c1", workId: "w1", contentDigest: "sha-v1" },
    });
    assert.notEqual(cacheOtherOwner, cacheA1);
    assert.equal(getMusicStructureCacheStats().misses, 2);

    // 同路径换 digest（内容版本变化）必须重新分析不误命中旧缓存
    const cacheNewDigest = await analyzeMusicStructure(longTrackPath, {
      durationMs: 30_000, maxFullAnalyzeMs: 12_000, segmentWindowMs: 8_000,
      cacheKey: { ownerId: "u1", conversationId: "c1", workId: "w1", contentDigest: "sha-v2" },
    });
    assert.notEqual(cacheNewDigest, cacheA1);

    // 有界淘汰验证（超过上限 16 条必淘汰旧项）
    for (let i = 0; i < 18; i++) {
      await analyzeMusicStructure(longTrackPath, {
        durationMs: 30_000, maxFullAnalyzeMs: 12_000, segmentWindowMs: 6_000,
        cacheKey: { ownerId: "u1", conversationId: "c1", contentDigest: `sha-lru-${i}` },
      });
    }
    const stats = getMusicStructureCacheStats();
    assert.ok(stats.size <= stats.maxEntries, `缓存容量不得超过上限：${stats.size}/${stats.maxEntries}`);
    assert.ok(stats.evictions > 0, "超出缓存上限必须触发 LRU 淘汰");
  } finally {
    clearMusicStructureCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
