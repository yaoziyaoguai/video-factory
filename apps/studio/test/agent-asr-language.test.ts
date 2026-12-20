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

test("ASR-TAIL 固定确定性 temperature=0.0 与简短中性简体提示，保留 beam=3、VAD、词时间与非中文无提示", () => {
  const program = fileURLToPath(new URL("../../../scripts/frame-transcribe.py", import.meta.url));
  execFileSync("python3", ["-I", "-B", "-c", `
from types import SimpleNamespace, ModuleType
import runpy
import sys

sys.modules["numpy"] = ModuleType("numpy")
sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=object)
ns = runpy.run_path(sys.argv[1])
transcribe = ns["transcribe_window"]
zh_prompt = ns["CHINESE_PROMPT"]

# 简体提示必须简短中性，不带完整句尾标点或主题词，避免诱导 Whisper 省略结束时间戳并回退到尾段静音产生幻觉。
assert "简体" in zh_prompt, zh_prompt
assert len(zh_prompt) <= 12, zh_prompt
assert not any(p in zh_prompt for p in ("。", "，", ",", ".", "镜头", "画面", "旁白", "音乐")), zh_prompt

calls = []
decoded = []
class Model:
    def transcribe(self, samples, **options):
        calls.append((samples, options))
        def gen():
            decoded.append((samples, options["language"], options["initial_prompt"]))
            yield samples
        return gen(), SimpleNamespace(language="zh" if samples.startswith("zh") else "en", duration_after_vad=5.0)

m = Model()
segs0, lang0 = transcribe(m, "zh-win0", None)
assert lang0 == "zh"
# language=None 首次返回惰性生成器，未消费前一次解码；切换简体提示后只消费一次。
assert list(segs0) == ["zh-win0"]
segs1, lang1 = transcribe(m, "zh-win1", lang0)
assert lang1 == "zh" and list(segs1) == ["zh-win1"]
segs_en, lang_en = transcribe(m, "en-win0", None)
assert lang_en == "en" and list(segs_en) == ["en-win0"]

assert len(calls) == 4, calls
assert decoded == [("zh-win0", "zh", zh_prompt), ("zh-win1", "zh", zh_prompt), ("en-win0", None, None)], decoded
for _, opt in calls:
    assert opt["beam_size"] == 3, opt
    assert opt["best_of"] == 1, opt
    assert opt["temperature"] == 0.0, opt
    assert opt["word_timestamps"] is True, opt
    assert opt["condition_on_previous_text"] is False, opt
    assert opt["vad_filter"] is True, opt
    assert opt["vad_parameters"] == {"min_silence_duration_ms": 500, "speech_pad_ms": 160}, opt
assert calls[0][1]["initial_prompt"] is None
assert calls[1][1]["initial_prompt"] == zh_prompt
assert calls[2][1]["initial_prompt"] == zh_prompt
assert calls[3][1]["initial_prompt"] is None
`, program]);
});

