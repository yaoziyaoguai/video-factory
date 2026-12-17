import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import {
  FfmpegProgressTracker,
  LocalRenderPort,
  parseFfmpegOutTimeUs,
  runMonitoredFfmpeg,
} from "../src/server/agent/local-render.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { attemptsFor, attemptOutput } from "../src/server/agent/production-store.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import { realRenderValidator } from "../src/server/agent/media-config.js";
import type { CreativeRunner } from "../src/server/agent/creative-runner.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { CreativeProjectContent, ProductionIntent, RenderParameters } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { admitLocalIntent } from "./helpers/tool-args.js";

const runExec = promisify(execFile);
const staticClock = () => "2026-12-17T08:30:00.000Z";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("1. FfmpegProgressTracker 仅认严格递增的 frame/out_time，拒绝重复心跳、0 值、N/A 与无关字段", () => {
  assert.equal(parseFfmpegOutTimeUs("1916667"), 1_916_667);
  assert.equal(parseFfmpegOutTimeUs("00:01:02.500000"), 62_500_000);
  assert.equal(parseFfmpegOutTimeUs("N/A"), null);
  assert.equal(parseFfmpegOutTimeUs("-5000"), null);

  const tracker = new FfmpegProgressTracker();
  // 初始 0 值与纯心跳不能推进
  assert.equal(tracker.feed("frame=0\nout_time_us=0\nout_time=00:00:00.000000\nprogress=continue\n"), false);
  assert.equal(tracker.feed("fps=24.0\nspeed=1.0x\ntotal_size=99999\nprogress=continue\n"), false);
  assert.equal(tracker.feed("out_time_us=N/A\nframe=-1\n"), false);

  // 分块截断的真实前向进展可以推进
  assert.equal(tracker.feed("frame=1"), false);
  assert.equal(tracker.feed("2\nout_time_us=500000\nprogress=continue\n"), true);
  assert.deepEqual(tracker.snapshot(), { bestFrame: 12, bestOutTimeUs: 500_000 });

  // 重复同一值或倒退绝不推进
  assert.equal(tracker.feed("frame=12\nout_time_us=500000\nout_time_ms=500000\nout_time=00:00:00.500000\nprogress=continue\n"), false);
  assert.equal(tracker.feed("frame=11\nout_time_us=400000\nprogress=continue\n"), false);

  // 仅 out_time 推进或仅 frame 推进均识别为真实进展
  assert.equal(tracker.feed("out_time=00:00:01.250000\n"), true);
  assert.deepEqual(tracker.snapshot(), { bestFrame: 12, bestOutTimeUs: 1_250_000 });
  assert.equal(tracker.feed("frame=13\n"), true);
  assert.deepEqual(tracker.snapshot(), { bestFrame: 13, bestOutTimeUs: 1_250_000 });
});

