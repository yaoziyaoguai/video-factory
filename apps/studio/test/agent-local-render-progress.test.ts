import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  type SpawnedTrack = Parameters<NonNullable<NonNullable<Parameters<typeof runMonitoredFfmpeg>[2]>["onSpawn"]>>[0];
  const spawnedChildren = new Set<SpawnedTrack>();
  t.after(async () => {
    const pendingExits: Promise<void>[] = [];
    for (const tracked of spawnedChildren) {
      if (tracked.child.exitCode === null && tracked.child.signalCode === null) {
        tracked.child.kill("SIGKILL");
        pendingExits.push(tracked.done);
      }
    }
    await Promise.allSettled(pendingExits);
    await rm(dir, { recursive: true, force: true });
  });

  // 捕获真实 setTimeout 仅用于阶段握手等待与测试兜底超时，与受控看门狗时钟完全解耦，彻底消除 macOS 子进程冷启动竞速。
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const writeNodeScript = (name: string, body: string): string => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!${process.execPath}\nsetTimeout(() => process.exit(99), 30_000);\n${body}\n`, "utf8");
    chmodSync(file, 0o755);
    return file;
  };
  const signalGo = (file: string): void => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, "1", "utf8");
    renameSync(tmp, file);
  };
  const waitFile = async (file: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(file)) {
      if (Date.now() >= deadline) {
        assert.fail(`等待子进程就绪文件超时（${timeoutMs}ms）：${file}`);
      }
      await new Promise<void>(resolve => { realSetTimeout(resolve, 10); });
    }
  };
  // onSpawn 回调注册在 runMonitoredFfmpeg 绑定 stdout data 监听之后，因此 waitStdout 返回时，
  // 真实 stdout 字节已先经过 FfmpegProgressTracker.feed 与看门狗重装逻辑。
  const createStdoutObserver = () => {
    let buffer = "";
    let pid: number | null = null;
    const listeners = new Set<() => void>();
    const onSpawn = (tracked: SpawnedTrack) => {
      spawnedChildren.add(tracked);
      if (typeof tracked.child.pid === "number") {
        pid = tracked.child.pid;
      }
      tracked.child.stdout?.on("data", (chunk: Buffer | string) => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        for (const fn of [...listeners]) fn();
      });
    };
    const waitStdout = (pattern: RegExp, label: string, timeoutMs = 15_000): Promise<void> => {
      if (pattern.test(buffer)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = realSetTimeout(() => {
          listeners.delete(check);
          reject(new Error(`等待子进程 stdout 阶段输出超时（${timeoutMs}ms，${label}），当前累计输出：${JSON.stringify(buffer)}`));
        }, timeoutMs);
        const check = () => {
          if (!pattern.test(buffer)) return;
          realClearTimeout(timer);
          listeners.delete(check);
          resolve();
        };
        listeners.add(check);
      });
    };
    return { onSpawn, waitStdout, pid: () => pid };
  };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // A) 持续有真实 frame/out_time 推进：每步推进 500ms（< 700ms 停滞门槛），累计 1500ms（> 700ms），必须顺利完成
    const step2Go = path.join(dir, "adv-step2.go");
    const step3Go = path.join(dir, "adv-step3.go");
    const step4Go = path.join(dir, "adv-step4.go");
    const advancing = writeNodeScript("advancing.cjs", `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      if (!args.includes("-progress")) process.exit(2);
      const emit = (step) => process.stdout.write("frame=" + step + "\\nout_time_us=" + (step * 100000) + "\\nprogress=continue\\n");
      emit(1);
      let stage = 1;
      const gates = [null, null, ${JSON.stringify(step2Go)}, ${JSON.stringify(step3Go)}, ${JSON.stringify(step4Go)}];
      const timer = setInterval(() => {
        const next = stage + 1;
        if (!fs.existsSync(gates[next])) return;
        stage = next;
        if (stage < 4) {
          emit(stage);
        } else {
          clearInterval(timer);
          process.stdout.write("frame=4\\nout_time_us=400000\\nprogress=end\\n");
          process.exit(0);
        }
      }, 10);
    `);
    const advObs = createStdoutObserver();
    const okPromise = runMonitoredFfmpeg(advancing, ["-y", "dummy.mp4"], { stallTimeoutMs: 700, onSpawn: advObs.onSpawn });
    await advObs.waitStdout(/frame=1\nout_time_us=100000\nprogress=continue\n/, "advancing step 1");
    const advPid = advObs.pid();
    assert.ok(advPid !== null && isPidAlive(advPid), "阶段 1 真实子进程应存活");
    let simulatedElapsedMs = 0;
    t.mock.timers.tick(500);
    simulatedElapsedMs += 500;
    assert.equal(isPidAlive(advPid), true, "阶段 1 推进 500ms（< 700ms）后子进程必须仍存活");
    signalGo(step2Go);
    await advObs.waitStdout(/frame=2\nout_time_us=200000\nprogress=continue\n/, "advancing step 2");
    t.mock.timers.tick(500);
    simulatedElapsedMs += 500;
    assert.equal(isPidAlive(advPid), true, "阶段 2 累计 1000ms（> 700ms）因真实进展重置看门狗后仍须存活");
    signalGo(step3Go);
    await advObs.waitStdout(/frame=3\nout_time_us=300000\nprogress=continue\n/, "advancing step 3");
    t.mock.timers.tick(500);
    simulatedElapsedMs += 500;
    assert.equal(isPidAlive(advPid), true, "阶段 3 累计 1500ms（> 700ms）因真实进展重置看门狗后仍须存活");
    signalGo(step4Go);
    const okRes = await okPromise;
    assert.equal(okRes.kind, "completed", `有持续真实进展超过短停滞门槛时应顺利完成: ${JSON.stringify(okRes)}`);
    assert.ok(simulatedElapsedMs >= 1200, `模拟执行时长(${simulatedElapsedMs}ms)应明显超过停滞门槛 700ms 仍持续运行至完成`);
    assert.equal(isPidAlive(advPid), false, "完成后的子进程必须已退出");

    // B) 重复心跳伪进展：先后收到两条仅增长 total_size、但 frame=1 / out_time_us=100000 不变的心跳，
    //    在 650ms 仍存活，到达 700ms 停滞门槛时必须被 SIGKILL（证明伪心跳未重置看门狗）
    const hb1Go = path.join(dir, "hb1.go");
    const hb2Go = path.join(dir, "hb2.go");
    const fakeHeartbeat = writeNodeScript("fake-heartbeat.cjs", `
      const fs = require("node:fs");
      process.stdout.write("frame=1\\nout_time_us=100000\\nprogress=continue\\n");
      let sent1 = false;
      let sent2 = false;
      setInterval(() => {
        if (!sent1 && fs.existsSync(${JSON.stringify(hb1Go)})) {
          sent1 = true;
          process.stdout.write("frame=1\\nout_time_us=100000\\nout_time_ms=100000\\nout_time=00:00:00.100000\\ntotal_size=1500\\nfps=24.0\\nprogress=continue\\n");
        }
        if (!sent2 && fs.existsSync(${JSON.stringify(hb2Go)})) {
          sent2 = true;
          process.stdout.write("frame=1\\nout_time_us=100000\\nout_time_ms=100000\\nout_time=00:00:00.100000\\ntotal_size=2000\\nfps=24.0\\nprogress=continue\\n");
        }
      }, 10);
    `);
    const fakeObs = createStdoutObserver();
    const fakePromise = runMonitoredFfmpeg(fakeHeartbeat, ["-y", "dummy.mp4"], { stallTimeoutMs: 700, onSpawn: fakeObs.onSpawn });
    await fakeObs.waitStdout(/frame=1\nout_time_us=100000\nprogress=continue\n/, "fake-heartbeat initial progress");
    const fakePid = fakeObs.pid();
    assert.ok(fakePid !== null && isPidAlive(fakePid));
    t.mock.timers.tick(350);
    signalGo(hb1Go);
    await fakeObs.waitStdout(/total_size=1500\nfps=24\.0\nprogress=continue\n/, "fake-heartbeat duplicate #1");
    t.mock.timers.tick(300);
    assert.equal(isPidAlive(fakePid), true, "到达 650ms（< 700ms）时不应提前终止");
    signalGo(hb2Go);
    await fakeObs.waitStdout(/total_size=2000\nfps=24\.0\nprogress=continue\n/, "fake-heartbeat duplicate #2");
    t.mock.timers.tick(50);
    const fakeRes = await fakePromise;
    assert.equal(fakeRes.kind, "failed", "重复心跳停滞应记 failed");
    assert.match(fakeRes.detail ?? "", /无真实进展.*frame=1.*out_time=0\.10s/);
    assert.equal(isPidAlive(fakePid), false, "停滞子进程必须已彻底终止");

    // C) 静默挂死：无任何 stdout 输出，499ms 仍存活，到达 500ms 停滞门槛必须被终止
    const silentReady = path.join(dir, "silent.ready");
    const silentHang = writeNodeScript("silent-hang.cjs", `
      const fs = require("node:fs");
      const tmp = ${JSON.stringify(`${silentReady}.tmp`)};
      fs.writeFileSync(tmp, String(process.pid), "utf8");
      fs.renameSync(tmp, ${JSON.stringify(silentReady)});
      setInterval(() => {}, 1000);
    `);
    const silentObs = createStdoutObserver();
    const silentPromise = runMonitoredFfmpeg(silentHang, ["-y", "dummy.mp4"], { stallTimeoutMs: 500, onSpawn: silentObs.onSpawn });
    await waitFile(silentReady);
    const silentPid = Number(readFileSync(silentReady, "utf8"));
    assert.equal(isPidAlive(silentPid), true);
    t.mock.timers.tick(499);
    assert.equal(isPidAlive(silentPid), true, "静默挂死在 499ms（< 500ms）不应提前终止");
    t.mock.timers.tick(1);
    const silentRes = await silentPromise;
    assert.equal(silentRes.kind, "failed");
    assert.match(silentRes.detail ?? "", /无真实进展.*frame=0/);
    assert.equal(isPidAlive(silentPid), false, "静默停滞子进程必须已彻底终止");

    // D) 显式 hardTimeoutMs=650 保留：即使在 0ms/300ms/600ms 持续收到真实增长进度，到达 650ms 硬上限仍必须终止
    const hardStep2Go = path.join(dir, "hard-step2.go");
    const hardStep3Go = path.join(dir, "hard-step3.go");
    const hardAdvancing = writeNodeScript("hard-advancing.cjs", `
      const fs = require("node:fs");
      process.stdout.write("frame=1\\nout_time_us=100000\\nprogress=continue\\n");
      let sent2 = false;
      let sent3 = false;
      setInterval(() => {
        if (!sent2 && fs.existsSync(${JSON.stringify(hardStep2Go)})) {
          sent2 = true;
          process.stdout.write("frame=2\\nout_time_us=200000\\nprogress=continue\\n");
        }
        if (!sent3 && fs.existsSync(${JSON.stringify(hardStep3Go)})) {
          sent3 = true;
          process.stdout.write("frame=3\\nout_time_us=300000\\nprogress=continue\\n");
        }
      }, 10);
    `);
    const hardObs = createStdoutObserver();
    const hardPromise = runMonitoredFfmpeg(hardAdvancing, ["-y", "dummy.mp4"], { hardTimeoutMs: 650, onSpawn: hardObs.onSpawn });
    await hardObs.waitStdout(/frame=1\nout_time_us=100000\nprogress=continue\n/, "hard-advancing frame 1");
    const hardPid = hardObs.pid();
    assert.ok(hardPid !== null && isPidAlive(hardPid));
    t.mock.timers.tick(300);
    signalGo(hardStep2Go);
    await hardObs.waitStdout(/frame=2\nout_time_us=200000\nprogress=continue\n/, "hard-advancing frame 2");
    t.mock.timers.tick(300);
    assert.equal(isPidAlive(hardPid), true, "到达 600ms（< 650ms）时不应提前终止");
    signalGo(hardStep3Go);
    await hardObs.waitStdout(/frame=3\nout_time_us=300000\nprogress=continue\n/, "hard-advancing frame 3");
    t.mock.timers.tick(50);
    const hardRes = await hardPromise;
    assert.equal(hardRes.kind, "failed", "显式 hardTimeoutMs 必须保持总时长硬上限");
    assert.match(hardRes.detail ?? "", /超过显式超时上限/);
    assert.equal(isPidAlive(hardPid), false, "硬超时子进程必须已彻底终止");
  } finally {
    t.mock.timers.reset();
  }

  // E) AbortSignal 取消（真实时钟下）：立即终止并归类 terminated，且子进程被回收
  const cancelPidFile = path.join(dir, "cancel.pid");
  const cancellable = writeNodeScript("cancellable.cjs", `
    const fs = require("node:fs");
    const tmp = ${JSON.stringify(`${cancelPidFile}.tmp`)};
    fs.writeFileSync(tmp, String(process.pid), "utf8");
    fs.renameSync(tmp, ${JSON.stringify(cancelPidFile)});
    setInterval(() => {}, 1000);
  `);
  const cancelObs = createStdoutObserver();
  const ac = new AbortController();
  const cancelPromise = runMonitoredFfmpeg(cancellable, ["-y", "dummy.mp4"], { stallTimeoutMs: 5_000, signal: ac.signal, onSpawn: cancelObs.onSpawn });
  await waitFile(cancelPidFile);
  const cancelPid = Number(readFileSync(cancelPidFile, "utf8"));
  assert.equal(isPidAlive(cancelPid), true);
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
