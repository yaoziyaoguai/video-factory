import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { LipEngineSession, prepareLipSyncOverlay, resolveLipScriptPath, type LipSyncOverlayResult } from "../src/server/agent/lip-sync.js";
import { disposeEffectSnapshot, RenderEffectPool, RenderEffects } from "../src/server/agent/local-render-effects.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { resolveRunFinalOutput, runRow, snapshotFor } from "../src/server/agent/production-store.js";
import { prepareTrackedImagePatchOverlay, trackRegionSequence } from "../src/server/agent/region-tracker.js";
import type { LocalRenderOperation, RenderParameters, ReviewTarget, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

async function workspace(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "s27-b-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("串行进程按段回执，坏序号、异常退出和取消后不接收上一段的迟到结果", async t => {
  const root = await workspace(t);
  const script = path.join(root, "engine.py");
  await writeFile(script, `import json, os, sys, time
assert sys.argv[1:] == ["--session"]
for i, line in enumerate(sys.stdin):
    arg = json.loads(line)[0]
    if arg == "exit":
        sys.exit(1)
    if arg == "wait":
        time.sleep(30)
    print(json.dumps({"request": 7 if arg == "wrong" else i, "result": [os.getpid(), i, arg]}), flush=True)
`);
  const session = new LipEngineSession();
  t.after(() => session.close());
  const request = async (arg: string, signal?: AbortSignal) =>
    JSON.parse((await session.run("python3", script, [arg], signal)).stdout);
  const first = await request("a");
  assert.deepEqual(await request("b"), [first[0], 1, "b"]);
  await assert.rejects(request("wrong"), /段序/);
  await assert.rejects(request("exit"), /停止/);
  const next = await request("c");
  assert.deepEqual(next.slice(1), [0, "c"]);
  await assert.rejects(request("wait", AbortSignal.timeout(100)), /停止|取消/);
  assert.throws(() => process.kill(next[0], 0), { code: "ESRCH" });
  const last = await request("d");
  assert.deepEqual(last.slice(1), [0, "d"]);
  await session.close();
  assert.throws(() => process.kill(last[0], 0), { code: "ESRCH" });
});

test("离线模型每轮单次加载，声音分析只复用同声源、同身份与精确窗口，逐段保留原词界", () => {
  execFileSync("python3", ["-IB", "-c", `
import runpy, sys, types
from unittest.mock import Mock
sys.modules["numpy"] = types.SimpleNamespace(abs=abs, percentile=lambda pcm, p: 1)
sync = runpy.run_path(sys.argv[1])
phon, vis = sync["PHON"], sync["VIS"]
detector = Mock(active=False, status_note="missing_model")
vis.YuNetOnnxDetector = Mock(return_value=detector)
class Samples:
    size = 16000
    def __abs__(self): return self
phon.decode_audio_mono_16k = Mock(return_value=Samples())
word = types.SimpleNamespace(word="a", start=0.1, end=0.2)
model = Mock()
model.transcribe.return_value = ([types.SimpleNamespace(words=[word])], types.SimpleNamespace(language="en"))
sys.modules["faster_whisper"] = types.SimpleNamespace(WhisperModel=Mock(return_value=model))
phon.extract_acoustic_viseme_timeline = Mock(side_effect=lambda pcm, n, fps, words: words)
def run(session, start=0, speaker="one", fps=24, duration=1):
    return session.audio(sys.argv[1], start, duration, 24, fps, None, ".", 2, "ffmpeg", speaker)
s = sync["LipSession"]()
for i in range(3):
    report = sync["run_lip_sync"](target_video="t", corpus_video="c", target_audio="a", session=s)
    assert report["reason_code"] == "DETECTOR_UNAVAILABLE"
    assert run(s) == ([dict(text="a", offsetMs=100, durationMs=100)], 1)
assert vis.YuNetOnnxDetector.call_count == 1
assert model.transcribe.call_count == phon.decode_audio_mono_16k.call_count == 1
run(s, start=0.001)
run(s, speaker="two")
run(s, fps=25)
run(s, duration=1.1)
assert model.transcribe.call_count == phon.decode_audio_mono_16k.call_count == 5
assert sys.modules["faster_whisper"].WhisperModel.call_count == 1
run(sync["LipSession"]())
assert sys.modules["faster_whisper"].WhisperModel.call_count == 2
assert model.transcribe.call_args.kwargs["word_timestamps"] is True
`, resolveLipScriptPath()]);
});

const scope = { owner_id: "owner", conversation_id: "c", work_id: "work", id: "before", remix_of_run_id: null };
const op: LocalRenderOperation = {
  operationId: "op", kind: "render", model: null, outputSlot: "final",
  inputs: [{ kind: "artifact_revision", artifactId: "a", revisionId: "v", digest: "digest" }],
  parameters: { format: "mp4", width: 640, height: 360, fps: 24, assembly: "mixed_concat",
    segmentIds: ["first"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000 }] },
  target: { groupId: "g", itemId: "i", baseRevisionId: null },
};
const input = { operation: op, resolvedInputs: [{ slot: 0, blobId: "blob", digest: "data" }] };
const child = { ...scope, id: "after", remix_of_run_id: scope.id };