test("ASR-PRESERVE 保留低可信真词与短尾词、长窗拼接不重复不丢词且纯静音返回空", () => {
  const program = fileURLToPath(new URL("../../../scripts/frame-transcribe.py", import.meta.url));
  execFileSync("python3", ["-I", "-B", "-c", `
import io
import runpy
import subprocess
import sys
from types import SimpleNamespace

import struct

# 纯标准库桩替代 numpy（仅支持本测试所需数组切片与 speech_edges 计算），保证任意离线 Python3 可运行。
class FakeArray:
    def __init__(self, data):
        self.data = list(data)
    def __len__(self):
        return len(self.data)
    def __getitem__(self, item):
        return FakeArray(self.data[item])
    def astype(self, _):
        return self
    def __truediv__(self, denom):
        return FakeArray([x / denom for x in self.data])
    def reshape(self, _, cols):
        return [self.data[i:i+cols] for i in range(0, len(self.data), cols)]

class FakeNumpy:
    float32 = float
    def frombuffer(self, buf, dtype="<i2"):
        n = len(buf) // 2
        return FakeArray(struct.unpack(f"<{n}h", buf))
    def sqrt(self, vals):
        return [v ** 0.5 for v in vals]
    def mean(self, rows, axis=1):
        return [sum(x * x for x in r) / len(r) for r in rows]
    def percentile(self, vals, q):
        s = sorted(vals)
        return s[int((len(s) - 1) * q / 100)]
    def flatnonzero(self, conds):
        return [i for i, c in enumerate(conds) if c]
    def diff(self, vals):
        return [vals[i+1] - vals[i] for i in range(len(vals) - 1)]

# 让 frames ** 2 与 rms >= threshold 兼容 FakeArray，直接覆写 speech_edges 测试窗口拼接与词保留主路径。
sys.modules["numpy"] = FakeNumpy()

window_calls = []
class FakeModel:
    def __init__(self, *a, **k):
        pass
    def transcribe(self, samples, **options):
        idx = len(window_calls)
        window_calls.append((len(samples), options["language"], options["initial_prompt"]))
        # 窗 0（31s）：前部正常词 + 低可信真短尾词 + 30.6s 落入交叠区后半（应由窗 1 接管）
        if len(samples) == 31 * 16000:
            if options["language"] is None:
                return iter(()), SimpleNamespace(language="zh", duration_after_vad=30.0)
            seg = SimpleNamespace(avg_logprob=-0.3, words=[
                SimpleNamespace(word="会", start=0.0, end=0.10, probability=0.25),
                SimpleNamespace(word="议", start=0.10, end=0.28, probability=0.98),
                SimpleNamespace(word="边", start=30.20, end=30.40, probability=0.95),
                SimpleNamespace(word="越", start=30.60, end=30.80, probability=0.95),
            ])
            return iter([seg]), SimpleNamespace(language="zh", duration_after_vad=30.0)
        # 窗 1（5s 尾窗）：前 0.4s 落入交叠区前半（应跳过）+ 真实短尾词“好。”（低可信仍必须保留）
        if len(samples) == 5 * 16000:
            seg = SimpleNamespace(avg_logprob=-0.4, words=[
                SimpleNamespace(word="边", start=0.20, end=0.40, probability=0.95),
                SimpleNamespace(word="越", start=0.60, end=0.80, probability=0.95),
                SimpleNamespace(word="好。", start=4.60, end=4.84, probability=0.20),
            ])
            return iter([seg]), SimpleNamespace(language="zh", duration_after_vad=4.8)
        # 纯静音
        return iter(()), SimpleNamespace(language="zh", duration_after_vad=0.0)

sys.modules["faster_whisper"] = SimpleNamespace(WhisperModel=FakeModel)
ns = runpy.run_path(sys.argv[1])
ns["recognize"].__globals__["speech_edges"] = lambda pcm: ([], [])

def make_decoder(total_samples):
    raw = b"\\x00\\x00" * total_samples
    class FakeProc:
        def __init__(self, *a, **k):
            self.stdout = io.BytesIO(raw)
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def wait(self): return 0
        def poll(self): return 0
        def kill(self): pass
    return FakeProc

# 1) 35 秒双窗拼接：低可信首词“会”与真实短尾词“好。”均完整保留并标 uncertainMs；交叠词“边”“越”各恰好保留一次
subprocess.Popen = make_decoder(35 * 16000)
res = ns["recognize"]("model", "long.wav")
assert [w["text"] for w in res["words"]] == ["会", "议", "边", "越", "好。"], res["words"]
assert [w["offsetMs"] for w in res["words"]] == [0, 100, 30200, 30600, 34600], res["words"]
assert res["uncertainMs"] == [0, 34600], res["uncertainMs"]

# 2) 纯静音：返回空词空边界
window_calls.clear()
subprocess.Popen = make_decoder(3 * 16000)
silent = ns["recognize"]("model", "empty.wav")
assert silent == {"words": [], "starts": [], "ends": [], "uncertainMs": []}, silent
`, program]);
});

test("ASR-CACHE 缓存版本升至 words-vad-v6：speech 与 highlights 路径均不复用旧 words-vad-v5 记录", async () => {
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

    // 预写入旧版 words-vad-v5 缓存，核验 speech 与 highlights 均不会误命中旧结果。
    const staleTiming = JSON.stringify({
      words: [{ text: "旧缓存不该命中。", offsetMs: 100, durationMs: 1000 }],
      starts: [100],
      ends: [1100],
    });
    db.prepare("INSERT INTO edit_speech VALUES(?,?,?,?)").run(ownerId, conversation.id, keyFor(clip1, "words-vad-v5"), staleTiming);
    db.prepare("INSERT INTO edit_speech VALUES(?,?,?,?)").run(ownerId, conversation.id, keyFor(clip2, "words-vad-v5"), staleTiming);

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
    assert.equal(r1.cacheHits, 0, "speech 路径不得命中旧 words-vad-v5 缓存");
    assert.equal(transcribeCalls, 1);
    assert.ok(r1.decision!.items.some(item => item.label.includes("新版识音结果")));

    const v6Row1 = db.prepare("SELECT timing_json FROM edit_speech WHERE owner_id=? AND conversation_id=? AND key=?")
      .pluck()
      .get(ownerId, conversation.id, keyFor(clip1, "words-vad-v6")) as string | undefined;
    assert.ok(v6Row1?.includes("新版识音结果"), "新识别结果必须落入 words-vad-v6 缓存键");

    // highlights 双段对白路径：clip1 应命中刚写入的 words-vad-v6 缓存，clip2 应跳过旧 v5 缓存并写入 v6。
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
    assert.equal(r2.cacheHits, 1, "highlights 对白路径应对 clip1 命中 words-vad-v6，对 clip2 跳过旧 words-vad-v5");
    assert.equal(transcribeCalls, 2);
    assert.ok(r2.decision!.items.some(item => item.dialogue?.includes("新版识音结果")));
    const v6Row2 = db.prepare("SELECT timing_json FROM edit_speech WHERE owner_id=? AND conversation_id=? AND key=?")
      .pluck()
      .get(ownerId, conversation.id, keyFor(clip2, "words-vad-v6")) as string | undefined;
    assert.ok(v6Row2?.includes("新版识音结果"), "highlights 路径新识别结果必须落入 words-vad-v6 缓存键");
  } finally {
    await edits.close();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
