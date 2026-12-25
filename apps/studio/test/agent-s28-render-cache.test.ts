import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { resolveAudioMixConfig } from "../src/server/agent/finishing-rhythm.js";
import {
  planMixedConcatLipDirectives,
  sanitizeNaturalRestRanges,
  type LipSyncDirective,
} from "../src/server/agent/lip-contract.js";
import { inspectDecodedFinalCut } from "../src/server/agent/qc/delivery-qc.js";
import { verifiedCoverage } from "../src/server/agent/qc/effect-verification.js";
import {
  LipEngineSession,
  probeLipSyncSpeakerBroll,
} from "../src/server/agent/lip-sync.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  DEFAULT_EFFECT_POOL_MAX_SNAPSHOTS,
  RenderEffectPool,
  RenderEffects,
} from "../src/server/agent/local-render-effects.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import {
  cleanOrphanStageCacheRoot,
  DEFAULT_STAGE_CACHE_MAX_SNAPSHOTS_PER_SCOPE,
  disposeStageChunkSnapshot,
  renderMixedVideoStageChunks,
  reserveMixedStageDiskSpace,
  StageChunkCachePool,
} from "../src/server/agent/mixed-stage-render.js";
import {
  attemptOutput,
  attemptsFor,
  resolveRunFinalOutput,
  runRow,
  snapshotFor,
} from "../src/server/agent/production-store.js";
import { newAgentId } from "../src/server/agent/util.js";
import type {
  InputRef,
  LocalRenderOperation,
  RenderParameters,
  ReviewTarget,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const NOW = "2026-12-25T16:00:00.000Z";

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeVideo(
  outFile: string,
  bands: ReadonlyArray<{ color: string; durationSec: number }>,
  options: { fps?: number; size?: string; withAudioFreqs?: readonly number[] } = {},
): Promise<void> {
  const fps = options.fps ?? 24;
  const size = options.size ?? "640x360";
  const inputs: string[] = [];
  const vLabels: string[] = [];
  const aLabels: string[] = [];
  let idx = 0;
  for (const [b, band] of bands.entries()) {
    inputs.push("-f", "lavfi", "-i", `color=c=${band.color}:s=${size}:r=${fps}:d=${band.durationSec.toFixed(3)}`);
    vLabels.push(`[${idx}:v]`);
    idx += 1;
    if (options.withAudioFreqs) {
      const freq = options.withAudioFreqs[b] ?? 440;
      inputs.push("-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${band.durationSec.toFixed(3)}`);
      aLabels.push(`[${idx}:a]`);
      idx += 1;
    }
  }
  const vFilter = `${vLabels.join("")}concat=n=${bands.length}:v=1:a=0[vout]`;
  const aFilter = options.withAudioFreqs ? `;${aLabels.join("")}concat=n=${bands.length}:v=0:a=1[aout]` : "";
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    ...inputs,
    "-filter_complex", `${vFilter}${aFilter}`,
    "-map", "[vout]",
    ...(options.withAudioFreqs ? ["-map", "[aout]"] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ...(options.withAudioFreqs ? ["-c:a", "aac", "-ar", "48000", "-ac", "2"] : []),
    outFile,
  ]);
}

async function makePng(outFile: string, color: string, size = "128x128"): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=0.1`,
    "-frames:v", "1", outFile,
  ]);
}

async function makeWav(outFile: string, freqHz: number, durationSec: number): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec.toFixed(3)}`,
    "-ac", "2", "-ar", "48000", outFile,
  ]);
}

async function createRecordingFfmpegWrapper(dir: string, logFile: string): Promise<string> {
  const realFfmpeg = (await runExec("which", ["ffmpeg"])).stdout.trim();
  const wrapperPath = path.join(dir, "record-ffmpeg.mjs");
  const script = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const isStageOrFinal = (args.includes("-filter_complex") && args.includes("libx264"))
  || (args.includes("-f") && args.includes("concat") && (args.includes("libx264") || args.includes("copy")));
const res = spawnSync(${JSON.stringify(realFfmpeg)}, args, { stdio: "inherit" });
if (isStageOrFinal) {
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: args, status: res.status ?? 1 }) + "\\n");
}
process.exit(res.status ?? 1);
`;
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

/**
 * 构造可记录调用轨迹的伪 Python 引擎可执行包装器（通过 FRAME_LIP_PYTHON 注入，保持 FRAME_LIP_SCRIPT 为空）：
 * - 支持 --session 协议、--probe-speaker-only 与完整口型合成（产出真实可解码的 RGBA PNG-in-MOV overlay）；
 * - 按控制配置决定各源视频的 probe 响应（B-roll 跳过 / 说话人放行 / DETECTOR_UNAVAILABLE / 退出非零）。
 */
async function createStubLipPythonWrapper(
  dir: string,
  configFile: string,
  logFile: string,
): Promise<string> {
  const realPython = (await runExec("which", ["python3"])).stdout.trim();
  const wrapperPath = path.join(dir, "stub-lip-python.py");
  const script = `#!${realPython}
import json, os, subprocess, sys
from pathlib import Path

CFG_PATH = ${JSON.stringify(configFile)}
LOG_PATH = ${JSON.stringify(logFile)}

def load_cfg():
    return json.loads(Path(CFG_PATH).read_text("utf-8"))

def append_log(entry):
    with open(LOG_PATH, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, ensure_ascii=False) + "\\n")

def parse_kv(argv):
    out = {}
    flags = set()
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok == "--probe-speaker-only":
            flags.add("probe")
            i += 1
        elif tok.startswith("--") and i + 1 < len(argv) and not argv[i + 1].startswith("--"):
            out[tok] = argv[i + 1]
            i += 2
        else:
            i += 1
    return flags, out

def probe_frame_count(target_video):
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
         "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", target_video],
        text=True,
    ).strip()
    return max(1, int(out.splitlines()[0]))

def handle_request(req_argv):
    cfg = load_cfg()
    flags, kv = parse_kv(req_argv)
    if "probe" in flags:
        target = kv.get("--target-video", "")
        append_log({
            "kind": "probe",
            "targetVideo": target,
            "sourceStartMs": kv.get("--source-start-ms"),
            "sourceDurationMs": kv.get("--source-duration-ms"),
            "threads": kv.get("--threads"),
            "ffmpeg": kv.get("--ffmpeg"),
        })
        mode = cfg.get("probeMode", "map")
        if mode == "unsupported":
            sys.stderr.write("error: unrecognized arguments: --probe-speaker-only\\n")
            sys.stderr.flush()
            sys.exit(2)
        if mode == "detector_unavailable":
            return {
                "probe_only": True,
                "has_face": False,
                "face_frames": 0,
                "sampled_frames": 0,
                "is_non_speaker_broll": True,
                "reason_code": "DETECTOR_UNAVAILABLE",
            }
        if mode == "crash":
            sys.stderr.write("simulated probe crash\\n")
            sys.stderr.flush()
            sys.exit(1)
        broll_targets = set(cfg.get("brollTargets", []))
        is_broll = target in broll_targets
        return {
            "probe_only": True,
            "has_face": not is_broll,
            "face_frames": 0 if is_broll else 3,
            "sampled_frames": 3,
            "is_non_speaker_broll": is_broll,
            "reason_code": "NON_SPEAKER_BROLL" if is_broll else "SPEAKER_DETECTED",
        }

    target_video = kv["--target-video"]
    corpus_video = kv["--corpus-video"]
    overlay_out = kv["--overlay-out"]
    report_json = kv.get("--report-json")
    ffmpeg = kv.get("--ffmpeg", "ffmpeg")
    append_log({
        "kind": "lip_full",
        "corpusVideo": corpus_video,
        "audioStartMs": kv.get("--audio-start-ms"),
        "audioDurationMs": kv.get("--audio-duration-ms"),
        "corpusCenterMs": kv.get("--corpus-center-ms"),
    })
    total_frames = probe_frame_count(target_video)
    fallback_corpora = set(cfg.get("fallbackCorpora", []))
    if corpus_video in fallback_corpora:
        res = {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "NO_FACE_FALLBACK",
            "reason": "stub 模拟未检测到有效人脸。",
            "frame_stats": {"total": total_frames, "active": 0, "fallback": total_frames},
            "warnings": [],
        }
        if report_json:
            Path(report_json).write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
        return res

    # 生成真实的 RGBA PNG-in-MOV 叠层（32x24 半透明区域），保证主 FFmpeg 合成与 effect-verification 全链路真实验收。
    roi = {"x": 80, "y": 60, "width": 32, "height": 24}
    subprocess.check_call([
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", f"color=c=0x22cc88@0.9:s={roi['width']}x{roi['height']}:r=24",
        "-frames:v", str(total_frames),
        "-c:v", "png", "-compression_level", "1", "-pix_fmt", "rgba",
        "-f", "mov", overlay_out,
    ])
    res = {
        "applied": True,
        "status": "applied",
        "roi": roi,
        "overlay_file": overlay_out,
        "frame_stats": {"total": total_frames, "active": total_frames, "fallback": 0},
        "qc": {"mean_seam_l1": 4.2, "mean_open_voiced_px": 5.1, "mean_open_silent_px": 0.4},
        "warnings": [],
    }
    if report_json:
        Path(report_json).write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
    return res

if "--session" in sys.argv[1:]:
    for req_idx, line in enumerate(sys.stdin):
        line = line.strip()
        if not line:
            continue
        result = handle_request(json.loads(line))
        print(json.dumps({"request": req_idx, "result": result}, ensure_ascii=False), flush=True)
else:
    # 直接命令行模式（去掉 -I <scriptPath>）
    raw = sys.argv[1:]
    if raw and raw[0] == "-I":
        raw = raw[2:]
    result = handle_request(raw)
    print(json.dumps(result, ensure_ascii=False), flush=True)
`;
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function seedMediaArtifact(
  db: import("../src/server/agent/db.js").AgentDatabase,
  blobs: import("../src/server/agent/production-blobs.js").ProductionBlobs,
  ownerId: string,
  convId: string,
  workId: string,
  id: string,
  filePath: string,
  mimeType: "video/mp4" | "audio/wav" | "image/png",
  durationMs: number | null,
): Promise<{
  ref: Extract<InputRef, { kind: "artifact_revision" }>;
  blobId: string;
  blobPath: string;
}> {
  const blob = await blobs.persistFromFileAsync(ownerId, convId, filePath, mimeType, durationMs);
  const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("audio/") ? "audio" : "image";
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,0,?,?,?)`,
  ).run(id, convId, ownerId, workId, id, kind, nextSeq(db, "artifacts", convId), NOW, NOW);
  const rev = insertRevision(
    db,
    NOW,
    getArtifactRow(db, ownerId, id)!,
    null,
    { title: id, kind, content: { format: "media", blobId: blob.id, mimeType, durationMs } },
    null,
    "user_upload",
  );
  return {
    ref: { kind: "artifact_revision", artifactId: id, revisionId: rev.id, digest: rev.digest },
    blobId: blob.id,
    blobPath: blobs.filePath(blob.digest),
  };
}

