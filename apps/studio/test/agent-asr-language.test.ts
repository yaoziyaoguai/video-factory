import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { digestOf } from "../src/server/agent/util.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExecFile = promisify(execFile);

test("NEW-04 静音段不锁定语种，首段中文和下一段沿用简体提示", () => {
  const program = fileURLToPath(new URL("../../../scripts/frame-transcribe.py", import.meta.url));
  // 只隔离推理库接口。本地模型、VAD 和音频时钟另用实际音轨验证。
  execFileSync("python3", ["-I", "-B", "-c", `
from types import SimpleNamespace, ModuleType
import runpy
import sys

sys.modules["numpy"] = ModuleType("numpy")
sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=object)
transcribe = runpy.run_path(sys.argv[1])["transcribe_window"]

class Model:
    def __init__(self):
        self.calls = []
        self.decoded = []
    def transcribe(self, samples, **options):
        self.calls.append((samples, options))
        def segments():
            self.decoded.append(samples)
            yield samples
        return segments(), SimpleNamespace(language="zh" if samples == "first" else "ja",
                                           duration_after_vad=0 if samples == "quiet" else 9)

m = Model()
language = None
for window, expected in [("quiet", []), ("first", ["first"]), ("second", ["second"]), ("quiet", [])]:
    segments, language = transcribe(m, window, language)
    assert list(segments) == expected
    if window == "first":
        assert language == "zh"
assert m.decoded == ["first", "second"]
assert [o["language"] for _, o in m.calls] == [None, None, "zh", "zh", "zh"]
assert all(o["vad_filter"] and o["word_timestamps"] for _, o in m.calls)
assert all("简体" in o["initial_prompt"] for _, o in m.calls[2:])
assert transcribe(m, "second", "en")[1] == "en"
assert m.calls[-1][1]["initial_prompt"] is None
`, program]);
});

test("BUG-05 识音线程数默认 2 以匹配 2 核容器，可由 FRAME_ASR_THREADS 指定", () => {
  const program = fileURLToPath(new URL("../../../scripts/frame-transcribe.py", import.meta.url));
  // 只隔离推理库与解码器：模型在拉起解码器之前加载，走到解码器即可停，不需要音轨。
  execFileSync("python3", ["-I", "-B", "-c", `
import os
import runpy
import subprocess
import sys
from types import ModuleType, SimpleNamespace

sys.modules["numpy"] = ModuleType("numpy")
loaded = []

class Stop(Exception):
    pass

class Decoder:
    def __init__(self, *args, **options):
        raise Stop

sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=lambda *a, **k: loaded.append(k) or object())
recognize = runpy.run_path(sys.argv[1])["recognize"]
subprocess.Popen = Decoder
for value, expected in [(None, 2), ("", 2), ("4", 4)]:
    if value is None:
        os.environ.pop("FRAME_ASR_THREADS", None)
    else:
        os.environ["FRAME_ASR_THREADS"] = value
    try:
        recognize("model", "source.wav")
        raise AssertionError("应当停在解码器处")
    except Stop:
        pass
    assert loaded[-1] == dict(device="cpu", compute_type="int8", cpu_threads=expected, local_files_only=True), loaded[-1]
`, program]);
});

test("ASR-TAIL 限制回退温度为 (0.0, 0.2) 且 best_of=1，保留 beam=3、VAD 与词时间", () => {
  const program = fileURLToPath(new URL("../../../scripts/frame-transcribe.py", import.meta.url));
  execFileSync("python3", ["-I", "-B", "-c", `
from types import SimpleNamespace, ModuleType
import runpy
import sys

sys.modules["numpy"] = ModuleType("numpy")
sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=object)
transcribe = runpy.run_path(sys.argv[1])["transcribe_window"]

calls = []
class Model:
    def transcribe(self, samples, **options):
        calls.append(options)
        return iter(()), SimpleNamespace(language="zh", duration_after_vad=5.0)

transcribe(Model(), "win0", None)
transcribe(Model(), "win1", "zh")
assert len(calls) == 3, calls
for opt in calls:
    assert opt["beam_size"] == 3, opt
    assert opt["best_of"] == 1, opt
    assert tuple(opt["temperature"]) == (0.0, 0.2), opt
    assert opt["word_timestamps"] is True, opt
    assert opt["condition_on_previous_text"] is False, opt
    assert opt["vad_filter"] is True, opt
    assert opt["vad_parameters"] == {"min_silence_duration_ms": 500, "speech_pad_ms": 160}, opt
`, program]);
});