test("2. runMonitoredFfmpeg 真实子进程实测：有进展超过短门槛继续完成，重复心跳/静默停滞会停，显式硬超时与取消均保留", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-render-prog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeShScript = (name: string, body: string): string => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf8");
    chmodSync(file, 0o755);
    return file;
  };

  // A) 持续有真实 frame/out_time 推进，总时长 ~2000ms > 700ms 停滞门槛（留足 macOS 新脚本首次 execve 余量），必须顺利完成
  // 注意使用外部 /usr/bin/printf 避免 macOS /bin/sh 在管道模式下 4KiB 块缓冲（真实 ffmpeg 每块都会 avio_flush）。
  const advancing = writeShScript("advancing.sh", `
    has_prog=0
    for arg in "$@"; do
      if [ "$arg" = "-progress" ]; then has_prog=1; fi
    done
    if [ "$has_prog" -ne 1 ]; then exit 2; fi
    step=1
    while [ "$step" -le 10 ]; do
      us=$((step * 100000))
      /usr/bin/printf 'frame=%s\\nout_time_us=%s\\nprogress=continue\\n' "$step" "$us"
      step=$((step + 1))
      sleep 0.16
    done
    /usr/bin/printf 'progress=end\\n'
    exit 0
  `);
  const okStart = Date.now();
  const okRes = await runMonitoredFfmpeg(advancing, ["-y", "dummy.mp4"], { stallTimeoutMs: 700 });
  const okElapsed = Date.now() - okStart;
  assert.equal(okRes.kind, "completed", `有持续真实进展超过短停滞门槛时应顺利完成: ${JSON.stringify(okRes)}`);
  assert.ok(okElapsed >= 1200, `总执行时长(${okElapsed}ms)应明显超过停滞门槛 700ms 仍持续运行至完成`);

  // B) 重复心跳伪进展：每隔 60ms 重复输出相同的 frame=1 / out_time_us=100000 / progress=continue，必须在 ~700ms 被停滞超时杀死
  const fakeHeartbeatPidFile = path.join(dir, "fake.pid");
  const fakeHeartbeat = writeShScript("fake-heartbeat.sh", `
    /usr/bin/printf '%s' "$$" > ${JSON.stringify(fakeHeartbeatPidFile)}
    /usr/bin/printf 'frame=1\\nout_time_us=100000\\nprogress=continue\\n'
    bytes=1000
    while true; do
      bytes=$((bytes + 500))
      /usr/bin/printf 'frame=1\\nout_time_us=100000\\nout_time_ms=100000\\nout_time=00:00:00.100000\\ntotal_size=%s\\nfps=24.0\\nprogress=continue\\n' "$bytes"
      sleep 0.06
    done
  `);
  const fakeStart = Date.now();
  const fakeRes = await runMonitoredFfmpeg(fakeHeartbeat, ["-y", "dummy.mp4"], { stallTimeoutMs: 700 });
  const fakeElapsed = Date.now() - fakeStart;
  assert.equal(fakeRes.kind, "failed", "重复心跳停滞应记 failed");
  assert.match(fakeRes.detail ?? "", /无真实进展.*frame=1.*out_time=0\.10s/);
  assert.ok(fakeElapsed < 3500, `重复心跳停滞应按门槛及时终止，实际耗时 ${fakeElapsed}ms`);
  assert.equal(isPidAlive(Number(readFileSync(fakeHeartbeatPidFile, "utf8"))), false, "停滞子进程必须已彻底终止");

  // C) 静默挂死：无任何输出，必须在停滞门槛内被终止
  const silentHang = writeShScript("silent-hang.sh", `while true; do sleep 1; done`);
  const silentRes = await runMonitoredFfmpeg(silentHang, ["-y", "dummy.mp4"], { stallTimeoutMs: 500 });
  assert.equal(silentRes.kind, "failed");
  assert.match(silentRes.detail ?? "", /无真实进展.*frame=0/);

  // D) 显式 hardTimeoutMs 保留：即使持续真实增长，到达显式硬上限仍必须终止
  const hardAdvancing = writeShScript("hard-advancing.sh", `
    step=1
    while true; do
      us=$((step * 100000))
      /usr/bin/printf 'frame=%s\\nout_time_us=%s\\nprogress=continue\\n' "$step" "$us"
      step=$((step + 1))
      sleep 0.08
    done
  `);
  const hardRes = await runMonitoredFfmpeg(hardAdvancing, ["-y", "dummy.mp4"], { hardTimeoutMs: 650 });
  assert.equal(hardRes.kind, "failed", "显式 hardTimeoutMs 必须保持总时长硬上限");
  assert.match(hardRes.detail ?? "", /超过显式超时上限/);

  // E) AbortSignal 取消：立即终止并归类 terminated，且子进程被回收
  const cancelPidFile = path.join(dir, "cancel.pid");
  const cancellable = writeShScript("cancellable.sh", `
    printf '%s' "$$" > ${JSON.stringify(cancelPidFile)}
    while true; do sleep 1; done
  `);
  const ac = new AbortController();
  const cancelPromise = runMonitoredFfmpeg(cancellable, ["-y", "dummy.mp4"], { stallTimeoutMs: 5_000, signal: ac.signal });
  for (let i = 0; i < 100 && !existsSync(cancelPidFile); i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(existsSync(cancelPidFile), true);
  const cancelPid = Number(readFileSync(cancelPidFile, "utf8"));
  ac.abort();
  const cancelRes = await cancelPromise;
  assert.equal(cancelRes.kind, "terminated");
  assert.equal(isPidAlive(cancelPid), false, "取消后子进程必须已退出");
});