function createActiveRequest(
  db: import("../src/server/agent/db.js").AgentDatabase,
  ownerId: string,
  convId: string,
  text: string,
): { requestId: string; messageId: string } {
  db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(convId);
  const msgId = newAgentId("msg");
  const reqId = newAgentId("req");
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','running', ?, '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
  ).run(msgId, convId, ownerId, reqId, text, nextSeq(db, "messages", convId), NOW, NOW);
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?, ?,'new','running',?,1,?,?)`,
  ).run(reqId, convId, ownerId, newAgentId("cmd"), msgId, text, nextQueueSeq(db, convId), NOW, NOW);
  return { requestId: reqId, messageId: msgId };
}

async function frameMd5s(videoFile: string): Promise<string[]> {
  const { stdout } = await runExec("ffmpeg", [
    "-v", "error", "-i", videoFile, "-map", "0:v:0", "-f", "framemd5", "-",
  ], { maxBuffer: 16 * 1024 * 1024 });
  return stdout
    .split(/\r?\n/)
    .filter(line => line && !line.startsWith("#"))
    .map(line => line.split(",").at(-1)!.trim());
}

/** 解码成片 48kHz 立体声 float32 PCM，并用正交锁相解调提取指定频率包络幅度。 */
async function decodeStereoPcm48k(videoFile: string): Promise<Float32Array> {
  const { stdout } = await runExec("ffmpeg", [
    "-v", "error", "-i", videoFile, "-vn", "-ac", "2", "-ar", "48000", "-f", "f32le", "pipe:1",
  ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  const aligned = Buffer.allocUnsafe(stdout.length);
  stdout.copy(aligned);
  return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
}

function toneAmplitudeAt(pcm: Float32Array, startSec: number, durationSec: number, freqHz: number, channel = 0): number {
  const sr = 48_000;
  const from = Math.max(0, Math.round(startSec * sr));
  const count = Math.max(1, Math.round(durationSec * sr));
  let re = 0;
  let im = 0;
  const omega = (2 * Math.PI * freqHz) / sr;
  for (let i = 0; i < count && (from + i) * 2 + channel < pcm.length; i++) {
    const sample = pcm[(from + i) * 2 + channel]!;
    const angle = omega * (from + i);
    re += sample * Math.cos(angle);
    im += sample * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / count;
}

// ============================================================================
// V3（WP-B 侧）：口型 B-roll 自动豁免预筛契约与 LocalRenderPort 端到端集成
// ============================================================================

test("V3-1: probeLipSyncSpeakerBroll 契约边界——B-roll 跳过、显式 segmentIndices 不豁免、DETECTOR_UNAVAILABLE/失败保守回退与 FRAME_LIP_SCRIPT 旁路", async (t: TestContext) => {
  const dir = await makeTempDir(t, "s28-v3-probe-");
  const vidPath = path.join(dir, "sample.mp4");
  await writeFile(vidPath, "stub-video");

  const seenCallsFile = path.join(dir, "probe-calls.jsonl");
  const stubScript = path.join(dir, "probe-stub.py");
  await writeFile(
    stubScript,
    `import json, os, sys
from pathlib import Path
mode = os.environ.get("TEST_PROBE_MODE", "broll")
def handle(argv):
    with open(${JSON.stringify(seenCallsFile)}, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(argv) + "\\n")
    if mode == "unsupported":
        sys.stderr.write("error: unrecognized arguments: --probe-speaker-only\\n")
        sys.stderr.flush()
        sys.exit(2)
    if mode == "nonzero":
        sys.stderr.write("runtime boom\\n")
        sys.stderr.flush()
        sys.exit(1)
    if mode == "invalid_json":
        return None
    if mode == "detector_unavailable":
        return {"probe_only": True, "has_face": False, "face_frames": 0, "sampled_frames": 0, "is_non_speaker_broll": True, "reason_code": "DETECTOR_UNAVAILABLE"}
    if mode == "speaker":
        return {"probe_only": True, "has_face": True, "face_frames": 3, "sampled_frames": 3, "is_non_speaker_broll": False, "reason_code": "SPEAKER_DETECTED"}
    return {"probe_only": True, "has_face": False, "face_frames": 0, "sampled_frames": 3, "is_non_speaker_broll": True, "reason_code": "NON_SPEAKER_BROLL"}

if sys.argv[1:] == ["--session"]:
    for idx, line in enumerate(sys.stdin):
        res = handle(json.loads(line))
        if res is None:
            print("not-json-garbage", flush=True)
            sys.exit(0)
        print(json.dumps({"request": idx, "result": res}), flush=True)
else:
    res = handle(sys.argv[1:])
    if res is None:
        print("not-json-garbage", flush=True)
    else:
        print(json.dumps(res), flush=True)