test("ASR-CACHE 缓存版本升至 words-vad-v5：speech 与 highlights 路径均不复用旧 words-vad-v4 记录", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-asr-cache-v5-"));
  const runtime = await buildLocalRuntime(root);
  const now = "2026-12-16T04:00:00.000Z";
  const ownerId = "editor";
  const { conversation } = runtime.service.createConversation(ownerId, { commandId: "conv-asr-v5", title: "识音缓存版本" });
  const scope = { ownerId, conversationId: conversation.id };
  const seedClip = async (id: string, freqHz: number) => {
    const clipPath = path.join(root, `${id}.mp4`);
    await runExecFile("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=#334455:s=320x180:r=8:d=3",
      "-f", "lavfi", "-i", `aevalsrc='0.15*sin(2*PI*${freqHz}*t)*lt(t,2.5)':s=16000:d=3`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
      clipPath,
    ]);
    const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, conversation.id, clipPath, "video/mp4", 3000);
    const facts = await probeVideoFile(runtime.production!.blobs.filePath(blob.digest));
    const db = runtime.database;
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conversation.id, ownerId, `${id}.mp4`, "video", nextSeq(db, "artifacts", conversation.id), now, now);
    const rev = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      {
        title: `${id}.mp4`,
        kind: "video",
        content: {
          format: "media",
          blobId: blob.id,
          mimeType: "video/mp4",
          durationMs: facts.videoDurationMs,
        },
      },
      null,
      "user_upload",
    );
    return { ref: { artifactId: id, revisionId: rev.id }, digest: blob.digest, audioLeadMs: facts.audioLeadMs };
  };

  let transcribeCalls = 0;
  const edits = new EditService(
    runtime.database,
    () => now,
    new EventHub(),
    runtime.production!,
    async () => {
      transcribeCalls += 1;
      return {
        words: [{ text: "新版识音结果。", offsetMs: 200, durationMs: 1800 }],
        starts: [150],
        ends: [2100],
      };
    },
  );

  try {
    const db = runtime.database;
    const clip1 = await seedClip("art-tone-1", 440);
    const clip2 = await seedClip("art-tone-2", 520);

    const keyFor = (clip: { digest: string; audioLeadMs: number | undefined }, ver: string) =>
      digestOf([
        clip.digest,
        "a:0",
        process.env.FRAME_ASR_MODEL_ID ?? "Systran/faster-whisper-base",
        process.env.FRAME_ASR_MODEL_REVISION ?? "default",
        process.env.FRAME_ASR_LANGUAGE ?? "auto",
        clip.audioLeadMs,
        ver,
      ]);

    // 预写入旧版 words-vad-v4 缓存，核验 speech 与 highlights 均不会误命中旧结果。
    const staleTiming = JSON.stringify({
      words: [{ text: "旧缓存不该命中。", offsetMs: 100, durationMs: 1000 }],
      starts: [100],
      ends: [1100],
    });
    db.prepare("INSERT INTO edit_speech VALUES(?,?,?,?)").run(ownerId, conversation.id, keyFor(clip1, "words-vad-v4"), staleTiming);
    db.prepare("INSERT INTO edit_speech VALUES(?,?,?,?)").run(ownerId, conversation.id, keyFor(clip2, "words-vad-v4"), staleTiming);

    const makeWorkAndReq = (text: string) => {
      const next = seedConfirmedWork(db, now, scope);
      const requestId = db.prepare("SELECT id FROM requests ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
      db.prepare("UPDATE requests SET text=? WHERE id=?").run(text, requestId);
      return { workId: next.workId, requestId };
    };

    const waitReady = async (jobId: string) => {
      for (let i = 0; i < 200; i++) {
        const job = edits.read(scope, jobId);
        if (job.state === "ready" || job.state === "failed") return job;
        await delay(25);
      }
      throw new Error(`timeout waiting for ${jobId}`);
    };

    const wSpeech = makeWorkAndReq("口播去停顿加字幕");
    const j1 = edits.suggest(scope, wSpeech.requestId, {
      action: "suggest",
      mode: "speech",
      workId: wSpeech.workId,
      goal: "口播去停顿加字幕",
      targetMs: 5000,
      sources: [clip1.ref],
    });
    const r1 = await waitReady(j1.id);
    assert.equal(r1.state, "ready", r1.stage);
    assert.equal(r1.cacheHits, 0, "speech 路径不得命中旧 words-vad-v4 缓存");
    assert.equal(transcribeCalls, 1);
    assert.ok(r1.decision!.items.some(item => item.label.includes("新版识音结果")));

    const v5Row1 = db.prepare("SELECT timing_json FROM edit_speech WHERE owner_id=? AND conversation_id=? AND key=?")
      .pluck()
      .get(ownerId, conversation.id, keyFor(clip1, "words-vad-v5")) as string | undefined;
    assert.ok(v5Row1?.includes("新版识音结果"), "新识别结果必须落入 words-vad-v5 缓存键");

    // highlights 双段对白路径：clip1 应命中刚写入的 words-vad-v5 缓存，clip2 应跳过旧 v4 缓存并写入 v5。
    const wHighlights = makeWorkAndReq("两段同场戏保留完整对白和接话");
    const j2 = edits.suggest(scope, wHighlights.requestId, {
      action: "suggest",
      mode: "highlights",
      workId: wHighlights.workId,
      goal: "两段同场戏保留完整对白和接话",
      targetMs: 6000,
      sources: [clip1.ref, clip2.ref],
    });
    const r2 = await waitReady(j2.id);
    assert.equal(r2.state, "ready", r2.stage);
    assert.equal(r2.cacheHits, 1, "highlights 对白路径应对 clip1 命中 words-vad-v5，对 clip2 跳过旧 words-vad-v4");
    assert.equal(transcribeCalls, 2);
    assert.ok(r2.decision!.items.some(item => item.dialogue?.includes("新版识音结果")));
    const v5Row2 = db.prepare("SELECT timing_json FROM edit_speech WHERE owner_id=? AND conversation_id=? AND key=?")
      .pluck()
      .get(ownerId, conversation.id, keyFor(clip2, "words-vad-v5")) as string | undefined;
    assert.ok(v5Row2?.includes("新版识音结果"), "highlights 路径新识别结果必须落入 words-vad-v5 缓存键");
  } finally {
    await edits.close();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