test("3. LocalRenderPort 端到端：默认按进展续命超过 10 分钟、重复心跳停滞落 failed、显式 timeoutMs 生效、隔离 code_project 仍守 10 分钟边界", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-render-port-prog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sampleClip = path.join(dir, "sample.mp4");
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=1",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", sampleClip,
  ], { timeout: 30_000 });
  const clipBuf = readFileSync(sampleClip);

  const makeRuntime = async (
    sub: string,
    createPort: (db: ReturnType<typeof openAgentDatabase>, blobs: ProductionBlobs, workRoot: string) => LocalRenderPort,
  ) => {
    const rtDir = path.join(dir, sub);
    const workRoot = path.join(rtDir, "work");
    const runtime = await createAgentRuntime({
      dataDir: rtDir,
      skillsRoot: defaultSkillsRoot,
      host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
      models: [{
        binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "rev-1" },
        name: "Faux", kind: "text", features: ["chat", "tools"], availability: "configured",
        verificationNote: "offline", isDefault: true,
      }],
      defaultModelId: FAUX_TEXT_MODEL,
      clock: staticClock,
      media: {
        autoStart: false,
        factory: (db, blobs) => ({
          port: createPort(db, blobs, workRoot),
          catalog: () => ({
            "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: true },
            "render:code_project": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: false },
          }),
          models: () => [],
        }),
      },
    });
    t.after(() => runtime.close());
    return { runtime, workRoot };
  };

  const seedRenderRun = async (runtime: Awaited<ReturnType<typeof createAgentRuntime>>, cmdId: string) => {
    const conv = runtime.service.createConversation("local-owner", { commandId: `${cmdId}-c`, title: cmdId }).conversation;
    const work = seedConfirmedWork(runtime.database, staticClock(), { ownerId: "local-owner", conversationId: conv.id }, cmdId);
    const blob = runtime.production!.blobs.persist("local-owner", conv.id, clipBuf, "video/mp4", 1000);
    const content = { format: "media" as const, blobId: blob.id, mimeType: "video/mp4" as const, durationMs: 1000 };
    const artifactId = newAgentId("art");
    const revisionId = newAgentId("rev");
    const now = staticClock();
    runtime.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)",
    ).run(artifactId, conv.id, "local-owner", "测试片", "video", revisionId, nextSeq(runtime.database, "artifacts", conv.id), now, now);
    runtime.database.prepare(
      "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)",
    ).run(revisionId, artifactId, digestOf(content), canonicalJson(content), now);
    const ref = { kind: "artifact_revision" as const, artifactId, revisionId, digest: digestOf(content) };
    const intent: ProductionIntent = {
      workId: work.workId,
      title: "拼接",
      inputSources: [ref],
      reviewInputs: [work.reviewInput],
      purpose: "production",
      scope: "验证本地渲染超时策略",
      operations: [{
        operationId: "render",
        outputSlot: "final",
        kind: "render",
        model: null,
        inputs: [ref],
        maxCreateAttempts: 1,
        parameters: { assembly: "ordered_concat", format: "mp4", width: 640, height: 360, fps: 24 } satisfies Extract<RenderParameters, { assembly: "ordered_concat" }>,
      }],
      finalOutput: { operationId: "render", outputSlot: "final" },
      outputTarget: finalVideoTarget(),
      maxSpend: { currency: "CNY", amountMinor: 0 },
    };
    return (await admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conv.id }, intent)).run.id;
  };

  // A) 显式 timeoutMs 保留：即使持续输出递增进度，仍按显式 250ms 终止并写 failed 收据
  const explicitWrapper = path.join(dir, "explicit-advancing.cjs");
  writeFileSync(explicitWrapper, `#!${process.execPath}
    let f = 0;
    setInterval(() => {
      f += 1;
      process.stdout.write("frame=" + f + "\\nout_time_us=" + (f * 100000) + "\\nprogress=continue\\n");
    }, 40);
  `, "utf8");
  chmodSync(explicitWrapper, 0o755);
  {
    const { runtime } = await makeRuntime("explicit", (db, blobs, workRoot) =>
      new LocalRenderPort(db, blobs, staticClock, { workRoot, ffmpegPath: explicitWrapper, timeoutMs: 250 }),
    );
    const runId = await seedRenderRun(runtime, "explicit");
    await runtime.worker!.pollOnce();
    const run = runtime.service.getRun("local-owner", runId);
    assert.equal(run.state, "failed");
    assert.match(run.issue?.message ?? "", /超过显式超时上限/);
  }

  // B) 默认模式（省略 timeoutMs）：有真实进展跨过 14 分钟模拟时长（> 原 10 分钟硬顶）继续完成并产有效 MP4
  const step1Flag = path.join(dir, "step1.done");
  const step2Go = path.join(dir, "step2.go");
  const step2Flag = path.join(dir, "step2.done");
  const finishGo = path.join(dir, "finish.go");
  const longProgressWrapper = path.join(dir, "long-progress.cjs");
  writeFileSync(longProgressWrapper, `#!${process.execPath}
    const fs = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const args = process.argv.slice(2);
    // 仅对包含 -filter_complex 的主拼接分支做分步推进；终剪 QC 的 blackdetect 直接透传真 ffmpeg。
    if (!args.includes("-filter_complex")) {
      const r = spawnSync("ffmpeg", args, { stdio: "inherit" });
      process.exit(r.status ?? 1);
    }
    process.stdout.write("frame=10\\nout_time_us=416667\\nprogress=continue\\n");
    fs.writeFileSync(${JSON.stringify(step1Flag)}, "1");
    const poll1 = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(step2Go)})) return;
      clearInterval(poll1);
      process.stdout.write("frame=20\\nout_time_us=833333\\nprogress=continue\\n");
      fs.writeFileSync(${JSON.stringify(step2Flag)}, "1");
      const poll2 = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(finishGo)})) return;
        clearInterval(poll2);
        const r = spawnSync("ffmpeg", args, { stdio: "inherit" });
        process.exit(r.status ?? 1);
      }, 15);
    }, 15);
  `, "utf8");
  chmodSync(longProgressWrapper, 0o755);
  {
    const { runtime } = await makeRuntime("default-long", (db, blobs, workRoot) =>
      new LocalRenderPort(db, blobs, staticClock, { workRoot, ffmpegPath: longProgressWrapper }),
    );
    const runId = await seedRenderRun(runtime, "default-long");
    const realSetTimeout = globalThis.setTimeout;
    const waitFile = async (file: string) => {
      for (let i = 0; i < 200 && !existsSync(file); i++) {
        await new Promise(resolve => realSetTimeout(resolve, 15));
      }
      assert.equal(existsSync(file), true, `等待信号文件超时: ${file}`);
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const pending = runtime.worker!.pollOnce();
      await waitFile(step1Flag);
      await new Promise(resolve => realSetTimeout(resolve, 40));
      // 推进 7 分钟（< 10 分钟），触发第二次真实进展重置看门狗
      t.mock.timers.tick(7 * 60_000);
      writeFileSync(step2Go, "go");
      await waitFile(step2Flag);
      await new Promise(resolve => realSetTimeout(resolve, 40));
      // 再推进 7 分钟（累计 14 分钟 > 原 10 分钟硬上限），进程必须仍存活并完成真实编码
      t.mock.timers.tick(7 * 60_000);
      writeFileSync(finishGo, "go");
      // 放行终剪 QC 阶段正常定时器
      t.mock.timers.reset();
      await pending;
    } finally {
      t.mock.timers.reset();
    }
    const run = runtime.service.getRun("local-owner", runId);
    assert.equal(run.state, "succeeded", `持续有进展超过 14 分钟必须成功: ${run.issue?.message ?? ""}`);
    assert.equal(run.outputRevisions.length, 1);
  }

  // C) 默认模式（省略 timeoutMs）：重复相同心跳持续 10 分钟无真实进展，必须触发停滞超时并落 failed
  const stallStarted = path.join(dir, "stall.started");
  const stallWrapper = path.join(dir, "stall-heartbeat.cjs");
  writeFileSync(stallWrapper, `#!${process.execPath}
    const fs = require("node:fs");
    process.stdout.write("frame=5\\nout_time_us=200000\\nprogress=continue\\n");
    fs.writeFileSync(${JSON.stringify(stallStarted)}, "1");
    setInterval(() => {
      process.stdout.write("frame=5\\nout_time_us=200000\\nprogress=continue\\n");
    }, 30);
  `, "utf8");
  chmodSync(stallWrapper, 0o755);
  {
    const { runtime } = await makeRuntime("default-stall", (db, blobs, workRoot) =>
      new LocalRenderPort(db, blobs, staticClock, { workRoot, ffmpegPath: stallWrapper }),
    );
    const runId = await seedRenderRun(runtime, "default-stall");
    const realSetTimeout = globalThis.setTimeout;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const pending = runtime.worker!.pollOnce();
      for (let i = 0; i < 200 && !existsSync(stallStarted); i++) {
        await new Promise(resolve => realSetTimeout(resolve, 15));
      }
      assert.equal(existsSync(stallStarted), true);
      await new Promise(resolve => realSetTimeout(resolve, 80));
      // 期间重复心跳多次到达，但未增长；分两段推进过 10 分钟必须被停滞超时杀死
      t.mock.timers.tick(5 * 60_000);
      await new Promise(resolve => realSetTimeout(resolve, 80));
      t.mock.timers.tick(5 * 60_000 + 1000);
      t.mock.timers.reset();
      await pending;
    } finally {
      t.mock.timers.reset();
    }
    const run = runtime.service.getRun("local-owner", runId);
    const attempt = attemptsFor(runtime.database, runId).at(-1)!;
    const receipt = attemptOutput(runtime.database, attempt.id);
    assert.equal(run.state, "failed");
    assert.equal(receipt?.exit_kind, "failed");
    assert.match(run.issue?.message ?? "", /无真实进展.*frame=5/);
  }

  // D) 隔离 code_project 执行边界保持默认 10 分钟（600s）上限不变
  {
    let capturedCodeTimeoutSec: number | undefined;
    const fakeRunner: CreativeRunner = {
      imageId: async () => "sha256:test-image",
      transferFile: async () => ({ sizeBytes: 12 }),
      prepareInputs: async () => {},
      destroyWorkspace: async () => {},
      executeArgv: async (_ws: unknown, _argv: unknown, opts: { timeout: number }) => {
        capturedCodeTimeoutSec = opts.timeout;
        return { exitCode: 1 };
      },
    } as unknown as CreativeRunner;

    const { runtime } = await makeRuntime("code-boundary", (db, blobs, workRoot) =>
      new LocalRenderPort(db, blobs, staticClock, { workRoot }, fakeRunner),
    );
    const conv = runtime.service.createConversation("local-owner", { commandId: "code-c", title: "代码边界" }).conversation;
    const work = seedConfirmedWork(runtime.database, staticClock(), { ownerId: "local-owner", conversationId: conv.id }, "代码边界");
    const now = staticClock();
    const scriptBlob = runtime.production!.blobs.persist("local-owner", conv.id, Buffer.from("print('hi')\n"), "text/plain", null);
    const projArtId = newAgentId("art");
    const projRevId = newAgentId("rev");
    const projectContent: CreativeProjectContent = {
      format: "project",
      runtimeImage: "sha256:test-image",
      entrypoint: { argv: ["python3", "main.py"] },
      files: [{
        relativePath: "main.py",
        blobId: scriptBlob.id,
        digest: scriptBlob.digest,
        purpose: "entry",
        sizeBytes: scriptBlob.size_bytes,
        mimeType: "text/plain",
      }],
      dependencyLocks: [],
      timelineFiles: [],
      sourceRevisions: [],
    };
    runtime.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)",
    ).run(projArtId, conv.id, "local-owner", "测试工程", "project", work.workId, projRevId, nextSeq(runtime.database, "artifacts", conv.id), now, now);
    runtime.database.prepare(
      "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)",
    ).run(projRevId, projArtId, digestOf(projectContent), canonicalJson(projectContent), now);
    const projRef = { kind: "artifact_revision" as const, artifactId: projArtId, revisionId: projRevId, digest: digestOf(projectContent) };
    const intent: ProductionIntent = {
      workId: work.workId,
      title: "代码工程",
      inputSources: [projRef],
      reviewInputs: [work.reviewInput],
      purpose: "production",
      scope: "核对代码工程默认超时边界",
      operations: [{
        operationId: "code",
        outputSlot: "final",
        kind: "render",
        model: null,
        inputs: [],
        maxCreateAttempts: 1,
        parameters: {
          assembly: "code_project",
          projectRevision: { artifactId: projArtId, revisionId: projRevId },
          entrypoint: { argv: ["python3", "main.py"] },
          outputPath: "out.mp4",
          expectedMediaKind: "video",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
        },
      }],
      finalOutput: { operationId: "code", outputSlot: "final" },
      outputTarget: finalVideoTarget(),
      maxSpend: { currency: "CNY", amountMinor: 0 },
    };
    const runId = (await admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conv.id }, intent)).run.id;
    await runtime.worker!.pollOnce();
    assert.equal(capturedCodeTimeoutSec, 600, "隔离代码工程必须保持默认 600s（10 分钟）执行上限不变");
    assert.equal(runtime.service.getRun("local-owner", runId).state, "failed");
  }
});