`,
    "utf8",
  );

  const baseDirective: LipSyncDirective = {
    segmentIndex: 2,
    inputSlot: 1,
    corpusFilePath: vidPath,
    corpusCenterMs: 2500,
    explicitSegmentTargeted: false,
    sourceStartMs: 1200,
    sourceDurationMs: 2600,
    startFrame: 24,
    endFrame: 86,
    startMs: 1000,
    endMs: 3600,
    activeFrames: 62,
    narrationFilePath: path.join(dir, "nar.wav"),
    narrationSliceStartMs: 1000,
    narrationSliceDurationMs: 2600,
    sourceMessageIds: ["msg-1"],
  };

  const prevMode = process.env.TEST_PROBE_MODE;
  const prevCustomScript = process.env.FRAME_LIP_SCRIPT;
  t.after(() => {
    if (prevMode === undefined) delete process.env.TEST_PROBE_MODE;
    else process.env.TEST_PROBE_MODE = prevMode;
    if (prevCustomScript === undefined) delete process.env.FRAME_LIP_SCRIPT;
    else process.env.FRAME_LIP_SCRIPT = prevCustomScript;
  });

  // 1) 缺省模式命中 NON_SPEAKER_BROLL 且 CLI 参数严格对齐 WP-A 协议
  process.env.TEST_PROBE_MODE = "broll";
  const session = new LipEngineSession();
  t.after(() => session.close(true));
  const brollRes = await probeLipSyncSpeakerBroll({
    directive: baseDirective,
    ffmpegPath: "/usr/bin/ffmpeg",
    threads: 2,
    scriptPath: stubScript,
    session,
  });
  assert.equal(brollRes.probeOnly, true);
  assert.equal(brollRes.hasFace, false);
  assert.equal(brollRes.sampledFrames, 3);
  assert.equal(brollRes.isNonSpeakerBroll, true);
  assert.equal(brollRes.reasonCode, "NON_SPEAKER_BROLL");

  const calls = (await readFile(seenCallsFile, "utf8")).trim().split("\n").map(l => JSON.parse(l) as string[]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    "--probe-speaker-only",
    "--target-video", vidPath,
    "--source-start-ms", "1200",
    "--source-duration-ms", "2600",
    "--threads", "2",
    "--ffmpeg", "/usr/bin/ffmpeg",
  ]);

  // 2) 显式指定 segmentIndices（explicitSegmentTargeted=true）：绝不调用探针、绝不豁免
  const explicitRes = await probeLipSyncSpeakerBroll({
    directive: { ...baseDirective, explicitSegmentTargeted: true },
    ffmpegPath: "/usr/bin/ffmpeg",
    threads: 2,
    scriptPath: stubScript,
    session,
  });
  assert.equal(explicitRes.isNonSpeakerBroll, false);
  assert.equal(explicitRes.reasonCode, "EXPLICIT_SEGMENT_TARGETED");
  const callsAfterExplicit = (await readFile(seenCallsFile, "utf8")).trim().split("\n");
  assert.equal(callsAfterExplicit.length, 1, "显式指定段不得触发 --probe-speaker-only");

  // 3) 说话人命中：不豁免
  process.env.TEST_PROBE_MODE = "speaker";
  await session.close(true);
  const speakerRes = await probeLipSyncSpeakerBroll({
    directive: baseDirective,
    ffmpegPath: "ffmpeg",
    threads: 2,
    scriptPath: stubScript,
    session,
  });
  assert.equal(speakerRes.isNonSpeakerBroll, false);
  assert.equal(speakerRes.hasFace, true);
  assert.equal(speakerRes.faceFrames, 3);

  // 4) DETECTOR_UNAVAILABLE 即使 is_non_speaker_broll=true 也绝不误豁免
  process.env.TEST_PROBE_MODE = "detector_unavailable";
  await session.close(true);
  const unavailRes = await probeLipSyncSpeakerBroll({
    directive: baseDirective,
    ffmpegPath: "ffmpeg",
    threads: 2,
    scriptPath: stubScript,
    session,
  });
  assert.equal(unavailRes.isNonSpeakerBroll, false);
  assert.equal(unavailRes.reasonCode, "DETECTOR_UNAVAILABLE");

  // 5) 不支持参数 / 非零退出 / 非法 JSON 全部保守回退，不抛错、不误豁免
  for (const mode of ["unsupported", "nonzero", "invalid_json"] as const) {
    process.env.TEST_PROBE_MODE = mode;
    await session.close(true);
    const res = await probeLipSyncSpeakerBroll({
      directive: baseDirective,
      ffmpegPath: "ffmpeg",
      threads: 2,
      scriptPath: stubScript,
      session,
    });
    assert.equal(res.isNonSpeakerBroll, false, `mode=${mode} 绝不能静默误豁免`);
    if (mode === "unsupported") {
      assert.equal(res.reasonCode, "PROBE_UNSUPPORTED");
    }
  }

  // 6) 自定义 FRAME_LIP_SCRIPT 环境变量时跳过探针，保守回退
  process.env.FRAME_LIP_SCRIPT = stubScript;
  const customEnvRes = await probeLipSyncSpeakerBroll({
    directive: baseDirective,
    ffmpegPath: "ffmpeg",
    threads: 2,
  });
  assert.equal(customEnvRes.isNonSpeakerBroll, false);
  assert.equal(customEnvRes.reasonCode, "CUSTOM_SCRIPT_SKIPPED");
});

test("V3-2: LocalRenderPort 端到端——缺省模式自动跳过无声与有声 B-roll（0 lipSlice）、显式 segmentIndices 绝不豁免、probe 失败保守回退", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await makeTempDir(t, "s28-v3-render-");
  const stubCfgPath = path.join(dir, "stub-cfg.json");
  const stubLogPath = path.join(dir, "stub-log.jsonl");
  const stubPy = await createStubLipPythonWrapper(dir, stubCfgPath, stubLogPath);

  const prevPy = process.env.FRAME_LIP_PYTHON;
  const prevScript = process.env.FRAME_LIP_SCRIPT;
  const prevOnnx = process.env.FRAME_LIP_FACE_ONNX;
  const prevAsr = process.env.FRAME_ASR_MODEL_DIR;
  delete process.env.FRAME_LIP_SCRIPT;
  delete process.env.FRAME_LIP_FACE_ONNX;
  delete process.env.FRAME_ASR_MODEL_DIR;
  process.env.FRAME_LIP_PYTHON = stubPy;
  t.after(() => {
    if (prevPy === undefined) delete process.env.FRAME_LIP_PYTHON;
    else process.env.FRAME_LIP_PYTHON = prevPy;
    if (prevScript === undefined) delete process.env.FRAME_LIP_SCRIPT;
    else process.env.FRAME_LIP_SCRIPT = prevScript;
    if (prevOnnx === undefined) delete process.env.FRAME_LIP_FACE_ONNX;
    else process.env.FRAME_LIP_FACE_ONNX = prevOnnx;
    if (prevAsr === undefined) delete process.env.FRAME_ASR_MODEL_DIR;
    else process.env.FRAME_ASR_MODEL_DIR = prevAsr;
  });

  const runtime = await buildLocalRuntime(dir);
  t.after(() => runtime.close());
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-v3";
  const convId = service.createConversation(ownerId, { commandId: "conv-v3", title: "V3 B-roll 预筛" }).conversation.id;
  const convScope = { ownerId, conversationId: convId };
  const { workId } = seedConfirmedWork(db, NOW, convScope);

  const speakerFile = path.join(dir, "speaker.mp4");
  const silentBrollFile = path.join(dir, "broll-silent.mp4");
  const ambientBrollFile = path.join(dir, "broll-ambient.mp4");
  const refImgFile = path.join(dir, "ref.png");
  const narFile = path.join(dir, "nar.wav");
  await makeVideo(speakerFile, [{ color: "0x2563eb", durationSec: 2.0 }], { withAudioFreqs: [440] });
  await makeVideo(silentBrollFile, [{ color: "0x16a34a", durationSec: 2.0 }]); // 无音轨
  await makeVideo(ambientBrollFile, [{ color: "0xd97706", durationSec: 2.0 }], { withAudioFreqs: [220] }); // 有环境音轨但无人脸
  await makePng(refImgFile, "0xeeeeee");
  await makeWav(narFile, 520, 3.0);

  const speaker = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "speaker", speakerFile, "video/mp4", 2000);
  const silentBroll = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "broll-silent", silentBrollFile, "video/mp4", 2000);
  const ambientBroll = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "broll-ambient", ambientBrollFile, "video/mp4", 2000);
  const refImg = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "ref-img", refImgFile, "image/png", null);
  const nar = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "nar", narFile, "audio/wav", 3000);

  const timings: Array<Record<string, number>> = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("mixed_render_timing")) {
      timings.push(JSON.parse(args[0]).elapsedMs);
    }
    origInfo(...args);
  };
  t.after(() => { console.info = origInfo; });

  const runMix = async (lipSync: RenderParameters extends never ? never : { enabled: true; identityReference: { artifactId: string; revisionId: string }; segmentIndices?: [number, ...number[]] }) => {
    const req = createActiveRequest(db, ownerId, convId, "请按结构化参数合成并口型同步");
    const inputs = [speaker.ref, silentBroll.ref, ambientBroll.ref, nar.ref];
    const intent: ToolRenderProject = {
      workId,
      title: "V3 测试成片",
      scope: "口型 B-roll 预筛",
      purpose: "draft",
      inputSources: inputs,
      reviewInputs: [],
      operations: [{
        operationId: "cut",
        outputSlot: "video",
        inputs,
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["s0", "s1", "s2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 0 },
            { kind: "video", inputSlot: 2, startMs: 0, durationMs: 1000, originalGain: 0 },
          ],
          narration: { inputSlot: 3, timelineStartMs: 0, gain: 0.9 },
          lipSync,
        },
        target: finalVideoTarget("V3 验收"),
      }],
    };
    const probes = await probeRenderInputs(db, production.blobs, convScope, intent);
    const { run } = production.admitLocalRender(ownerId, convId, req, intent, probes);
    for (let i = 0; i < 20 && !["succeeded", "failed"].includes(service.getRun(ownerId, run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const att = attemptsFor(db, run.id).at(-1)!;
    const qc = parseFinishingQcReceipt(attemptOutput(db, att.id)?.detail);
    return { runId: run.id, qc, timing: timings.at(-1)! };
  };

  // A) 缺省模式（未传 segmentIndices）：段 1 无音轨直跳、段 2 probe 跳过、段 0 正常应用；0 次对 B-roll 的 lipSlice
  await writeFile(stubCfgPath, JSON.stringify({
    probeMode: "map",
    brollTargets: [ambientBroll.blobPath],
    fallbackCorpora: [silentBroll.blobPath, ambientBroll.blobPath],
  }));
  await writeFile(stubLogPath, "");
  const resImplicit = await runMix({
    enabled: true,
    identityReference: { artifactId: refImg.ref.artifactId, revisionId: refImg.ref.revisionId },
  });
  const segsA = resImplicit.qc?.lipSync?.segments ?? [];
  assert.equal(segsA.length, 3);
  assert.equal(segsA[0]?.status, "applied");
  assert.equal(segsA[1]?.status, "skipped");
  assert.equal(segsA[1]?.reasonCode, "NON_SPEAKER_BROLL");
  assert.equal(segsA[2]?.status, "skipped");
  assert.equal(segsA[2]?.reasonCode, "NON_SPEAKER_BROLL");
  assert.equal(segsA[2]?.activeFrames, 0);
  assert.equal(segsA[2]?.protectedFrames, 24);
  assert.equal("lipSlice.1" in resImplicit.timing, false, "无声 B-roll 段 1 不应执行 lipSlice");
  assert.equal("lipSlice.2" in resImplicit.timing, false, "有环境音无脸 B-roll 段 2 经 probe 跳过后不应执行 lipSlice");
  assert.ok("lipProbe.2" in resImplicit.timing, "段 2 应记录 lipProbe.2");
  const logA = (await readFile(stubLogPath, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string; corpusVideo?: string });
  assert.equal(logA.filter(e => e.kind === "lip_full").length, 1, "仅段 0 应走全段口型计算");

  // B) 显式指定 segmentIndices: [0, 1, 2]：绝不豁免 B-roll，0 次 probe，全部 3 段走全段口型引擎并严格审计
  await writeFile(stubLogPath, "");
  const resExplicit = await runMix({
    enabled: true,
    identityReference: { artifactId: refImg.ref.artifactId, revisionId: refImg.ref.revisionId },
    segmentIndices: [0, 1, 2],
  });
  const segsB = resExplicit.qc?.lipSync?.segments ?? [];
  assert.equal(segsB.length, 3);
  assert.equal(segsB[0]?.status, "applied");
  assert.equal(segsB[1]?.status, "fallback_original");
  assert.equal(segsB[2]?.status, "fallback_original");
  assert.equal(segsB.some(s => s.reasonCode === "NON_SPEAKER_BROLL"), false, "显式 segmentIndices 绝不能走 NON_SPEAKER_BROLL 豁免");
  const logB = (await readFile(stubLogPath, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string });
  assert.equal(logB.filter(e => e.kind === "probe").length, 0, "显式 segmentIndices 不应调用 --probe-speaker-only");
  assert.equal(logB.filter(e => e.kind === "lip_full").length, 3, "显式 segmentIndices 3 段全部走引擎");

  // C) probe 失败（DETECTOR_UNAVAILABLE 与不支持退出非零）：保守回退继续执行常规 prepareLipSyncOverlay，绝不误豁免段 2
  for (const failMode of ["detector_unavailable", "unsupported"] as const) {
    await writeFile(stubCfgPath, JSON.stringify({
      probeMode: failMode,
      brollTargets: [ambientBroll.blobPath],
      fallbackCorpora: [ambientBroll.blobPath],
    }));
    await writeFile(stubLogPath, "");
    const resFail = await runMix({
      enabled: true,
      identityReference: { artifactId: refImg.ref.artifactId, revisionId: refImg.ref.revisionId },
    });
    const segsF = resFail.qc?.lipSync?.segments ?? [];
    assert.equal(segsF[0]?.status, "applied", `failMode=${failMode} 段 0 正常应用`);
    assert.equal(segsF[2]?.status, "fallback_original", `failMode=${failMode} 段 2 probe 异常时绝不可静默误豁免为 NON_SPEAKER_BROLL`);
    assert.notEqual(segsF[2]?.reasonCode, "NON_SPEAKER_BROLL");
    assert.ok("lipSlice.2" in resFail.timing, `failMode=${failMode} 必须保守回退执行常规 lipSlice.2`);
  }
});

// ============================================================================
// V4（RenderEffectPool 跨运行复用与安全隔离 + StageChunkCachePool 硬链接复用）
// ============================================================================

test("V4-1: RenderEffectPool 默认容量 4 且同 scope 无 parent 逆序跨运行命中，跨作品/跨会话/改授权 0% 命中", async (t: TestContext) => {
  assert.equal(DEFAULT_EFFECT_POOL_MAX_SNAPSHOTS, 4);
  const root = await makeTempDir(t, "s28-v4-pool-");
  const cacheRoot = path.join(root, ".effects-cache");
  const op: LocalRenderOperation = {
    operationId: "op",
    kind: "render",
    model: null,
    outputSlot: "final",
    inputs: [{ kind: "artifact_revision", artifactId: "a", revisionId: "v", digest: "digest" }],
    parameters: {
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      assembly: "mixed_concat",
      segmentIds: ["s1"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000 }],
    },
    target: { groupId: "g1", itemId: "i1", baseRevisionId: null },
  };
  const input = { operation: op, resolvedInputs: [{ slot: 0, blobId: "blob", digest: "data" }] };
  const baseRun = { owner_id: "u1", conversation_id: "c1", work_id: "w1", remix_of_run_id: null as string | null };

  const pool = new RenderEffectPool(); // 默认 4 份
  const mkDir = async (name: string) => { const d = path.join(root, name); await mkdir(d, { recursive: true }); return d; };
  const d1 = await mkDir("r1");
  const ov = path.join(d1, "lip.mov");
  const rpt = path.join(d1, "lip.json");
  await writeFile(ov, "lip-v1-bytes");
  await writeFile(rpt, JSON.stringify({ overlay_file: ov }));
  const cold = {
    overlayFile: ov,
    reportFile: rpt,
    audit: { overlay_file: ov },
    applied: true,
    status: "applied" as const,
    segmentIndex: 0,
    startFrame: 0,
    endFrame: 24,
    activeFrames: 24,
    roiX: 10,
    roiY: 10,
    roiW: 20,
    roiH: 20,
    warnings: [],
    persistedAudit: { segmentIndex: 0, startMs: 0, endMs: 1000, activeFrames: 24, protectedFrames: 0, status: "applied" as const },
  };

  // r1 (remix_of_run_id = null) 写入
  const e1 = new RenderEffects({ ...baseRun, id: "r1" }, input, d1, "ffmpeg", { cacheRoot });
  const k = e1.key("track", [0], [rpt], { tag: "seg-0" });
  assert.ok(k);
  await e1.prepare(pool.snapshots, k, async () => cold, assert.fail);
  await pool.commit(e1.snapshot);

  // r2, r3, r4 均 remix_of_run_id = null（模拟 render_project 连续覆写同草稿）：全部命中同 scope 缓存且容量 4 保留全部 4 份
  let hits = 0;
  for (const id of ["r2", "r3", "r4"]) {
    const en = new RenderEffects({ ...baseRun, id }, input, await mkDir(id), "ffmpeg", { cacheRoot });
    assert.equal(en.hasPrevious(pool.snapshots, k), true);
    await en.prepare(pool.snapshots, k, async () => assert.fail("同 scope 应命中"), () => { hits += 1; });
    await pool.commit(en.snapshot);
  }
  assert.equal(hits, 3);
  assert.deepEqual([...pool.snapshots.keys()], ["r1", "r2", "r3", "r4"]);
  assert.equal(existsSync(path.join(cacheRoot, "r1")), true, "容量为 4 时提交第 4 份不得淘汰 r1");

  // 提交第 5 份 r5 后淘汰最老 r1
  const e5 = new RenderEffects({ ...baseRun, id: "r5" }, input, await mkDir("r5"), "ffmpeg", { cacheRoot });
  await e5.prepare(pool.snapshots, k, async () => assert.fail("r5 应命中"), () => { hits += 1; });
  await pool.commit(e5.snapshot);
  assert.deepEqual([...pool.snapshots.keys()], ["r2", "r3", "r4", "r5"]);
  assert.equal(existsSync(path.join(cacheRoot, "r1")), false, "提交第 5 份后应淘汰最老 r1");

  // 异作品 / 异会话 / 异用户 / 异目标（groupId/itemId）全部严格 0% 命中
  for (const mutated of [
    { ...baseRun, id: "other-work", work_id: "w2" },
    { ...baseRun, id: "other-conv", conversation_id: "c2" },
    { ...baseRun, id: "other-owner", owner_id: "u2" },
  ]) {
    const ex = new RenderEffects(mutated, input, await mkDir(mutated.id), "ffmpeg", { cacheRoot });
    const kx = ex.key("track", [0], [rpt], { tag: "seg-0" });
    assert.notEqual(kx, k);
    assert.equal(ex.hasPrevious(pool.snapshots, kx), false);
    assert.equal(ex.hasPrevious(pool.snapshots, k), false, "即使强传同 key，不同 scope 也不得命中");
  }
  await pool.clear();
});

test("V4-2: LocalRenderPort 连续两次 render_project（remix_of_run_id=null）微调 1 段——未变 2 段 100% lipReuse（引擎仅调用 1 次），异作品/异会话/撤回授权 0% 命中", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await makeTempDir(t, "s28-v4-lip-reuse-");
  const stubCfgPath = path.join(dir, "stub-cfg.json");
  const stubLogPath = path.join(dir, "stub-log.jsonl");
  const stubPy = await createStubLipPythonWrapper(dir, stubCfgPath, stubLogPath);
  await writeFile(stubCfgPath, JSON.stringify({ probeMode: "map", brollTargets: [], fallbackCorpora: [] }));

  const prevPy = process.env.FRAME_LIP_PYTHON;
  const prevScript = process.env.FRAME_LIP_SCRIPT;
  const prevOnnx = process.env.FRAME_LIP_FACE_ONNX;
  const prevAsr = process.env.FRAME_ASR_MODEL_DIR;
  delete process.env.FRAME_LIP_SCRIPT;
  delete process.env.FRAME_LIP_FACE_ONNX;
  delete process.env.FRAME_ASR_MODEL_DIR;
  process.env.FRAME_LIP_PYTHON = stubPy;
  t.after(() => {
    if (prevPy === undefined) delete process.env.FRAME_LIP_PYTHON;
    else process.env.FRAME_LIP_PYTHON = prevPy;
    if (prevScript === undefined) delete process.env.FRAME_LIP_SCRIPT;
    else process.env.FRAME_LIP_SCRIPT = prevScript;
    if (prevOnnx === undefined) delete process.env.FRAME_LIP_FACE_ONNX;
    else process.env.FRAME_LIP_FACE_ONNX = prevOnnx;
    if (prevAsr === undefined) delete process.env.FRAME_ASR_MODEL_DIR;
    else process.env.FRAME_ASR_MODEL_DIR = prevAsr;
  });

  const runtime = await buildLocalRuntime(dir);
  t.after(() => runtime.close());
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-v4";
  const convA = service.createConversation(ownerId, { commandId: "conv-v4-a", title: "V4 会话 A" }).conversation.id;
  const convB = service.createConversation(ownerId, { commandId: "conv-v4-b", title: "V4 会话 B" }).conversation.id;
  const { workId: workA1 } = seedConfirmedWork(db, NOW, { ownerId, conversationId: convA });
  const workA2 = createWork(db, NOW, { ownerId, conversationId: convA }, "同会话异作品").id;
  const { workId: workB } = seedConfirmedWork(db, NOW, { ownerId, conversationId: convB });

  const spkFile = path.join(dir, "spk.mp4");
  const refImgFile = path.join(dir, "ref.png");
  const narFile = path.join(dir, "nar.wav");
  await makeVideo(spkFile, [
    { color: "0x1d4ed8", durationSec: 2.0 },
    { color: "0x16a34a", durationSec: 2.0 },
    { color: "0xdc2626", durationSec: 2.0 },
  ], { withAudioFreqs: [440, 550, 660] });
  await makePng(refImgFile, "0xffffff");
  await makeWav(narFile, 500, 3.0);

  const spkA = await seedMediaArtifact(db, production.blobs, ownerId, convA, workA1, "spk-a", spkFile, "video/mp4", 6000);
  const refA = await seedMediaArtifact(db, production.blobs, ownerId, convA, workA1, "ref-a", refImgFile, "image/png", null);
  const narA = await seedMediaArtifact(db, production.blobs, ownerId, convA, workA1, "nar-a", narFile, "audio/wav", 3000);

  // 另一作品 workA2 与另一会话 convB 的同类资产（同一物理视频文件）
  const spkA2 = await seedMediaArtifact(db, production.blobs, ownerId, convA, workA2, "spk-a2", spkFile, "video/mp4", 6000);
  const refA2 = await seedMediaArtifact(db, production.blobs, ownerId, convA, workA2, "ref-a2", refImgFile, "image/png", null);
  const narA2 = await seedMediaArtifact(db, production.blobs, ownerId, convA, workA2, "nar-a2", narFile, "audio/wav", 3000);
  const spkB = await seedMediaArtifact(db, production.blobs, ownerId, convB, workB, "spk-b", spkFile, "video/mp4", 6000);
  const refB = await seedMediaArtifact(db, production.blobs, ownerId, convB, workB, "ref-b", refImgFile, "image/png", null);
  const narB = await seedMediaArtifact(db, production.blobs, ownerId, convB, workB, "nar-b", narFile, "audio/wav", 3000);

  const timings: Array<Record<string, number>> = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("mixed_render_timing")) {
      timings.push(JSON.parse(args[0]).elapsedMs);
    }
    origInfo(...args);
  };
  t.after(() => { console.info = origInfo; });

  const reqA = createActiveRequest(db, ownerId, convA, "对三段人物口播同步口型");
  const reqB = createActiveRequest(db, ownerId, convB, "另一会话口播同步");

  const runThreeSpeakerCut = async (opts: {
    convId: string;
    workId: string;
    req: { requestId: string; messageId: string };
    spkRef: typeof spkA.ref;
    refImgRef: typeof refA.ref;
    narRef: typeof narA.ref;
    seg1StartMs: number;
    target: ReviewTarget;
  }) => {
    const inputs = [opts.spkRef, opts.narRef];
    const intent: ToolRenderProject = {
      workId: opts.workId,
      title: "三段人物口播",
      scope: "跨运行口型复用",
      purpose: "draft",
      inputSources: inputs,
      reviewInputs: [],
      operations: [{
        operationId: "cut",
        outputSlot: "video",
        inputs,
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["s0", "s1", "s2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
            { kind: "video", inputSlot: 0, startMs: opts.seg1StartMs, durationMs: 1000, originalGain: 0 },
            { kind: "video", inputSlot: 0, startMs: 4000, durationMs: 1000, originalGain: 0 },
          ],
          narration: { inputSlot: 1, timelineStartMs: 0, gain: 0.9 },
          lipSync: {
            enabled: true,
            identityReference: { artifactId: opts.refImgRef.artifactId, revisionId: opts.refImgRef.revisionId },
          },
        },
        target: opts.target,
      }],
    };
    const probes = await probeRenderInputs(db, production.blobs, { ownerId, conversationId: opts.convId }, intent);
    // 刻意不传 remixOf（模拟 render_project 覆写同审阅项：run.remix_of_run_id = null）
    const { run } = production.admitLocalRender(ownerId, opts.convId, opts.req, intent, probes);
    assert.equal(runRow(db, run.id).remix_of_run_id, null);
    for (let i = 0; i < 20 && !["succeeded", "failed"].includes(service.getRun(ownerId, run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const att = attemptsFor(db, run.id).at(-1)!;
    return { runId: run.id, qc: parseFinishingQcReceipt(attemptOutput(db, att.id)?.detail), timing: timings.at(-1)! };
  };

  // 1) v1（冷跑）：3 段均执行口型引擎
  await writeFile(stubLogPath, "");
  const v1 = await runThreeSpeakerCut({
    convId: convA, workId: workA1, req: reqA,
    spkRef: spkA.ref, refImgRef: refA.ref, narRef: narA.ref,
    seg1StartMs: 2000,
    target: finalVideoTarget("成片"),
  });
  const frozenTarget = (snapshotFor(db, runRow(db, v1.runId)).spec.operations[0] as LocalRenderOperation).target;
  const sameTarget: ReviewTarget = {
    group: { mode: "existing", groupId: frozenTarget.groupId },
    item: { mode: "existing", itemId: frozenTarget.itemId },
  };
  const logV1 = (await readFile(stubLogPath, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string });
  assert.equal(logV1.filter(e => e.kind === "lip_full").length, 3, "v1 冷跑应计算全部 3 段");

  // 2) v2（同作品同目标，remix_of_run_id=null，仅微调第 1 段入点 2000ms -> 2500ms）
  await writeFile(stubLogPath, "");
  const v2 = await runThreeSpeakerCut({
    convId: convA, workId: workA1, req: reqA,
    spkRef: spkA.ref, refImgRef: refA.ref, narRef: narA.ref,
    seg1StartMs: 2500,
    target: sameTarget,
  });
  assert.ok("lipReuse.0" in v2.timing, `v2 段 0 应命中 lipReuse.0，实测 timing=${JSON.stringify(v2.timing)}`);
  assert.ok("lipReuse.2" in v2.timing, `v2 段 2 应命中 lipReuse.2，实测 timing=${JSON.stringify(v2.timing)}`);
  assert.equal("lipReuse.1" in v2.timing, false, "v2 改动段 1 必须重算");
  assert.equal("lipEngine.0" in v2.timing, false);
  assert.equal("lipEngine.2" in v2.timing, false);
  const logV2 = (await readFile(stubLogPath, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string });
  assert.equal(logV2.filter(e => e.kind === "lip_full").length, 1, "v2 Python 全段口型引擎调用次数必须精确为 1");
  assert.equal(logV2.filter(e => e.kind === "probe").length, 1, "v2 仅对未命中缓存的改动段 1 执行探针");

  // 3) 异作品（workA2）：0% 命中
  await writeFile(stubLogPath, "");
  const otherWorkRes = await runThreeSpeakerCut({
    convId: convA, workId: workA2, req: reqA,
    spkRef: spkA2.ref, refImgRef: refA2.ref, narRef: narA2.ref,
    seg1StartMs: 2500,
    target: finalVideoTarget("异作品成片"),
  });
  assert.equal("lipReuse.0" in otherWorkRes.timing, false, "异作品绝不可命中 lipReuse");
  assert.equal("lipReuse.2" in otherWorkRes.timing, false);
  const logOtherWork = (await readFile(stubLogPath, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string });
  assert.equal(logOtherWork.filter(e => e.kind === "lip_full").length, 3);

  // 4) 异会话（convB）：0% 命中
  await writeFile(stubLogPath, "");
  const otherConvRes = await runThreeSpeakerCut({
    convId: convB, workId: workB, req: reqB,
    spkRef: spkB.ref, refImgRef: refB.ref, narRef: narB.ref,
    seg1StartMs: 2500,
    target: finalVideoTarget("异会话成片"),
  });
  assert.equal("lipReuse.0" in otherConvRes.timing, false, "异会话绝不可命中 lipReuse");
  const logOtherConv = (await readFile(stubLogPath, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string });
  assert.equal(logOtherConv.filter(e => e.kind === "lip_full").length, 3);

  // 5) 撤回授权（原请求收到停手指令 stop_requested=1）：0% 命中、0 段口型生效
  db.prepare("UPDATE requests SET stop_requested = 1 WHERE id = ?").run(reqA.requestId);
  await writeFile(stubLogPath, "");
  const revokedRes = await runThreeSpeakerCut({
    convId: convA, workId: workA1, req: reqA,
    spkRef: spkA.ref, refImgRef: refA.ref, narRef: narA.ref,
    seg1StartMs: 2500,
    target: sameTarget,
  });
  assert.equal("lipReuse.0" in revokedRes.timing, false, "撤回授权后绝不可命中 lipReuse");
  assert.equal("lipReuse.1" in revokedRes.timing, false);
  assert.equal("lipReuse.2" in revokedRes.timing, false);
  assert.equal(Boolean(revokedRes.qc?.lipSync?.authorized), false);
  assert.equal((revokedRes.qc?.lipSync?.segments ?? []).length, 0);
  assert.ok(revokedRes.qc?.warnings.some(w => w.includes("停手")), "撤回授权应产出停手关闭口型提示");
  const logRevoked = (await readFile(stubLogPath, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(logRevoked.length, 0, "撤回授权后不应调用任何口型引擎");
});

test("V4-3: StageChunkCachePool 单元契约——单 scope 最多 2 快照、SHA-256 防篡改、异 scope 隔离、TTL 自动回收与磁盘预检", async (t: TestContext) => {
  assert.equal(DEFAULT_STAGE_CACHE_MAX_SNAPSHOTS_PER_SCOPE, 2);
  const dir = await makeTempDir(t, "s28-v4-stage-pool-");
  const workRoot = path.join(dir, "work");
  const cacheRoot = path.join(workRoot, ".stage-cache");
  const srcA = path.join(dir, "a.mp4");
  const srcB = path.join(dir, "b.mp4");
  await writeFile(srcA, Buffer.alloc(1024, 0x11));
  await writeFile(srcB, Buffer.alloc(1024, 0x22));

  const slotPaths = new Map<number, string>([[0, srcA], [1, srcB]]);
  const runs = [
    { fileIndex: 0, kind: "video" as const, inputSlot: 0, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 0, timelineEndMs: 1000, frames: 24 },
    { fileIndex: 1, kind: "video" as const, inputSlot: 1, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 1000, timelineEndMs: 2000, frames: 24 },
  ];
  const strategy = {
    mode: "staged_lossless" as const,
    reason: "unit-test",
    hasPostConcatVisualLayers: true,
    estimatedDirectPeakMiB: 900,
    estimatedStagePeakMiB: 300,
    estimatedStageTempBytes: 10 * 1024 * 1024,
    estimatedOutputBytes: 4 * 1024 * 1024,
    batches: [
      { runIndices: [0], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
      { runIndices: [1], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
    ],
  };
  const params: Parameters<typeof renderMixedVideoStageChunks>[0]["parameters"] = {
    assembly: "mixed_concat",
    format: "mp4",
    width: 640,
    height: 360,
    fps: 24,
    segmentIds: ["s0", "s1"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 0 },
    ],
  };

  const pool = new StageChunkCachePool(2, 60_000);
  t.after(() => pool.clear());

  let encodeCalls = 0;
  const fakeEncode: Parameters<typeof renderMixedVideoStageChunks>[0]["runFfmpeg"] = async (args) => {
    encodeCalls += 1;
    await writeFile(args.at(-1)!, Buffer.from(`encoded-chunk-${encodeCalls}-${args.join("|").length}`));
    return { kind: "completed" };
  };

  // 1) s1 冷编码 2 批
  const r1 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-1", attemptDir: path.join(workRoot, "att-1"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.encodedChunkCount, 2);
  assert.equal(r1.reusedChunkCount, 0);
  await r1.cleanup();
  await pool.commit(r1.cacheSnapshot!);
  assert.equal(pool.snapshotsFor("scope-A").length, 1);

  // 2) s2 仅改第 2 批入点 -> 第 1 批命中、第 2 批编码
  const runsV2 = [runs[0]!, { ...runs[1]!, startMs: 250 }];
  const stages: string[] = [];
  const r2 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-2", attemptDir: path.join(workRoot, "att-2"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    onStage: s => stages.push(s),
    runFfmpeg: fakeEncode,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.reusedChunkCount, 1);
  assert.equal(r2.encodedChunkCount, 1);
  assert.ok(stages.includes("stageChunkReuse"));
  await r2.cleanup();
  await pool.commit(r2.cacheSnapshot!);
  assert.equal(pool.snapshotsFor("scope-A").length, 2);

  // 3) s3 提交后单 scope 仅保留最近 2 份（淘汰 att-1，而 att-2/att-3 硬链接文件依然完好）
  const r3 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-3", attemptDir: path.join(workRoot, "att-3"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.reusedChunkCount, 2);
  assert.equal(r3.encodedChunkCount, 0);
  await r3.cleanup();
  await pool.commit(r3.cacheSnapshot!);
  assert.deepEqual(pool.snapshotsFor("scope-A").map(s => s.snapshotId), ["att-2", "att-3"]);
  assert.equal(existsSync(path.join(cacheRoot, "att-1")), false, "单 scope 超过 2 份快照时必须淘汰最老目录");
  assert.equal(existsSync(path.join(cacheRoot, "att-2")), true);
  assert.equal(existsSync(path.join(cacheRoot, "att-3")), true);

  // 4) 篡改 att-3 中缓存块内容（等长破坏 SHA-256）：校验拦截并回退编码
  const firstEntry = [...r3.cacheSnapshot!.chunks.values()][0]!;
  const origBytes = await readFile(firstEntry.filePath);
  const tampered = Buffer.from(origBytes);
  tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
  await writeFile(firstEntry.filePath, tampered);
  const r4 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-4", attemptDir: path.join(workRoot, "att-4"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(r4.ok, true);
  assert.equal(r4.encodedChunkCount, 1, "SHA-256 篡改块必须回退重新编码");
  assert.equal(r4.reusedChunkCount, 1);
  await r4.cleanup();
  await disposeStageChunkSnapshot(r4.cacheSnapshot);

  // 5) 异 scope 0% 命中
  const rOther = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-other", attemptDir: path.join(workRoot, "att-other"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-B", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(rOther.ok, true);
  assert.equal(rOther.reusedChunkCount, 0, "异 scope 命中率必须为 0%");
  assert.equal(rOther.encodedChunkCount, 2);
  await rOther.cleanup();
  await disposeStageChunkSnapshot(rOther.cacheSnapshot);

  // 6) 磁盘预检受控：显式收紧临时上限时在复用前即拒载
  const prevCap = process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
  process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = "1024";
  try {
    const blocked = await renderMixedVideoStageChunks({
      workRoot, attemptId: "att-blocked", attemptDir: path.join(workRoot, "att-blocked"),
      parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
      stageCache: { pool, scope: "scope-A", cacheRoot },
      runFfmpeg: fakeEncode,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.detail, /磁盘|临时空间|上限/);
  } finally {
    if (prevCap === undefined) delete process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
    else process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = prevCap;
  }

  // 7) 短 TTL 自动清理与 cleanOrphanStageCacheRoot 孤儿清理
  const ttlPool = new StageChunkCachePool(2, 40);
  const ttlDir = path.join(cacheRoot, "ttl-snap");
  await mkdir(ttlDir, { recursive: true });
  const ttlFile = path.join(ttlDir, "c.mp4");
  await writeFile(ttlFile, "ttl");
  await ttlPool.commit({
    snapshotId: "ttl-snap",
    scope: "scope-ttl",
    cacheDir: ttlDir,
    chunks: new Map([["k", { key: "k", filePath: ttlFile, size: 3, sha256: "abc" }]]),
  });
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(ttlPool.scopeCount, 0);
  assert.equal(existsSync(ttlDir), false, "TTL 到期必须自动清理缓存目录");

  const orphanDir = path.join(cacheRoot, "orphan-from-crash");
  await mkdir(orphanDir, { recursive: true });
  await writeFile(path.join(orphanDir, "stale.mp4"), "stale");
  await cleanOrphanStageCacheRoot(cacheRoot);
  assert.equal(existsSync(cacheRoot), false);
});

test("V4-4: LocalRenderPort staged_lossless 端到端——未变批次硬链接命中、输出 MP4 逐帧等价、冷启孤儿清理与 close() 清理", { timeout: 180_000 }, async (t: TestContext) => {
  const dir = await makeTempDir(t, "s28-v4-stage-e2e-");
  const logFile = path.join(dir, "ffmpeg-calls.jsonl");
  const wrapper = await createRecordingFfmpegWrapper(dir, logFile);
  const renderRoot = path.join(dir, "render");
  const stageCacheRoot = path.join(renderRoot, ".stage-cache");
  const orphanDir = path.join(stageCacheRoot, "crashed-orphan-attempt");
  await mkdir(orphanDir, { recursive: true });
  await writeFile(path.join(orphanDir, "dead.mp4"), "dead");

  const runtime = await buildLocalRuntime(dir, (blobs, db) => new LocalRenderPort(db, blobs, () => NOW, {
    workRoot: renderRoot,
    ffmpegPath: wrapper,
  }));
  let closed = false;
  const closeRuntime = async () => {
    if (closed) return;
    closed = true;
    await runtime.close();
  };
  t.after(closeRuntime);

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-v4-stage";
  const convId = service.createConversation(ownerId, { commandId: "conv-v4-stage", title: "分块硬链接复用" }).conversation.id;
  const convScope = { ownerId, conversationId: convId };
  const { workId } = seedConfirmedWork(db, NOW, convScope);
  const workOther = createWork(db, NOW, convScope, "异作品分块隔离").id;

  // 2 条 1080p 源片，8 段混剪 + 1 张数据字卡 -> 稳定触发 staged_lossless 多批次编码（3-4 批）
  const clipA = path.join(dir, "hd-a.mp4");
  const clipB = path.join(dir, "hd-b.mp4");
  await makeVideo(clipA, [
    { color: "0x1d4ed8", durationSec: 1.0 },
    { color: "0xdc2626", durationSec: 1.0 },
  ], { fps: 30, size: "1920x1080", withAudioFreqs: [440, 880] });
  await makeVideo(clipB, [
    { color: "0x16a34a", durationSec: 1.0 },
    { color: "0xeab308", durationSec: 1.0 },
  ], { fps: 30, size: "1920x1080", withAudioFreqs: [660, 1100] });
  const factsA = await probeVideoFile(clipA);
  const factsB = await probeVideoFile(clipB);
  const refA = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "hd-a", clipA, "video/mp4", factsA.videoDurationMs);
  const refB = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "hd-b", clipB, "video/mp4", factsB.videoDurationMs);

  const timings: Array<Record<string, number>> = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("mixed_render_timing")) {
      timings.push(JSON.parse(args[0]).elapsedMs);
    }
    origInfo(...args);
  };
  t.after(() => { console.info = origInfo; });

  const makeStagedIntent = (targetWorkId: string, seg3StartMs: number, target: ReviewTarget): ToolRenderProject => ({
    workId: targetWorkId,
    title: "1080p 分批缓存验证",
    scope: "staged_lossless 硬链接复用",
    purpose: "draft",
    inputSources: [refA.ref, refB.ref],
    reviewInputs: [],
    operations: [{
      operationId: "cut",
      outputSlot: "video",
      inputs: [refA.ref, refB.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1920,
        height: 1080,
        fps: 30,
        segmentIds: ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 0, startMs: 1100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: seg3StartMs, durationMs: 400, originalGain: 1 }, // 变动段
          { kind: "video", inputSlot: 0, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 0, startMs: 1100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1100, durationMs: 400, originalGain: 1 },
        ],
        dataCards: [{ id: "dc1", startMs: 400, endMs: 1600, label: "测试", value: "1080p", placement: "top_left" }],
      },
      target,
    }],
  });

  const executeIntent = async (targetRuntime: typeof runtime, intent: ToolRenderProject) => {
    const req = createActiveRequest(targetRuntime.database, ownerId, convId, "执行分批渲染");
    const probes = await probeRenderInputs(targetRuntime.database, targetRuntime.production!.blobs, convScope, intent);
    const { run } = targetRuntime.production!.admitLocalRender(ownerId, convId, req, intent, probes);
    for (let i = 0; i < 40 && !["succeeded", "failed"].includes(targetRuntime.service.getRun(ownerId, run.id).state); i++) {
      await targetRuntime.worker!.pollOnce();
    }
    const done = targetRuntime.service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const finalOut = resolveRunFinalOutput(targetRuntime.database, runRow(targetRuntime.database, run.id));
    assert.ok(finalOut.receiptVerified && finalOut.attemptOutput?.digest);
    return {
      runId: run.id,
      mp4Path: targetRuntime.production!.blobs.filePath(finalOut.attemptOutput.digest),
      timing: timings.at(-1)!,
    };
  };

  const readLosslessStageCount = async (sinceLine: number) => {
    const lines = (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { argv: string[] });
    const slice = lines.slice(sinceLine);
    const losslessCalls = slice.filter(c => c.argv.includes("-qp") && c.argv.includes("0"));
    return { totalLines: lines.length, sliceCount: slice.length, losslessCount: losslessCalls.length };
  };

  // 1) v1 冷启：自动清理冷启孤儿目录，编码所有无损批
  const v1 = await executeIntent(runtime, makeStagedIntent(workId, 100, finalVideoTarget("分批成片")));
  assert.equal(existsSync(orphanDir), false, "冷启必须自动清理 workRoot/.stage-cache 孤儿目录");
  const c1 = await readLosslessStageCount(0);
  assert.ok(c1.losslessCount >= 3, `v1 应至少分 3 批无损编码，实测 ${c1.losslessCount}`);
  const frozenTarget = (snapshotFor(db, runRow(db, v1.runId)).spec.operations[0] as LocalRenderOperation).target;
  const sameTarget: ReviewTarget = {
    group: { mode: "existing", groupId: frozenTarget.groupId },
    item: { mode: "existing", itemId: frozenTarget.itemId },
  };

  // 2) v2 同作品同目标微调第 4 段（仅 1 个 batch 变动）：其余所有未变 batch 100% 硬链接命中！
  const v2 = await executeIntent(runtime, makeStagedIntent(workId, 1100, sameTarget));
  const c2 = await readLosslessStageCount(c1.totalLines);
  assert.equal(c2.losslessCount, 1, `v2 仅修改 1 批，应仅编码 1 批无损块（其余 ${c1.losslessCount - 1} 批硬链接命中），实测编码 ${c2.losslessCount} 批`);
  assert.ok("stageChunkReuse" in v2.timing, `mixed_render_timing 应记录 stageChunkReuse 耗时，实测 ${JSON.stringify(v2.timing)}`);

  // 3) 异作品（同文件同参数）必须 0 批命中（全部重编）
  const refAOther = await seedMediaArtifact(db, production.blobs, ownerId, convId, workOther, "hd-a-o", clipA, "video/mp4", factsA.videoDurationMs);
  const refBOther = await seedMediaArtifact(db, production.blobs, ownerId, convId, workOther, "hd-b-o", clipB, "video/mp4", factsB.videoDurationMs);
  const otherIntent = makeStagedIntent(workOther, 1100, finalVideoTarget("异作品成片"));
  otherIntent.inputSources = [refAOther.ref, refBOther.ref];
  otherIntent.operations[0]!.inputs = [refAOther.ref, refBOther.ref];
  await executeIntent(runtime, otherIntent);
  const cOther = await readLosslessStageCount(c2.totalLines);
  assert.equal(cOther.losslessCount, c1.losslessCount, "异作品不得命中任何分批缓存");

  // 4) 用无缓存新端口全量渲染与 v2 完全相同的参数，验证输出 MP4 逐帧像素 100% 等价
  const freshDir = await makeTempDir(t, "s28-v4-fresh-");
  const freshRuntime = await buildLocalRuntime(freshDir);
  t.after(() => freshRuntime.close());
  const fConv = freshRuntime.service.createConversation(ownerId, { commandId: "conv-fresh", title: "无缓存对照" }).conversation.id;
  const { workId: fWork } = seedConfirmedWork(freshRuntime.database, NOW, { ownerId, conversationId: fConv });
  const fRefA = await seedMediaArtifact(freshRuntime.database, freshRuntime.production!.blobs, ownerId, fConv, fWork, "fa", clipA, "video/mp4", factsA.videoDurationMs);
  const fRefB = await seedMediaArtifact(freshRuntime.database, freshRuntime.production!.blobs, ownerId, fConv, fWork, "fb", clipB, "video/mp4", factsB.videoDurationMs);
  const freshIntent = makeStagedIntent(fWork, 1100, finalVideoTarget("无缓存对照成片"));
  freshIntent.inputSources = [fRefA.ref, fRefB.ref];
  freshIntent.operations[0]!.inputs = [fRefA.ref, fRefB.ref];
  const fReq = createActiveRequest(freshRuntime.database, ownerId, fConv, "无缓存对照");
  const fProbes = await probeRenderInputs(freshRuntime.database, freshRuntime.production!.blobs, { ownerId, conversationId: fConv }, freshIntent);
  const { run: fRun } = freshRuntime.production!.admitLocalRender(ownerId, fConv, fReq, freshIntent, fProbes);
  for (let i = 0; i < 40 && !["succeeded", "failed"].includes(freshRuntime.service.getRun(ownerId, fRun.id).state); i++) {
    await freshRuntime.worker!.pollOnce();
  }
  assert.equal(freshRuntime.service.getRun(ownerId, fRun.id).state, "succeeded");
  const freshOut = resolveRunFinalOutput(freshRuntime.database, runRow(freshRuntime.database, fRun.id));
  const freshMp4 = freshRuntime.production!.blobs.filePath(freshOut.attemptOutput!.digest!);

  const cachedHashes = await frameMd5s(v2.mp4Path);
  const uncachedHashes = await frameMd5s(freshMp4);
  assert.equal(cachedHashes.length, 96, "3.2s@30fps 应精确 96 帧");
  assert.deepEqual(cachedHashes, uncachedHashes, "硬链接分块复用输出 MP4 必须与无缓存全量渲染逐帧等价");

  // 5) close() 清理全部 .stage-cache 目录
  assert.equal(existsSync(stageCacheRoot), true);
  assert.ok((await readdir(stageCacheRoot)).length > 0);
  await closeRuntime();
  assert.equal(existsSync(stageCacheRoot) ? (await readdir(stageCacheRoot)).length : 0, 0, "LocalRenderPort.close() 必须清空 .stage-cache");
});

// ============================================================================
// V7（混音侧）：balanced 温和闪避参数下口播期增益与 0.4s 短气口平滑包络断言
// ============================================================================

test("V7: balanced 闪避参数实测——口播期温和衬底增益、0.4s 短气口平滑无抽吸（<3 dB）、长停顿自然回升", { timeout: 90_000 }, async (t: TestContext) => {
  const defaultMix = resolveAudioMixConfig();
  const balancedMix = resolveAudioMixConfig({ preset: "balanced" });
  for (const cfg of [defaultMix, balancedMix]) {
    assert.equal(cfg.duckThreshold, 0.045);
    assert.equal(cfg.duckRatio, 3.5);
    assert.equal(cfg.duckAttackMs, 18);
    assert.equal(cfg.duckReleaseMs, 620);
  }

  const dir = await makeTempDir(t, "s28-v7-duck-");
  const runtime = await buildLocalRuntime(dir);
  t.after(() => runtime.close());
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-v7";
  const convId = service.createConversation(ownerId, { commandId: "conv-v7", title: "V7 闪避包络" }).conversation.id;
  const convScope = { ownerId, conversationId: convId };
  const { workId } = seedConfirmedWork(db, NOW, convScope);

  const vidFile = path.join(dir, "base.mp4");
  const musicFile = path.join(dir, "bgm.wav");
  const voiceFile = path.join(dir, "voice.wav");
  await makeVideo(vidFile, [{ color: "0x1e293b", durationSec: 7.0 }]);
  // 连续稳态配乐（880Hz 纯音，与人声 2400Hz 严格正交）
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*880*t)|0.5*sin(2*PI*880*t):s=48000:d=7.0",
    "-ac", "2", "-ar", "48000", musicFile,
  ]);
  // 模拟真实 -19.8 dBFS 人声口播（RMS ≈ 0.102，峰值 0.145）：
  // [0.5, 2.5) 口播 -> [2.5, 2.9) 0.4s 短气口 -> [2.9, 4.9) 口播 -> [4.9, 7.0) 2.1s 长停顿
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.145*sin(2*PI*2400*t)*(between(t\\,0.5\\,2.5)+between(t\\,2.9\\,4.9))|0.145*sin(2*PI*2400*t)*(between(t\\,0.5\\,2.5)+between(t\\,2.9\\,4.9)):s=48000:d=6.8",
    "-ac", "2", "-ar", "48000", voiceFile,
  ]);

  const vid = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "vid", vidFile, "video/mp4", 7000);
  const bgm = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "bgm", musicFile, "audio/wav", 7000);
  const voice = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "voice", voiceFile, "audio/wav", 6800);

  const renderMix = async (duckUnderNarration: boolean) => {
    const req = createActiveRequest(db, ownerId, convId, duckUnderNarration ? "启用温和闪避" : "对照无闪避");
    const inputs = [vid.ref, bgm.ref, voice.ref];
    const intent: ToolRenderProject = {
      workId,
      title: duckUnderNarration ? "温和闪避" : "干混对照",
      scope: "V7 闪避实测",
      purpose: "draft",
      inputSources: inputs,
      reviewInputs: [],
      operations: [{
        operationId: "cut",
        outputSlot: "video",
        inputs,
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["s0"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 7000, originalGain: 0 }],
          music: {
            inputSlot: 1,
            sourceStartMs: 0,
            sourceDurationMs: 7000,
            timelineStartMs: 0,
            playDurationMs: 7000,
            repeat: false,
            gain: 0.16,
            fadeInMs: 0,
            fadeOutMs: 0,
            duckUnderNarration,
          },
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 1.0 },
        },
        target: finalVideoTarget(duckUnderNarration ? "温和闪避" : "干混对照"),
      }],
    };
    const probes = await probeRenderInputs(db, production.blobs, convScope, intent);
    const { run } = production.admitLocalRender(ownerId, convId, req, intent, probes);
    for (let i = 0; i < 20 && !["succeeded", "failed"].includes(service.getRun(ownerId, run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const finalOut = resolveRunFinalOutput(db, runRow(db, run.id));
    return decodeStereoPcm48k(production.blobs.filePath(finalOut.attemptOutput!.digest!));
  };

  const dryPcm = await renderMix(false);
  const duckPcm = await renderMix(true);

  const musicGainRatioAt = (startSec: number, durSec: number) =>
    toneAmplitudeAt(duckPcm, startSec, durSec, 880) / toneAmplitudeAt(dryPcm, startSec, durSec, 880);

  // 1) 口播稳态期（1.3..2.2s 与 3.5..4.4s）：配乐被温和避让，等效于原始音乐的 7%–10%（不再压死到 ~3%）
  const speakRatio1 = musicGainRatioAt(1.3, 0.9);
  const speakRatio2 = musicGainRatioAt(3.5, 0.9);
  const speakMeanRatio = 0.5 * (speakRatio1 + speakRatio2);
  const effectiveMusicGainPct = speakMeanRatio * 0.16 * 100;
  assert.ok(
    effectiveMusicGainPct >= 7.0 && effectiveMusicGainPct <= 10.0,
    `balanced 温和闪避下口播期等效配乐增益应在 7%–10% 舒适衬底区，实测 ${effectiveMusicGainPct.toFixed(2)}%（相对 dry 比值 ${speakMeanRatio.toFixed(3)}）`,
  );

  // 2) 0.4s 短气口（2.5..2.9s）平滑包络断言（受控 620ms release，无快释放骤弹抽吸）：
  //    - 进入气口 120ms 处（2.60..2.64s）抬升 < 3.0 dB（旧 250ms 快释放会骤弹 > 7 dB）；
  //    - 全气口均方包络抬升 < 4.5 dB 且相邻 40ms 步进斜率 < 1.2 dB（平滑无抽吸突跳）；
  const earlyGapRatio = musicGainRatioAt(2.58, 0.05);
  const earlyGapJumpDb = 20 * Math.log10(earlyGapRatio / speakMeanRatio);
  assert.ok(
    earlyGapJumpDb < 3.0,
    `0.4s 短气口前段（~100ms）增益抬升应 < 3.0 dB，实测 +${earlyGapJumpDb.toFixed(2)} dB`,
  );
  const meanGapRatio = musicGainRatioAt(2.55, 0.30);
  const meanGapJumpDb = 20 * Math.log10(meanGapRatio / speakMeanRatio);
  assert.ok(
    meanGapJumpDb < 4.5,
    `0.4s 短气口整体平均增益抬升应温和（< 4.5 dB），实测 +${meanGapJumpDb.toFixed(2)} dB`,
  );
  const gapWindowRatios: number[] = [];
  for (let tSec = 2.52; tSec <= 2.84; tSec += 0.04) {
    gapWindowRatios.push(musicGainRatioAt(tSec, 0.04));
  }
  let maxStepDb = 0;
  for (let i = 1; i < gapWindowRatios.length; i++) {
    const stepDb = Math.abs(20 * Math.log10(gapWindowRatios[i]! / gapWindowRatios[i - 1]!));
    if (stepDb > maxStepDb) maxStepDb = stepDb;
  }
  assert.ok(
    maxStepDb < 1.2,
    `0.4s 短气口相邻 40ms 窗增益步进应平滑（< 1.2 dB），实测 ${maxStepDb.toFixed(2)} dB`,
  );

  // 3) 句末长停顿（6.3..6.8s，口播结束后 >1.4s）：包络自然释放回升接近 dry 水平
  const longPauseRatio = musicGainRatioAt(6.3, 0.5);
  assert.ok(
    longPauseRatio > 0.90,
    `句末长停顿后配乐应自然回升（>0.90），实测 ${longPauseRatio.toFixed(3)}`,
  );
});

// ============================================================================
// P1-1：silent_rest（natural_rest_ranges）端到端跨包验证契约
// ============================================================================

test("P1-1: LocalRenderPort -> verifyRenderedEffects -> inspectDecodedFinalCut 静音自然闭唇回归（含低权重余弦过渡 + 全透明尾帧）正反例全链路", { timeout: 120_000 }, async (t: TestContext) => {
  // 1) 契约归一化与非法越界拒绝单测
  assert.deepEqual(sanitizeNaturalRestRanges([[36, 48], [34, 38], [34, 36]], 48), [[34, 48]]);
  assert.equal(sanitizeNaturalRestRanges([[-1, 5]], 48), undefined);
  assert.equal(sanitizeNaturalRestRanges([[10, 49]], 48), undefined);
  assert.equal(sanitizeNaturalRestRanges([[20, 20]], 48), undefined);
  assert.equal(sanitizeNaturalRestRanges([[20, 10]], 48), undefined);
  assert.equal(sanitizeNaturalRestRanges([], 48), undefined);

  const dir = await makeTempDir(t, "s28-p1-1-natural-rest-");
  const cfgFile = path.join(dir, "rest-stub-cfg.json");
  const realPython = (await runExec("which", ["python3"])).stdout.trim();
  const stubPy = path.join(dir, "rest-lip-python.py");

  // 伪口型引擎：48 帧（2.0s@24fps）中
  // - 帧 0..33：活跃发声口型（外边透明、内部亮暗交替模拟口型开合，确保 mouthRoi 动态检测与普通合成验证均满足）；
  // - 帧 34..35：2 帧低权重余弦过渡帧（低 alpha + 颜色贴近原画，验证 naturalRest 余弦过渡分支）；
  // - 帧 36..47：尾段 12 帧全透明 alpha=0 静音自然闭唇回归帧；
  // 通过 cfg 控制是否上报 natural_rest_ranges（正例乱序重叠 [[36, 48], [34, 38]]；反例不声明）。
  await writeFile(
    stubPy,
    `#!${realPython}