test("真实 FFmpeg 锚前跨批与逐帧基准一致，局改沿用压缩叠层，重建文件与旧目录无关", async t => {
  const root = await workspace(t);
  const ref = path.join(root, "ref.png");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=green:s=32x32", "-frames:v", "1", ref]);
  const source = ["-f", "lavfi", "-i", "testsrc=size=96x96:rate=24:duration=1.5"];
  const initialBox = { cx: 48, cy: 48, width: 64, height: 64, rotationDeg: 0 };
  const params = {
    ffmpegPath: "ffmpeg", videoInputArgs: source, videoFilterComplex: "[0:v]null[track_src]",
    frameWidth: 96, frameHeight: 96, fps: 24, startFrame: 15, activeFrames: 36, anchorFrameOffset: 27,
    referenceImagePath: ref, referenceImageWidth: 32, referenceImageHeight: 32, initialBox,
    feather: 0, opacity: 1, patchIndex: 0,
  };
  const raw = execFileSync("ffmpeg", ["-v", "error", ...source, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  const expected = trackRegionSequence({
    framesRgb: Array.from({ length: 36 }, (_, i) => raw.subarray(i * 27648, (i + 1) * 27648)),
    frameWidth: 96, frameHeight: 96, initialBox, startTimelineFrame: 15, anchorFrameIndex: 27,
  });
  const before = path.join(root, "old");
  await mkdir(before);
  const prev = new RenderEffects(scope, input, before, "ffmpeg");
  const key = prev.key("track", [0], [ref], params);
  assert.ok(key);
  const cold = await prev.prepare(undefined, key, () => prepareTrackedImagePatchOverlay({ ...params, attemptDir: before }), assert.fail);
  assert.deepEqual(cold.trackResult, expected);
  assert.ok(cold.overlayFile);
  const bytes = await readFile(cold.overlayFile);
  await rm(before, { recursive: true });
  const now = new RenderEffects(child, input, root, "ffmpeg");
  let hits = 0;
  const warm = await now.prepare(prev.snapshot, now.key("track", [0], [ref], params), async (): Promise<typeof cold> => assert.fail(), () => hits++);
  assert.equal(hits, 1);
  assert.deepEqual(warm.trackResult, expected);
  assert.ok(warm.overlayFile);
  assert.deepEqual(await readFile(warm.overlayFile), bytes);
  const signal = AbortSignal.abort();
  await assert.rejects(now.prepare(prev.snapshot, key, async () => cold, assert.fail, signal), { name: "AbortError" });
  for (const changed of [{ anchorFrameOffset: 26 }, { videoFilterComplex: "[0:v]hflip[track_src]" }, { fps: 25 }, { opacity: 0 }]) {
    assert.notEqual(now.key("track", [0], [ref], { ...params, ...changed }), key);
  }
  for (const changed of [{ owner_id: "o" }, { conversation_id: "d" }, { work_id: "w" }]) {
    assert.notEqual(new RenderEffects({ ...child, ...changed }, input, root, "ffmpeg").key("track", [0], [ref], params), key);
  }
  const revised = structuredClone(input);
  Object.assign(revised.operation.inputs[0]!, { revisionId: "other" });
  assert.notEqual(new RenderEffects(child, revised, root, "ffmpeg").key("track", [0], [ref], params), key);
  await writeFile(ref, Buffer.alloc((await readFile(ref)).length));
  assert.notEqual(now.key("track", [0], [ref], params), key);
});

test("口型叠层只在同来源、同授权、同身份和同引擎版本间复用，审计路径指向新尝试", async t => {
  const root = await workspace(t);
  const current = path.join(root, "new");
  await mkdir(current);
  const oldModel = process.env.FRAME_ASR_MODEL_DIR;
  t.after(() => {
    if (oldModel === undefined) delete process.env.FRAME_ASR_MODEL_DIR;
    else process.env.FRAME_ASR_MODEL_DIR = oldModel;
  });
  process.env.FRAME_ASR_MODEL_DIR = root;
  for (const file of ["model.bin", "config.json", "tokenizer.json", "vocabulary.txt"]) await writeFile(path.join(root, file), "a");
  const reportFile = path.join(root, "report.json"), overlayFile = path.join(root, "lip.mov");
  await writeFile(overlayFile, "encoded");
  await writeFile(reportFile, JSON.stringify({ overlay_file: overlayFile, per_frame_audit: { weights: [1] } }));
  const result: LipSyncOverlayResult = {
    overlayFile, reportFile, audit: { overlay_file: overlayFile }, applied: true, status: "applied",
    segmentIndex: 0, startFrame: 0, endFrame: 1, activeFrames: 1, roiX: 0, roiY: 0, roiW: 2, roiH: 2,
    warnings: [], persistedAudit: { segmentIndex: 0, startMs: 0, endMs: 42, activeFrames: 1, protectedFrames: 0, status: "applied" },
  };
  const prev = new RenderEffects(scope, input, root, "ffmpeg");
  const now = new RenderEffects(child, input, current, "ffmpeg");
  const params = { lipAuth: { sourceMessageIds: ["msg"] }, identity: "one", start: 2 };
  const key = prev.key("lip", [0], [reportFile], params);
  assert.ok(key);
  await prev.prepare(undefined, key, async () => result, assert.fail);
  for (const change of [{ identity: "two" }, { lipAuth: { sourceMessageIds: ["new"] } }, { start: 3 }]) {
    assert.notEqual(now.key("lip", [0], [reportFile], { ...params, ...change }), key);
  }
  const warm = await now.prepare(prev.snapshot, now.key("lip", [0], [reportFile], params), async (): Promise<typeof result> => assert.fail(), () => {});
  assert.equal(warm.audit?.overlay_file, path.join(current, "lip.mov"));
  assert.deepEqual(JSON.parse(await readFile(warm.reportFile, "utf8")), { overlay_file: warm.overlayFile, per_frame_audit: { weights: [1] } });
  await writeFile(path.join(root, "model.bin"), "new");
  assert.notEqual(now.key("lip", [0], [reportFile], params), key);
  const unrelated = new RenderEffects({ ...child, remix_of_run_id: "other" }, input, current, "ffmpeg");
  await unrelated.prepare(prev.snapshot, key, async () => ({ ...result, overlayFile: null }), assert.fail);
  assert.equal(unrelated.snapshot.layers.size, 0);
});

test("LipEngineSession 忽略前置噪声行、透出 stderr、切换脚本重启、ENOENT 不挂起，且取消返回 ABORTED", async t => {
  const root = await workspace(t);
  const scriptA = path.join(root, "a.py");
  const scriptB = path.join(root, "b.py");
  await writeFile(scriptA, `import json, os, sys, time
assert sys.argv[1:] == ["--session"]
for i, line in enumerate(sys.stdin):
    arg = json.loads(line)[0]
    if arg == "noisy":
        print("ORT WARNING: simulated banner", flush=True)
        print("", flush=True)
        print(json.dumps({"request": i, "result": ["a", os.getpid(), i]}), flush=True)
    elif arg == "boom":
        print("simulated_fatal_stderr_token", file=sys.stderr, flush=True)
        sys.exit(2)
    elif arg == "hang":
        time.sleep(30)
`);
  await writeFile(scriptB, `import json, os, sys
assert sys.argv[1:] == ["--session"]
for i, line in enumerate(sys.stdin):
    print(json.dumps({"request": i, "result": ["b", os.getpid(), i]}), flush=True)
`);
  const session = new LipEngineSession();
  t.after(() => session.close(true));
  const r1 = JSON.parse((await session.run("python3", scriptA, ["noisy"])).stdout);
  assert.equal(r1[0], "a");
  const r2 = JSON.parse((await session.run("python3", scriptB, ["ok"])).stdout);
  assert.equal(r2[0], "b");
  assert.notEqual(r2[1], r1[1]);
  assert.throws(() => process.kill(r1[1], 0), { code: "ESRCH" });
  await assert.rejects(session.run("python3", scriptA, ["boom"]), /simulated_fatal_stderr_token/);

  const missingSession = new LipEngineSession();
  await assert.rejects(missingSession.run("/nonexistent-python-binary-s27", scriptA, ["x"]), /ENOENT/);
  await missingSession.close();

  // prepareLipSyncOverlay 经由 session 被取消时须返回 ABORTED 而非 EXEC_EXCEPTION。
  const srcVid = path.join(root, "src.mp4");
  const narWav = path.join(root, "nar.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=96x96:rate=24:duration=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcVid]);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", narWav]);
  const abortController = new AbortController();
  const fakeSession = {
    async run() {
      abortController.abort();
      const err = new Error("真口型引擎已停止或取消。");
      err.name = "AbortError";
      throw err;
    },
    async close() {},
  } as unknown as LipEngineSession;
  const aborted = await prepareLipSyncOverlay({
    directive: {
      segmentIndex: 0, inputSlot: 0, corpusFilePath: srcVid, corpusCenterMs: 250,
      startFrame: 0, endFrame: 12, startMs: 0, endMs: 500, activeFrames: 12,
      narrationFilePath: narWav, narrationSliceStartMs: 0, narrationSliceDurationMs: 500, sourceMessageIds: ["m1"],
    },
    ffmpegPath: "ffmpeg",
    videoInputArgs: ["-an", "-threads", "1", "-i", srcVid],
    videoFilterComplex: "[0:v]trim=start_frame=0:end_frame=12,setpts=PTS-STARTPTS[lip_src]",
    frameWidth: 96, frameHeight: 96, fps: 24, attemptDir: root, threads: 1,
    signal: abortController.signal,
    session: fakeSession,
  });
  assert.equal(aborted.applied, false);
  assert.equal(aborted.reasonCode, "ABORTED");
});

test("Python LipSession 复用同源参考脸与双阶段语料追踪、严格保留换人门禁，矩阵高斯模糊与原实现等价", () => {
  execFileSync("python3", ["-IB", "-c", `
import os, runpy, tempfile, numpy as np
from pathlib import Path
from unittest.mock import Mock

sync = runpy.run_path(os.environ["LIP_SCRIPT"])
vis, phon = sync["VIS"], sync["PHON"]

# 1) 验证矩阵化高斯模糊与原 1D 循环实现数值等价（< 1e-4）及 MouthCalibration 预计算 ring_w_blur
rng = np.random.default_rng(7)
img = rng.uniform(0, 255, (192, 192)).astype(np.float32)
fast = vis.gaussian_blur_separable(img, 16.0)
rad = max(1, int(round(16.0 * 2.5)))
xs = np.arange(-rad, rad + 1, dtype=np.float32)
k = np.exp(-0.5 * (xs / 16.0) ** 2); k /= np.sum(k)
pad_x = np.pad(img, ((0, 0), (rad, rad)), mode="edge")
tmp = sum(float(w) * pad_x[:, i:i + 192] for i, w in enumerate(k))
pad_y = np.pad(tmp, ((rad, rad), (0, 0)), mode="edge")
ref = sum(float(w) * pad_y[i:i + 192, :] for i, w in enumerate(k))
assert float(np.max(np.abs(fast - ref))) < 1e-4

# 2) 验证双阶段 corpus 缓存：同人连跑 3 次仅解码/检测 1 次，换人时逐帧重跑同人门禁与无缓存完全一致
with tempfile.TemporaryDirectory() as td:
    corpus_file = Path(td) / "corpus.mp4"
    corpus_file.write_bytes(b"fake-corpus-v1")
    ref_file = Path(td) / "ref.png"
    ref_file.write_bytes(b"fake-ref")

    # 构造 20 帧带固定人脸纹理图案（上半脸清晰结构，便于稳定 NCC）
    H, W = 160, 160
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    face_a = np.zeros((H, W, 3), dtype=np.uint8)
    face_a[..., 0] = np.clip(150 + 40 * np.sin(xx / 7.0) * np.cos(yy / 6.0), 0, 255).astype(np.uint8)
    face_a[..., 1] = np.clip(125 + 30 * np.cos((xx + yy) / 9.0), 0, 255).astype(np.uint8)
    face_a[..., 2] = np.clip(110 + 25 * np.sin((xx - yy) / 8.0), 0, 255).astype(np.uint8)
    frames = [face_a.copy() for _ in range(20)]

    iter_calls = 0
    def fake_iter(path, start_frame=0, max_frames=None):
        global iter_calls
        iter_calls += 1
        end = len(frames) if max_frames is None else min(len(frames), start_frame + max_frames)
        for i, fr in enumerate(frames[start_frame:end]):
            yield i, fr

    vis.probe_video_stream_meta = lambda p: (24.0, W, H, len(frames))
    vis.iter_video_frames = fake_iter

    det_calls = 0
    class StubDetector:
        active = True
        model_sha256 = "stub-sha"
        score_threshold = 0.62
        nms_threshold = 0.30
        def detect(self, rgb):
            global det_calls
            det_calls += 1
            return [vis.FaceDetection(
                box=(30.0, 20.0, 100.0, 120.0),
                left_eye=(60.0, 62.0), right_eye=(100.0, 62.0),
                nose_tip=(80.0, 86.0), mouth_left=(65.0, 112.0), mouth_right=(95.0, 112.0),
                iod=40.0, roll_deg=0.0, yaw_ratio=0.05, score=0.95,
            )]

    det = StubDetector()
    session = sync["LipSession"]()

    # 同人模板
    ref_same = vis.extract_reference_upper_face(str(ref_file), det)[0]
    assert ref_same is not None
    # 核实 session.reference_upper_face 命中缓存不重复解码
    iter_calls = det_calls = 0
    r_a = session.reference_upper_face(str(ref_file), det)
    r_b = session.reference_upper_face(str(ref_file), det)
    assert r_a[2] == "OK" and r_b[2] == "OK"
    assert iter_calls == 1 and det_calls == 1

    # 3 次调用同语料同人：仅第一次扫 Pass1+Pass2（iter=2），后两次 0 解码 0 检测
    iter_calls = det_calls = 0
    t1, c1, _, _, _, _ = vis.track_face_stream(str(corpus_file), det, reference_upper_y=ref_same, detect_stride=2, session_cache=session.corpus_track_cache)
    first_iter, first_det = iter_calls, det_calls
    assert first_iter == 2 and first_det > 0
    t2, c2, _, _, _, _ = vis.track_face_stream(str(corpus_file), det, reference_upper_y=ref_same, detect_stride=2, session_cache=session.corpus_track_cache)
    t3, c3, _, _, _, _ = vis.track_face_stream(str(corpus_file), det, reference_upper_y=ref_same, detect_stride=2, session_cache=session.corpus_track_cache)
    assert iter_calls == first_iter and det_calls == first_det
    assert [tr.status for tr in t1] == [tr.status for tr in t2] == [tr.status for tr in t3]
    assert all(tr.status == "tracked" for tr in t1)

    # 换用完全无关的他人模板：在缓存命中下仍必须逐帧重算 id_ncc 拦截为 identity_mismatch，并与无缓存完全一致
    ref_other = -ref_same
    t_cached_other, c_cached_other, _, _, _, _ = vis.track_face_stream(
        str(corpus_file), det, reference_upper_y=ref_other, detect_stride=2, session_cache=session.corpus_track_cache,
    )
    assert iter_calls == first_iter and det_calls == first_det
    t_uncached_other, c_uncached_other, _, _, _, _ = vis.track_face_stream(
        str(corpus_file), det, reference_upper_y=ref_other, detect_stride=2, session_cache=None,
    )
    assert [tr.status for tr in t_cached_other] == [tr.status for tr in t_uncached_other]
    assert all(tr.status == "identity_mismatch" for tr in t_cached_other)
    assert all(x is None for x in c_cached_other)

    # 语料口形库缓存：连续构建同有效帧集只标定一次
    orig_cal = vis.calibrate_canonical_mouth
    cal_calls = 0
    def counted_cal(*a, **kw):
        global cal_calls
        cal_calls += 1
        return orig_cal(*a, **kw)
    vis.calibrate_canonical_mouth = counted_cal
    p2k = session.corpus_track_cache["last_pass2_key"]
    valid_ids = [tr.frame_idx for tr in t1 if tr.status == "tracked"]
    b1 = session.build_corpus_mouth_bank(p2k, valid_ids, t1, c1)
    b2 = session.build_corpus_mouth_bank(p2k, valid_ids, t2, c2)
    assert cal_calls == 1 and b1[0] is b2[0] and b1[0].ring_w_blur is not None
    assert len(session.corpus_track_cache["pass2"]) == 1
    assert len(session.corpus_mouth_cache) == 1

    # 切换到语料 B 进入 Pass2 时，语料 A 的 pass2 与 corpus_mouth_cache 必须在开始解码 B 的 Pass2 前已同步清空，杜绝双份标准脸驻留
    corpus_b = Path(td) / "corpus_b.mp4"
    corpus_b.write_bytes(b"fake-corpus-b")
    pass_seen_for_b = 0
    observed_during_b_pass2 = []
    def tracked_iter(path, start_frame=0, max_frames=None):
        global pass_seen_for_b
        if str(path) == str(corpus_b):
            pass_seen_for_b += 1
            if pass_seen_for_b == 2:
                observed_during_b_pass2.append((len(session.corpus_track_cache["pass2"]), len(session.corpus_mouth_cache)))
        end = len(frames) if max_frames is None else min(len(frames), start_frame + max_frames)
        for i, fr in enumerate(frames[start_frame:end]):
            yield i, fr
    vis.iter_video_frames = tracked_iter
    tb, cb, _, _, _, _ = vis.track_face_stream(
        str(corpus_b), det, reference_upper_y=ref_same, detect_stride=2, session_cache=session.corpus_track_cache,
    )
    assert observed_during_b_pass2 == [(0, 0)], f"切换语料 B 进入 Pass2 前必须同步清空旧标准脸与口形库，实测={observed_during_b_pass2}"
    assert len(session.corpus_track_cache["pass2"]) == 1
    assert len(session.corpus_mouth_cache) == 0
    tb_other_cached, _, _, _, _, _ = vis.track_face_stream(
        str(corpus_b), det, reference_upper_y=ref_other, detect_stride=2, session_cache=session.corpus_track_cache,
    )
    tb_other_uncached, _, _, _, _, _ = vis.track_face_stream(
        str(corpus_b), det, reference_upper_y=ref_other, detect_stride=2, session_cache=None,
    )
    assert [tr.status for tr in tb_other_cached] == [tr.status for tr in tb_other_uncached]
    assert all(tr.status == "identity_mismatch" for tr in tb_other_cached)

    # 缺失音频文件不抛 OSError，保守返回 None, 0
    phon.decode_audio_mono_16k = lambda *a, **kw: np.zeros(0, dtype=np.float32)
    assert session.audio(str(Path(td) / "missing.wav"), 0, 1, 24, 24, None, None, 1, "ffmpeg", ("c", None)) == (None, 0)
`], { env: { ...process.env, LIP_SCRIPT: resolveLipScriptPath() } });
});

test("RenderEffects 受控磁盘缓存零堆缓冲、硬链接跨版独立、SHA-256 防篡改，兼容 Whisper v3 与显式 Python", async t => {
  const root = await workspace(t);
  const cacheRoot = path.join(root, ".effects-cache");
  const d1 = path.join(root, "a1");
  const d2 = path.join(root, "a2");
  const d3 = path.join(root, "a3");
  const modelDir = path.join(root, "whisper-v3");
  await Promise.all([mkdir(d1), mkdir(d2), mkdir(d3), mkdir(modelDir)]);

  // Whisper v3 使用 vocabulary.json（无 vocabulary.txt）+ 显式 FRAME_LIP_PYTHON 时均应产出有效口型键。
  const prevModel = process.env.FRAME_ASR_MODEL_DIR;
  const prevPy = process.env.FRAME_LIP_PYTHON;
  t.after(() => {
    if (prevModel === undefined) delete process.env.FRAME_ASR_MODEL_DIR;
    else process.env.FRAME_ASR_MODEL_DIR = prevModel;
    if (prevPy === undefined) delete process.env.FRAME_LIP_PYTHON;
    else process.env.FRAME_LIP_PYTHON = prevPy;
  });
  process.env.FRAME_ASR_MODEL_DIR = modelDir;
  process.env.FRAME_LIP_PYTHON = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
  for (const f of ["config.json", "model.bin", "tokenizer.json", "vocabulary.json"]) {
    await writeFile(path.join(modelDir, f), "v3");
  }

  const ov1 = path.join(d1, "lip-seg-0-overlay.mov");
  const rpt1 = path.join(d1, "lip-seg-0-report.json");
  await writeFile(ov1, "disk-encoded-overlay-bytes");
  await writeFile(rpt1, JSON.stringify({ overlay_file: ov1, warnings: ["轻微遮挡"] }));
  const coldLip: LipSyncOverlayResult = {
    overlayFile: ov1, reportFile: rpt1, audit: { overlay_file: ov1, warnings: ["轻微遮挡"] },
    applied: true, status: "partial_fallback",
    segmentIndex: 0, startFrame: 24, endFrame: 48, activeFrames: 24, roiX: 10, roiY: 12, roiW: 40, roiH: 30,
    warnings: ["第 1 段真口型：轻微遮挡"],
    persistedAudit: { segmentIndex: 0, startMs: 1000, endMs: 2000, activeFrames: 20, protectedFrames: 4, status: "partial_fallback" },
  };

  const e1 = new RenderEffects(scope, input, d1, "ffmpeg", { cacheRoot });
  const k1 = e1.key("lip", [0], [rpt1], { activeFrames: 24 });
  assert.ok(k1);
  await e1.prepare(undefined, k1, async () => coldLip, assert.fail);
  const saved1 = e1.snapshot.layers.get(k1)!;
  assert.equal(saved1.mov, undefined);
  assert.ok(saved1.movFile && existsSync(saved1.movFile));

  // v1 -> v2 平移重定位（segmentIndex 0 -> 2，时间线帧偏移），并删除 v1 目录后 v2 -> v3 仍完整命中。
  const recent = new Map([[e1.snapshot.runId, e1.snapshot]]);
  const e2 = new RenderEffects(child, input, d2, "ffmpeg", { cacheRoot });
  let hits = 0;
  const warm2 = await e2.prepare(recent, k1, async (): Promise<LipSyncOverlayResult> => assert.fail(), () => hits++, undefined, {
    overlayFile: path.join(d2, "lip-seg-2-overlay.mov"),
    reportFile: path.join(d2, "lip-seg-2-report.json"),
    relocate: cached => ({
      ...cached,
      segmentIndex: 2, startFrame: 72, endFrame: 96,
      warnings: ["第 3 段真口型：轻微遮挡"],
      persistedAudit: { ...cached.persistedAudit, segmentIndex: 2, startMs: 3000, endMs: 4000 },
    }),
  });
  assert.equal(hits, 1);
  assert.equal(warm2.segmentIndex, 2);
  assert.equal(warm2.startFrame, 72);
  assert.equal(warm2.overlayFile, path.join(d2, "lip-seg-2-overlay.mov"));
  assert.equal(await readFile(warm2.overlayFile!, "utf8"), "disk-encoded-overlay-bytes");
  assert.equal(JSON.parse(await readFile(warm2.reportFile, "utf8")).overlay_file, warm2.overlayFile);

  await disposeEffectSnapshot(e1.snapshot);
  assert.equal(existsSync(e1.snapshot.cacheDir!), false);

  const v3Scope = { ...scope, id: "v3", remix_of_run_id: child.id };
  const e3 = new RenderEffects(v3Scope, input, d3, "ffmpeg", { cacheRoot });
  const warm3 = await e3.prepare(e2.snapshot, k1, async (): Promise<LipSyncOverlayResult> => assert.fail(), () => hits++, undefined, {
    overlayFile: path.join(d3, "lip-seg-1-overlay.mov"),
    reportFile: path.join(d3, "lip-seg-1-report.json"),
  });
  assert.equal(hits, 2);
  assert.equal(await readFile(warm3.overlayFile!, "utf8"), "disk-encoded-overlay-bytes");

  // 篡改磁盘缓存 .mov 或 .json 均必须被 SHA-256 拦截并自动回退冷计算，不调用 onHit。
  const cachedMov3 = e3.snapshot.layers.get(k1)!.movFile!;
  await writeFile(cachedMov3, "tampered-corrupt-bytes");
  const d4 = path.join(root, "a4");
  await mkdir(d4);
  const e4 = new RenderEffects({ ...scope, id: "v4", remix_of_run_id: "v3" }, input, d4, "ffmpeg", { cacheRoot });
  let coldCalled = 0;
  const ov4 = path.join(d4, "fresh.mov");
  const rpt4 = path.join(d4, "fresh.json");
  await writeFile(ov4, "recomputed");
  await writeFile(rpt4, JSON.stringify({ overlay_file: ov4 }));
  const recomputed = await e4.prepare(e3.snapshot, k1, async () => {
    coldCalled++;
    return { ...coldLip, overlayFile: ov4, reportFile: rpt4 };
  }, assert.fail);
  assert.equal(coldCalled, 1);
  assert.equal(await readFile(recomputed.overlayFile!, "utf8"), "recomputed");

  const cachedRpt4 = e4.snapshot.layers.get(k1)!.reportFile!;
  await writeFile(cachedRpt4, JSON.stringify({ overlay_file: ov4, tampered: true }));
  const d5 = path.join(root, "a5");
  await mkdir(d5);
  const e5 = new RenderEffects({ ...scope, id: "v5", remix_of_run_id: "v4" }, input, d5, "ffmpeg", { cacheRoot });
  const ov5 = path.join(d5, "fresh5.mov");
  const rpt5 = path.join(d5, "fresh5.json");
  await writeFile(ov5, "recomputed-after-json-tamper");
  await writeFile(rpt5, JSON.stringify({ overlay_file: ov5 }));
  const recomputed5 = await e5.prepare(e4.snapshot, k1, async () => {
    coldCalled++;
    return { ...coldLip, overlayFile: ov5, reportFile: rpt5 };
  }, assert.fail);
  assert.equal(coldCalled, 2);
  assert.equal(await readFile(recomputed5.overlayFile!, "utf8"), "recomputed-after-json-tamper");

  // RenderEffectPool 保留最近 3 版：v1 -> v2 -> v3 后退回以 v1 为父版改 v4 仍命中 v1，提交 v4 后淘汰最老 v1。
  await e4.discard();
  await e5.discard();
  await disposeEffectSnapshot(e2.snapshot);
  await disposeEffectSnapshot(e3.snapshot);
  const pool = new RenderEffectPool(3);
  const pd = async (name: string) => { const p = path.join(root, name); await mkdir(p); return p; };
  const p1Dir = await pd("p1");
  const p1 = new RenderEffects({ ...scope, id: "p1", remix_of_run_id: null }, input, p1Dir, "ffmpeg", { cacheRoot });
  await p1.prepare(pool.snapshots, k1, async () => coldLip, assert.fail);
  await pool.commit(p1.snapshot);
  const p2 = new RenderEffects({ ...scope, id: "p2", remix_of_run_id: "p1" }, input, await pd("p2"), "ffmpeg", { cacheRoot });
  await p2.prepare(pool.snapshots, k1, async (): Promise<LipSyncOverlayResult> => assert.fail(), () => hits++);
  await pool.commit(p2.snapshot);
  const p3 = new RenderEffects({ ...scope, id: "p3", remix_of_run_id: "p2" }, input, await pd("p3"), "ffmpeg", { cacheRoot });
  await p3.prepare(pool.snapshots, k1, async (): Promise<LipSyncOverlayResult> => assert.fail(), () => hits++);
  await pool.commit(p3.snapshot);
  assert.deepEqual([...pool.snapshots.keys()], ["p1", "p2", "p3"]);
  // 回退以 p1 为父版制作 p4，命中 p1 并在提交 p4 后淘汰最老 p1，p4 磁盘硬链接依然独立完整。
  const p4 = new RenderEffects({ ...scope, id: "p4", remix_of_run_id: "p1" }, input, await pd("p4"), "ffmpeg", { cacheRoot });
  await p4.prepare(pool.snapshots, k1, async (): Promise<LipSyncOverlayResult> => assert.fail(), () => hits++);
  await pool.commit(p4.snapshot);
  assert.deepEqual([...pool.snapshots.keys()], ["p2", "p3", "p4"]);
  assert.equal(existsSync(p1.snapshot.cacheDir!), false);
  assert.equal(existsSync(p4.snapshot.layers.get(k1)!.movFile!), true);
  await pool.clear();
  assert.equal((await readdir(cacheRoot)).length, 0);

  // 损坏的 ASR 目录（缺少 model.bin）必须返回 null 禁止缓存。
  await rm(path.join(modelDir, "model.bin"));
  assert.equal(e2.key("lip", [0], [rpt1], { activeFrames: 24 }), null);
});

test("LocalRenderPort 端到端：局改缩短首镜导致后镜贴片平移时命中 trackReuse 且成片逐帧一致，close() 清理磁盘缓存", async t => {
  const dir = await workspace(t);
  const runtime = await buildLocalRuntime(dir);
  let closed = false;
  const closeRuntime = async () => {
    if (closed) return;
    closed = true;
    await runtime.close();
  };
  t.after(closeRuntime);

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-25T10:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "s27-b-e2e", title: "平移复用" }).conversation.id;
  const convScope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, convScope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id=?")
    .get(conversationId) as { requestId: string; messageId: string };

  const vidFile = path.join(dir, "clip.mp4");
  const patchFile = path.join(dir, "badge.png");
  await promisify(execFile)("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=24:duration=3,format=yuv420p",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", vidFile,
  ]);
  await promisify(execFile)("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=c=green:s=64x64", "-frames:v", "1", patchFile,
  ]);

  const seedArtifact = async (id: string, file: string, kind: "video" | "image", mimeType: "video/mp4" | "image/png", durationMs: number | null) => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
      .run(id, conversationId, ownerId, workId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const rev = insertRevision(db, now, getArtifactRow(db, ownerId, id)!, null, {
      title: id, kind, content: { format: "media", blobId: blob.id, mimeType, durationMs },
    }, null, "user_upload");
    return { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest };
  };
  const vidRef = await seedArtifact("vid", vidFile, "video", "video/mp4", 3000);
  const badgeRef = await seedArtifact("badge", patchFile, "image", "image/png", null);

  const timings: Array<Record<string, number>> = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("mixed_render_timing")) {
      timings.push(JSON.parse(args[0]).elapsedMs);
    }
    origInfo(...args);
  };
  t.after(() => { console.info = origInfo; });

  const renderCut = async (firstMs: number, remixOf?: string, existingTarget?: ReviewTarget) => {
    const params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
      format: "mp4", assembly: "mixed_concat", width: 640, height: 360, fps: 24,
      segmentIds: ["s1", "s2"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: firstMs, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1000, originalGain: 0 },
      ],
      visualPatches: [{
        kind: "image_patch", inputSlot: 2,
        startMs: firstMs, endMs: firstMs + 1000,
        trackRegion: true, opacity: 1, feather: 0,
        keyframes: [{ timeMs: firstMs + 500, x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
      }],
    };
    const sources = [vidRef, vidRef, badgeRef];
    const intent: ToolRenderProject = {
      workId, title: "平移复用", scope: "局改", purpose: "draft",
      inputSources: sources, reviewInputs: [],
      operations: [{
        operationId: "cut", outputSlot: "video",
        inputs: sources, parameters: params, target: existingTarget ?? finalVideoTarget(),
      }],
    };
    const probes = await probeRenderInputs(db, production.blobs, convScope, intent);
    const { run } = production.admitLocalRender(ownerId, conversationId, request, intent, probes, remixOf);
    for (let n = 0; n < 10 && service.getRun(ownerId, run.id).state !== "succeeded"; n++) {
      await runtime.worker!.pollOnce();
    }
    assert.equal(service.getRun(ownerId, run.id).state, "succeeded");
    return run.id;
  };

  // 预先制造上次进程异常退出残留的孤儿缓存目录，验证 LocalRenderPort 冷启首次渲染前自动清理。
  const cacheDir = path.join(dir, "media-work", ".effects-cache");
  const orphanDir = path.join(cacheDir, "run-orphan-crashed");
  await mkdir(orphanDir, { recursive: true });
  await writeFile(path.join(orphanDir, "stale.mov"), "stale");

  const run1 = await renderCut(1000);
  assert.ok(timings.length >= 1);
  assert.ok("track.0.encode" in timings[0]!);
  assert.equal(existsSync(orphanDir), false, "冷启必须清理历史残留孤儿目录");
  assert.equal(existsSync(path.join(cacheDir, run1)), true);
  const frozenTarget = (snapshotFor(db, runRow(db, run1)).spec.operations[0] as LocalRenderOperation).target;
  const sameTarget: ReviewTarget = {
    group: { mode: "existing", groupId: frozenTarget.groupId },
    item: { mode: "existing", itemId: frozenTarget.itemId },
  };

  // v1 -> v2 (首镜 750ms) -> v3 (首镜 500ms) -> 回退以 v1 为父版改 v4 (首镜 875ms) -> v5 (首镜 625ms)，
  // 默认池容量为 4：提交 v4 时 v1 仍在池中，提交第 5 版 v5 后才淘汰最老 v1，全部命中平移复用。
  const run2 = await renderCut(750, run1, sameTarget);
  assert.equal(timings.length, 2);
  assert.ok("trackReuse.0" in timings[1]!, `预期 v2 命中 trackReuse.0，实际计时：${JSON.stringify(timings[1])}`);
  assert.equal("track.0.encode" in timings[1]!, false);

  const run3 = await renderCut(500, run2, sameTarget);
  assert.equal(timings.length, 3);
  assert.ok("trackReuse.0" in timings[2]!, `预期 v3 命中 trackReuse.0，实际计时：${JSON.stringify(timings[2])}`);
  assert.equal(existsSync(path.join(cacheDir, run1)), true, "保留 4 版时 v1 尚未淘汰");

  const run4 = await renderCut(875, run1, sameTarget);
  assert.equal(timings.length, 4);
  assert.ok("trackReuse.0" in timings[3]!, `预期回退基于 v1 的 v4 命中 trackReuse.0，实际计时：${JSON.stringify(timings[3])}`);
  assert.equal("track.0.encode" in timings[3]!, false);
  assert.equal(existsSync(path.join(cacheDir, run1)), true, "默认容量为 4 时提交第 4 版 v1 仍在缓存池");
  assert.equal(existsSync(path.join(cacheDir, run2)), true);
  assert.equal(existsSync(path.join(cacheDir, run3)), true);
  assert.equal(existsSync(path.join(cacheDir, run4)), true);

  const run5 = await renderCut(625, run4, sameTarget);
  assert.equal(timings.length, 5);
  assert.ok("trackReuse.0" in timings[4]!, `预期 v5 命中 trackReuse.0，实际计时：${JSON.stringify(timings[4])}`);
  assert.equal("track.0.encode" in timings[4]!, false);
  assert.equal(existsSync(path.join(cacheDir, run1)), false, "提交第 5 版后应淘汰最老的 v1 缓存目录");
  assert.equal(existsSync(path.join(cacheDir, run2)), true);
  assert.equal(existsSync(path.join(cacheDir, run3)), true);
  assert.equal(existsSync(path.join(cacheDir, run4)), true);
  assert.equal(existsSync(path.join(cacheDir, run5)), true);

  // 失败/取消渲染尝试不能在 .effects-cache 留下该 runId 的残留目录，也不能污染已有 4 版缓存。
  const failIntent: ToolRenderProject = {
    workId, title: "失败清理", scope: "局改", purpose: "draft",
    inputSources: [vidRef, vidRef, badgeRef], reviewInputs: [],
    operations: [{
      operationId: "cut", outputSlot: "video",
      inputs: [vidRef, vidRef, badgeRef],
      parameters: {
        format: "mp4", assembly: "mixed_concat", width: 640, height: 360, fps: 24,
        segmentIds: ["s1", "s2"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 875, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1000, originalGain: 0 },
        ],
        visualPatches: [
          {
            kind: "image_patch", inputSlot: 2,
            startMs: 875, endMs: 1875,
            trackRegion: true, opacity: 1, feather: 0,
            keyframes: [{ timeMs: 1375, x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
          },
          // 首贴片先命中并落盘 .effects-cache/<failRun.id>，随后次贴片因实际 64x64 图裁出 1x1px (<4px) 在运行期失败并触发 effects.discard() 清理。
          {
            kind: "image_patch", inputSlot: 2,
            startMs: 875, endMs: 1875,
            sourceCrop: { x: 0, y: 0, width: 0.02, height: 0.02 },
            keyframes: [{ timeMs: 1375, x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
          },
        ],
      },
      target: sameTarget,
    }],
  };
  const failProbes = await probeRenderInputs(db, production.blobs, convScope, failIntent);
  const { run: failRun } = production.admitLocalRender(ownerId, conversationId, request, failIntent, failProbes, run5);
  for (let n = 0; n < 10 && !["failed", "cancelled", "succeeded"].includes(service.getRun(ownerId, failRun.id).state); n++) {
    await runtime.worker!.pollOnce();
  }
  assert.equal(service.getRun(ownerId, failRun.id).state, "failed");
  assert.equal(existsSync(path.join(cacheDir, failRun.id)), false, "失败尝试不得遗留 .effects-cache/<runId>");
  assert.equal(existsSync(path.join(cacheDir, run2)), true);
  assert.equal(existsSync(path.join(cacheDir, run3)), true);
  assert.equal(existsSync(path.join(cacheDir, run4)), true);
  assert.equal(existsSync(path.join(cacheDir, run5)), true);

  // 验证 v4 成片在第二镜中点（875 + 500 = 1375ms，第 33 帧）绿色贴片贴在正确新位置，且第一镜中点（第 10 帧）无污染。
  const final4 = resolveRunFinalOutput(db, runRow(db, run4));
  assert.ok(final4.receiptVerified && final4.attemptOutput?.digest);
  const outMp4 = production.blobs.filePath(final4.attemptOutput.digest);
  const sampleCenterRgb = (frameIdx: number) => {
    const raw = execFileSync("ffmpeg", [
      "-v", "error", "-i", outMp4, "-vf", `select=eq(n\\,${frameIdx}),crop=2:2:320:180,scale=1:1`,
      "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]);
    return [raw[0]!, raw[1]!, raw[2]!] as const;
  };
  const [r1, g1, b1] = sampleCenterRgb(10);
  const [r2, g2, b2] = sampleCenterRgb(33);
  assert.ok(g2 > r2 + 80 && g2 > b2 + 80, `第二镜贴片中心应为绿色，实测 RGB=(${r2},${g2},${b2})`);
  assert.ok(!(g1 > r1 + 80 && g1 > b1 + 80), `首镜非贴片区不应被贴片污染，实测 RGB=(${r1},${g1},${b1})`);

  await closeRuntime();
  assert.equal(existsSync(path.join(cacheDir, run2)), false);
  assert.equal(existsSync(path.join(cacheDir, run3)), false);
  assert.equal(existsSync(path.join(cacheDir, run4)), false);
  assert.equal(existsSync(path.join(cacheDir, run5)), false);
});