import json, subprocess, sys
from pathlib import Path

CFG_PATH = ${JSON.stringify(cfgFile)}

def parse_kv(argv):
    out = {}
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok == "--probe-speaker-only":
            out["__probe__"] = True
            i += 1
        elif tok.startswith("--") and i + 1 < len(argv) and not argv[i + 1].startswith("--"):
            out[tok] = argv[i + 1]
            i += 2
        else:
            i += 1
    return out

def build_overlay(ffmpeg, overlay_out, total_frames, roi_w, roi_h):
    # 生成精确 48 帧 RGBA 帧序列：外圈 alpha=0，内框 [12..68) x [10..50) 按帧阶段输出活跃/低权过渡/全透明
    proc = subprocess.Popen(
        [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
            "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{roi_w}x{roi_h}", "-r", "24",
            "-i", "pipe:0",
            "-c:v", "png", "-compression_level", "1", "-pix_fmt", "rgba",
            "-f", "mov", overlay_out,
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    assert proc.stdin is not None
    transparent_frame = bytes(roi_w * roi_h * 4)

    def make_box_frame(base_r, base_g, base_b, a, grad=1):
        buf = bytearray(roi_w * roi_h * 4)
        for y in range(10, 50):
            row_base = y * roi_w * 4
            for x in range(12, 68):
                off = row_base + x * 4
                # 添加空间梯度模拟真实嘴唇纹理（mouthLumaStd > 10），不触发纯平色块损坏告警
                delta = ((x - 12) - 28) * grad + ((y - 10) - 20) * grad
                buf[off] = max(0, min(255, base_r + delta))
                buf[off + 1] = max(0, min(255, base_g + delta))
                buf[off + 2] = max(0, min(255, base_b + delta))
                buf[off + 3] = a
        return bytes(buf)

    bright_mouth = make_box_frame(205, 202, 200, 220, grad=1)
    dark_mouth = make_box_frame(58, 56, 54, 220, grad=1)
    # 极低权重余弦斜坡过渡帧（alpha=6, 3）：使 |predicted - base| < 6（expected < 4），精确走 naturalRest 余弦过渡分支
    ramp_frame_1 = make_box_frame(140, 130, 125, 6, grad=0)
    ramp_frame_2 = make_box_frame(140, 130, 125, 3, grad=0)

    tail_transparent = 12
    ramp_frames = 2
    active_end = max(0, total_frames - tail_transparent - ramp_frames)
    for idx in range(total_frames):
        if idx < active_end:
            proc.stdin.write(bright_mouth if (idx % 4) < 2 else dark_mouth)
        elif idx == active_end:
            proc.stdin.write(ramp_frame_1)
        elif idx == active_end + 1:
            proc.stdin.write(ramp_frame_2)
        else:
            proc.stdin.write(transparent_frame)
    proc.stdin.close()
    err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"overlay encode failed rc={rc}: {err}")

def handle(req_argv):
    kv = parse_kv(req_argv)
    if kv.get("__probe__"):
        return {
            "probe_only": True,
            "has_face": True,
            "face_frames": 3,
            "sampled_frames": 3,
            "is_non_speaker_broll": False,
            "reason_code": "SPEAKER_DETECTED",
        }
    cfg = json.loads(Path(CFG_PATH).read_text("utf-8"))
    target_video = kv["--target-video"]
    overlay_out = kv["--overlay-out"]
    report_json = kv.get("--report-json")
    ffmpeg = kv.get("--ffmpeg", "ffmpeg")
    nb = subprocess.check_output(
        ["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
         "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", target_video],
        text=True,
    ).strip()
    total_frames = int(nb.splitlines()[0])
    roi = {"x": 240, "y": 140, "width": 80, "height": 60}
    build_overlay(ffmpeg, overlay_out, total_frames, roi["width"], roi["height"])
    res = {
        "applied": True,
        "status": "applied",
        "roi": roi,
        "overlay_file": overlay_out,
        "frame_stats": {"total": total_frames, "active": total_frames, "fallback": 0},
        "qc": {"mean_seam_l1": 3.5, "mean_open_voiced_px": 6.2, "mean_open_silent_px": 0.3},
        "warnings": [],
    }
    if cfg.get("declareNaturalRest"):
        # 故意以乱序重叠区间返回，验证 lip-sync.ts + lip-contract.ts 排序合并归一化为 [[34, 48]]
        res["natural_rest_ranges"] = [[total_frames - 12, total_frames], [total_frames - 14, total_frames - 10]]
    if report_json:
        Path(report_json).write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
    return res

if "--session" in sys.argv[1:]:
    for req_idx, line in enumerate(sys.stdin):
        line = line.strip()
        if not line:
            continue
        print(json.dumps({"request": req_idx, "result": handle(json.loads(line))}, ensure_ascii=False), flush=True)
else:
    raw = sys.argv[1:]
    if raw and raw[0] == "-I":
        raw = raw[2:]
    print(json.dumps(handle(raw), ensure_ascii=False), flush=True)
`,
    "utf8",
  );
  await chmod(stubPy, 0o755);

  const prevPy = process.env.FRAME_LIP_PYTHON;
  const prevScript = process.env.FRAME_LIP_SCRIPT;
  const prevOnnx = process.env.FRAME_LIP_FACE_ONNX;
  const prevAsr = process.env.FRAME_ASR_MODEL_DIR;
  delete process.env.FRAME_LIP_SCRIPT;
  delete process.env.FRAME_LIP_FACE_ONNX;
  delete process.env.FRAME_ASR_MODEL_DIR;
  process.env.FRAME_LIP_PYTHON = stubPy;
  t.after(() => {
    if (prevPy === undefined) delete process.env.FRAME_LIP_PYTHON;
    else process.env.FRAME_LIP_PYTHON = prevPy;
    if (prevScript === undefined) delete process.env.FRAME_LIP_SCRIPT;
    else process.env.FRAME_LIP_SCRIPT = prevScript;
    if (prevOnnx === undefined) delete process.env.FRAME_LIP_FACE_ONNX;
    else process.env.FRAME_LIP_FACE_ONNX = prevOnnx;
    if (prevAsr === undefined) delete process.env.FRAME_ASR_MODEL_DIR;
    else process.env.FRAME_ASR_MODEL_DIR = prevAsr;
  });

  const runtime = await buildLocalRuntime(dir);
  t.after(() => runtime.close());
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-p1-1";
  const convId = service.createConversation(ownerId, { commandId: "conv-p1-1", title: "P1-1 silent_rest 验证" }).conversation.id;
  const convScope = { ownerId, conversationId: convId };
  const { workId } = seedConfirmedWork(db, NOW, convScope);

  const spkFile = path.join(dir, "spk.mp4");
  const refImgFile = path.join(dir, "ref.png");
  const narFile = path.join(dir, "nar-tail-silent.wav");
  // 使用中灰带自然正弦空间纹理的源画面（luma 围绕 128 波动，std≈14，避免纯单色触发 flatPatch，同时保证活跃亮/暗口型均具显著对比）
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=#808080:s=640x360:r=24:d=2.0,geq=lum='128+20*sin(X/8)*cos(Y/8)':cb=128:cr=128",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.0",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    spkFile,
  ]);
  await makePng(refImgFile, "0xffffff");
  // 配音 0.0..1.4s 持续发声（520Hz，RMS ~0.25），1.4..2.0s 尾部静音（匹配尾段 14 帧静息回归）
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.35*sin(2*PI*520*t)*lt(t\\,1.4)|0.35*sin(2*PI*520*t)*lt(t\\,1.4):s=48000:d=2.0",
    "-ac", "2", "-ar", "48000", narFile,
  ]);

  const spk = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "spk-rest", spkFile, "video/mp4", 2000);
  const refImg = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "ref-rest", refImgFile, "image/png", null);
  const nar = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "nar-rest", narFile, "audio/wav", 2000);

  const runCase = async (label: string, declareNaturalRest: boolean) => {
    await writeFile(cfgFile, JSON.stringify({ declareNaturalRest }));
    const req = createActiveRequest(db, ownerId, convId, `执行静音回归口型核验：${label}`);
    const inputs = [spk.ref, nar.ref];
    const renderParams: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
      assembly: "mixed_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["s0"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0 }],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 0.9 },
      lipSync: {
        enabled: true,
        identityReference: { artifactId: refImg.ref.artifactId, revisionId: refImg.ref.revisionId },
        segmentIndices: [0],
      },
    };
    const intent: ToolRenderProject = {
      workId,
      title: `silent_rest-${label}`,
      scope: "验证 natural_rest_ranges 跨包核验",
      purpose: "draft",
      inputSources: inputs,
      reviewInputs: [],
      operations: [{
        operationId: "cut",
        outputSlot: "video",
        inputs,
        parameters: renderParams,
        target: finalVideoTarget(`silent_rest-${label}`),
      }],
    };
    const probes = await probeRenderInputs(db, production.blobs, convScope, intent);
    const { run } = production.admitLocalRender(ownerId, convId, req, intent, probes);
    for (let i = 0; i < 20 && !["succeeded", "failed"].includes(service.getRun(ownerId, run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const att = attemptsFor(db, run.id).at(-1)!;
    const qc = parseFinishingQcReceipt(attemptOutput(db, att.id)?.detail);
    assert.ok(qc && qc.effectVerification && qc.lipSync);
    const finalOut = resolveRunFinalOutput(db, runRow(db, run.id));
    const mp4Path = production.blobs.filePath(finalOut.attemptOutput!.digest!);
    const facts = await probeVideoFile(mp4Path);
    const deliveryReport = await inspectDecodedFinalCut({
      filePath: mp4Path,
      runId: run.id,
      facts,
      blackIntervals: [],
      silenceIntervals: [{ startMs: 1400, endMs: 2000, durationMs: 600 }],
      allSilent: false,
      expectAudio: true,
      expectAudibleAudio: true,
      timelineSegments: [{
        shotIndex: 1,
        segmentId: "s0",
        kind: "video",
        timelineStartMs: 0,
        timelineEndMs: 2000,
        durationMs: 2000,
        inputSlot: 0,
        sourceStartMs: 0,
        originalGain: 0,
        sourceHasAudio: true,
      }],
      speechWords: [
        { text: "hello", startMs: 100, endMs: 600 },
        { text: "world", startMs: 700, endMs: 1300 },
      ],
      narration: { timelineStartMs: 0, gain: 0.9, durationMs: 2000 },
      lipSync: qc.lipSync,
      effectParameters: renderParams,
      effectVerification: qc.effectVerification,
      constraints: {
        visualFramesAllowed: true,
        transcriptAllowed: false,
        outboundRestricted: false,
        explicitVisualReviewRequested: true,
        explicitLipSyncRequested: true,
        ambiguousVisualTime: false,
        allowedFrameTimesMs: [],
        allowedFrameRangesMs: [],
        forbidsLocalCheck: false,
        watchOnly: false,
        confirmFirst: false,
        preserveOriginalAudio: false,
        lockedShotIndices: [],
        lockedRangesMs: [],
        lockedSegmentIds: [],
        reason: "测试授权查看画面与真口型",
      },
    });
    return { qc, deliveryReport };
  };

  // 正例：声明 natural_rest_ranges（覆盖 2 帧低权重余弦过渡 + 12 帧全透明尾帧）
  const positive = await runCase("declared", true);
  assert.deepEqual(positive.qc.lipSync!.segments[0]?.naturalRestRanges, [[34, 48]]);
  const posEff = positive.qc.effectVerification!.effects.find(e => e.kind === "lip" && e.index === 0)!;
  assert.deepEqual(positive.qc.effectVerification!.unexpected, [], "口外零污染不应出现 unexpected");
  assert.deepEqual(posEff.unverified, [], `声明 natural_rest_ranges 后 effect.unverified 必须为空，实测 ${JSON.stringify(posEff)}`);
  assert.deepEqual(posEff.fallback, [], "静音自然闭唇段不应误计入 fallback");
  assert.equal(verifiedCoverage(positive.qc.effectVerification, { kind: "lip", index: 0, requested: [0, 48] }), true);
  assert.equal(positive.deliveryReport.lipSyncAudit?.status, "ready_for_visual_review", JSON.stringify(positive.deliveryReport.lipSyncAudit));
  assert.equal(positive.deliveryReport.lipSyncAudit?.canVerifyWithFrames, true);

  // 反例：相同 2 帧低权重 + 12 帧透明尾帧，但未声明 natural_rest_ranges -> 100% 进 unverified 且拦截为 technical_unverified
  const negative = await runCase("undeclared", false);
  assert.equal(negative.qc.lipSync!.segments[0]?.naturalRestRanges, undefined);
  const negEff = negative.qc.effectVerification!.effects.find(e => e.kind === "lip" && e.index === 0)!;
  assert.ok(negEff.unverified.length > 0, `未声明 natural_rest_ranges 时透明尾帧必须进入 effect.unverified，实测 ${JSON.stringify(negEff)}`);
  assert.equal(verifiedCoverage(negative.qc.effectVerification, { kind: "lip", index: 0, requested: [0, 48] }), false);
  assert.equal(negative.deliveryReport.lipSyncAudit?.status, "technical_unverified", JSON.stringify(negative.deliveryReport.lipSyncAudit));
  assert.equal(negative.deliveryReport.lipSyncAudit?.canVerifyWithFrames, false);
});

// ============================================================================
// P2-1：StageChunkCachePool 并发淘汰 TOCTOU 回退与 EXDEV 低磁盘静默跳过写入
// ============================================================================

test("P2-1: StageChunkCachePool 命中时并发淘汰 ENOENT 无缝回退重编 + EXDEV 磁盘空间不足静默跳过入池不影响成片", async (t: TestContext) => {
  const dir = await makeTempDir(t, "s28-p2-1-stage-race-");
  const workRoot = path.join(dir, "work");
  const cacheRoot = path.join(workRoot, ".stage-cache");
  const srcA = path.join(dir, "a.mp4");
  const srcB = path.join(dir, "b.mp4");
  await writeFile(srcA, Buffer.alloc(1024, 0x33));
  await writeFile(srcB, Buffer.alloc(1024, 0x44));
  const slotPaths = new Map<number, string>([[0, srcA], [1, srcB]]);
  const runs = [
    { fileIndex: 0, kind: "video" as const, inputSlot: 0, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 0, timelineEndMs: 1000, frames: 24 },
    { fileIndex: 1, kind: "video" as const, inputSlot: 1, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 1000, timelineEndMs: 2000, frames: 24 },
  ];
  const strategy = {
    mode: "staged_lossless" as const,
    reason: "p2-1-test",
    hasPostConcatVisualLayers: true,
    estimatedDirectPeakMiB: 900,
    estimatedStagePeakMiB: 300,
    estimatedStageTempBytes: 8 * 1024 * 1024,
    estimatedOutputBytes: 4 * 1024 * 1024,
    batches: [
      { runIndices: [0], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
      { runIndices: [1], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
    ],
  };
  const params: Parameters<typeof renderMixedVideoStageChunks>[0]["parameters"] = {
    assembly: "mixed_concat",
    format: "mp4",
    width: 640,
    height: 360,
    fps: 24,
    segmentIds: ["s0", "s1"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 0 },
    ],
  };

  const pool = new StageChunkCachePool(2, 60_000);
  t.after(() => pool.clear());

  let encodeCount = 0;
  const fakeEncode: Parameters<typeof renderMixedVideoStageChunks>[0]["runFfmpeg"] = async (args) => {
    encodeCount += 1;
    await writeFile(args.at(-1)!, Buffer.from(`chunk-body-${encodeCount}-${"x".repeat(256)}`));
    return { kind: "completed" };
  };

  // 先冷编写入缓存池
  const cold = await renderMixedVideoStageChunks({
    workRoot, attemptId: "p2-cold", attemptDir: path.join(workRoot, "p2-cold"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-race", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(cold.ok, true);
  await cold.cleanup();
  await pool.commit(cold.cacheSnapshot!);

  // 1) 模拟并发淘汰/TTL 过期 TOCTOU：在 link 时源缓存文件突然消失（ENOENT）-> 不抛错、清理残留并无缝回退至 FFmpeg 重编
  const evictedDuringLink = await renderMixedVideoStageChunks({
    workRoot, attemptId: "p2-toctou", attemptDir: path.join(workRoot, "p2-toctou"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: {
      pool,
      scope: "scope-race",
      cacheRoot,
      linkImpl: async (src, dst) => {
        if (src.includes("p2-cold")) {
          const err = new Error("ENOENT: simulated concurrent eviction") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        const { link } = await import("node:fs/promises");
        await link(src, dst);
      },
    },
    runFfmpeg: fakeEncode,
  });
  assert.equal(evictedDuringLink.ok, true, "并发淘汰 ENOENT 必须无缝回退重编，绝不可令渲染失败");
  assert.equal(evictedDuringLink.reusedChunkCount, 0);
  assert.equal(evictedDuringLink.encodedChunkCount, 2);
  await evictedDuringLink.cleanup();
  await disposeStageChunkSnapshot(evictedDuringLink.cacheSnapshot);

  // 2) 落盘入池时模拟 EXDEV（无法硬链接需退回 copyFile）且磁盘余量不足 -> 静默跳过缓存写入，不留空目录，且本次成片交付不受影响
  const exdevLowDisk = await renderMixedVideoStageChunks({
    workRoot, attemptId: "p2-exdev-lowdisk", attemptDir: path.join(workRoot, "p2-exdev-lowdisk"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: {
      pool,
      scope: "scope-exdev",
      cacheRoot,
      minFreeMarginBytes: 64 * 1024 * 1024,
      linkImpl: async () => {
        const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      },
      // 模拟可用空间仅 1 MiB（小于 minFreeMarginBytes 64 MiB）
      statfsImpl: async () => ({ bavail: 1, bsize: 1024 * 1024 }),
    },
    runFfmpeg: fakeEncode,
  });
  assert.equal(exdevLowDisk.ok, true, "缓存入池空间不足时不得阻断本次渲染交付");
  assert.equal(exdevLowDisk.encodedChunkCount, 2);
  assert.equal(exdevLowDisk.cacheSnapshot, undefined, "空间不足跳过全部入池后不应返回空快照");
  assert.equal(existsSync(path.join(cacheRoot, "p2-exdev-lowdisk")), false, "跳过缓存写入后不得残留空快照目录");
  await exdevLowDisk.cleanup();
});
