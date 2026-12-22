import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import {
  DEFAULT_FFMPEG_MEMORY_GUARD_THRESHOLDS,
  FfmpegMemoryGuardEvaluator,
  formatFfmpegMemoryGuardFailure,
  formatFfmpegMemoryGuardResubmitBlockedMessage,
  formatFfmpegMemoryGuardUserMessage,
  parseProcMeminfo,
  parseProcMemoryPressure,
  parseProcStatusVmRss,
  startFfmpegMemoryGuard,
  type FfmpegMemorySample,
} from "../src/server/agent/ffmpeg-memory-guard.js";
import { LocalRenderPort, runMonitoredFfmpeg } from "../src/server/agent/local-render.js";
import { realRenderValidator } from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { attemptOutput, attemptsFor } from "../src/server/agent/production-store.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { ProductionIntent, RenderParameters } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { admitLocalIntent } from "./helpers/tool-args.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeSample(overrides: Partial<FfmpegMemorySample> & { sampledAtMs: number; psiFullTotalUs: number }): FfmpegMemorySample {
  return {
    memTotalBytes: 7 * GiB,
    memAvailableBytes: 201 * MiB,
    childRssBytes: Math.round(2.76 * GiB),
    psiFullAvg10: 86,
    ...overrides,
  };
}

test("1. /proc 解析器：严格解析 MemAvailable、VmRSS、PSI memory full，保留合法零值并拒绝缺失或畸形数据", () => {
  // 北京 7GiB 线上实证格式
  const meminfo = [
    "MemTotal:        7340032 kB",
    "MemFree:           61440 kB",
    "MemAvailable:     205824 kB",
    "Buffers:            4096 kB",
  ].join("\n");
  assert.deepEqual(parseProcMeminfo(meminfo), {
    memTotalBytes: 7340032 * 1024,
    memAvailableBytes: 205824 * 1024,
  });
  // 合法零值 MemAvailable=0
  assert.deepEqual(parseProcMeminfo("MemTotal: 1024 kB\nMemAvailable: 0 kB\n"), {
    memTotalBytes: 1024 * 1024,
    memAvailableBytes: 0,
  });
  // 缺失 MemAvailable 或 MemTotal<=0 或畸形输入必须返回 null
  assert.equal(parseProcMeminfo("MemTotal: 7340032 kB\nMemFree: 1000 kB\n"), null);
  assert.equal(parseProcMeminfo("MemTotal: 0 kB\nMemAvailable: 0 kB\n"), null);
  assert.equal(parseProcMeminfo(""), null);

  // /proc/<pid>/status VmRSS
  const statusText = "Name:\tffmpeg\nState:\tR (running)\nVmPeak:\t 3100000 kB\nVmRSS:\t 2894069 kB\nThreads:\t6\n";
  assert.equal(parseProcStatusVmRss(statusText), 2894069 * 1024);
  assert.equal(parseProcStatusVmRss("VmRSS: 0 kB\n"), 0);
  assert.equal(parseProcStatusVmRss("Name:\tffmpeg\nVmSize:\t1000 kB\n"), null);
  assert.equal(parseProcStatusVmRss(""), null);

  // /proc/pressure/memory full 行
  const psiText = [
    "some avg10=92.14 avg60=45.20 avg300=12.10 total=182345678",
    "full avg10=86.00 avg60=38.50 avg300=10.20 total=154321000",
  ].join("\n");
  assert.deepEqual(parseProcMemoryPressure(psiText), {
    fullAvg10: 86,
    fullTotalUs: 154_321_000,
  });
  assert.deepEqual(parseProcMemoryPressure("full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"), {
    fullAvg10: 0,
    fullTotalUs: 0,
  });
  assert.equal(parseProcMemoryPressure("some avg10=80.00 avg60=40.00 avg300=10.00 total=999\n"), null);
  assert.equal(parseProcMemoryPressure("full avg10=NaN total=100\n"), null);
  assert.equal(parseProcMemoryPressure(""), null);
});

test("2. FfmpegMemoryGuardEvaluator：仅在持续归因内存危急时触发，正常高内存/瞬时尖峰/其它负载/旧尖峰回落/缺失数据绝不误杀", () => {
  // 2a. 北京 7GiB 线上实证（MemAvailable=201MiB、ffmpeg RSS=2.76GiB、PSI full 86% 持续增长 3 个窗口）-> 第 3 个窗口精确触发
  const evalCrisis = new FfmpegMemoryGuardEvaluator(4242);
  assert.equal(evalCrisis.observe(makeSample({ sampledAtMs: 0, psiFullTotalUs: 10_000_000, psiFullAvg10: 10 })), null);
  assert.equal(evalCrisis.observe(makeSample({ sampledAtMs: 2_000, psiFullTotalUs: 11_720_000, psiFullAvg10: 24 })), null);
  assert.equal(evalCrisis.observe(makeSample({ sampledAtMs: 4_000, psiFullTotalUs: 13_440_000, psiFullAvg10: 42 })), null);
  const triggered = evalCrisis.observe(makeSample({ sampledAtMs: 6_000, psiFullTotalUs: 15_160_000, psiFullAvg10: 86 }));
  assert.ok(triggered, "连续 3 个窗口持续满足整机低可用 + 本进程高 RSS + PSI full 高增长必须触发");
  assert.equal(triggered.pid, 4242);
  assert.equal(triggered.consecutiveCriticalSamples, DEFAULT_FFMPEG_MEMORY_GUARD_THRESHOLDS.consecutiveCriticalSamples);
  assert.ok(triggered.psiFullIntervalPct >= 85);
  const detail = formatFfmpegMemoryGuardFailure(triggered);
  assert.match(detail, /MemAvailable/);
  assert.match(detail, /RSS/);
  assert.match(detail, /PSI memory full/);
  assert.match(detail, /禁止自动重试/);
  assert.doesNotMatch(detail, /精简素材|缩减素材/);
  assert.match(detail, /原片已保留/);
  assert.match(detail, /资源恢复|内存恢复/);
  assert.match(detail, /尚未生成成片|未生成成片/);

  // 用户态文案：不得要求“精简素材”，需明确原片已保留、待资源恢复后再试、不能暗示已交付，且不暴露底层主机诊断
  const userMsg = formatFfmpegMemoryGuardUserMessage();
  const blockedMsg = formatFfmpegMemoryGuardResubmitBlockedMessage();
  for (const text of [userMsg, blockedMsg]) {
    assert.doesNotMatch(text, /精简素材|缩减素材/);
    assert.doesNotMatch(text, /\b(?:PID|PSI|MemAvailable|VmRSS|RSS|avg10)\b|\/proc\//i);
    assert.doesNotMatch(text, /已交付|已完成成片/);
    assert.match(text, /原片已保留/);
    assert.match(text, /资源恢复/);
    assert.match(text, /尚未生成成片/);
  }

  // 2b. 正常高内存制作不设硬上限：ffmpeg RSS 高达 4.5GiB，但主机 MemAvailable=1.5GiB 健康 -> 永不触发
  const evalHealthy = new FfmpegMemoryGuardEvaluator(4243);
  for (let i = 0; i < 6; i++) {
    assert.equal(evalHealthy.observe(makeSample({
      sampledAtMs: i * 2_000,
      memAvailableBytes: Math.round(1.5 * GiB),
      childRssBytes: Math.round(4.5 * GiB),
      psiFullAvg10: 86,
      psiFullTotalUs: 10_000_000 + i * 1_720_000,
    })), null);
  }

  // 2c. 其它负载导致主机危急（MemAvailable=180MiB + PSI 88%），但本 ffmpeg RSS 仅 220MiB 不显著 -> 绝不误杀
  const evalOtherLoad = new FfmpegMemoryGuardEvaluator(4244);
  for (let i = 0; i < 6; i++) {
    assert.equal(evalOtherLoad.observe(makeSample({
      sampledAtMs: i * 2_000,
      memAvailableBytes: 180 * MiB,
      childRssBytes: 220 * MiB,
      psiFullAvg10: 88,
      psiFullTotalUs: 20_000_000 + i * 1_760_000,
    })), null);
  }

  // 2d. 瞬时尖峰（2 个窗口危急后第 3 个窗口恢复正常，随后再出现 1 个窗口尖峰）-> streak 归零，绝不误杀
  const evalTransient = new FfmpegMemoryGuardEvaluator(4245);
  assert.equal(evalTransient.observe(makeSample({ sampledAtMs: 0, psiFullTotalUs: 1_000_000 })), null);
  assert.equal(evalTransient.observe(makeSample({ sampledAtMs: 2_000, psiFullTotalUs: 2_720_000 })), null);
  assert.equal(evalTransient.observe(makeSample({ sampledAtMs: 4_000, psiFullTotalUs: 4_440_000 })), null);
  // 第 3 窗口恢复
  assert.equal(evalTransient.observe(makeSample({ sampledAtMs: 6_000, memAvailableBytes: 1200 * MiB, psiFullTotalUs: 4_440_000, psiFullAvg10: 40 })), null);
  assert.equal(evalTransient.streak, 0);
  // 再来单个瞬时尖峰仍不触发
  assert.equal(evalTransient.observe(makeSample({ sampledAtMs: 8_000, psiFullTotalUs: 6_160_000 })), null);
  assert.equal(evalTransient.streak, 1);

  // 2e. 旧尖峰回落：avg10 仍为 70%，但 full.total 不再增长（delta=0）-> 绝不误杀
  const evalDecaying = new FfmpegMemoryGuardEvaluator(4246);
  for (let i = 0; i < 5; i++) {
    assert.equal(evalDecaying.observe(makeSample({
      sampledAtMs: i * 2_000,
      psiFullAvg10: 70,
      psiFullTotalUs: 50_000_000,
    })), null);
  }

  // 2f. 采样缺失（null）会重置连续计数与基线，绝不跨缺口误判或误杀
  const evalMissing = new FfmpegMemoryGuardEvaluator(4247);
  assert.equal(evalMissing.observe(makeSample({ sampledAtMs: 0, psiFullTotalUs: 1_000_000 })), null);
  assert.equal(evalMissing.observe(makeSample({ sampledAtMs: 2_000, psiFullTotalUs: 2_720_000 })), null);
  assert.equal(evalMissing.observe(makeSample({ sampledAtMs: 4_000, psiFullTotalUs: 4_440_000 })), null);
  assert.equal(evalMissing.observe(null), null);
  assert.equal(evalMissing.streak, 0);
  // 恢复后的首帧只重建基线，不能直接计为第 3 帧触发
  assert.equal(evalMissing.observe(makeSample({ sampledAtMs: 8_000, psiFullTotalUs: 9_000_000 })), null);
  assert.equal(evalMissing.streak, 0);

  // 2g. 非 Linux 平台默认不启动采样
  let nonLinuxSampleCalls = 0;
  const nonLinuxGuard = startFfmpegMemoryGuard(9999, () => {
    assert.fail("非 Linux 平台默认绝不触发");
  }, {
    platform: "darwin",
    sampler: async () => {
      nonLinuxSampleCalls += 1;
      return makeSample({ sampledAtMs: nonLinuxSampleCalls * 2_000, psiFullTotalUs: nonLinuxSampleCalls * 1_720_000 });
    },
    thresholds: { sampleIntervalMs: 10 },
  });
  nonLinuxGuard.stop();
  assert.equal(nonLinuxSampleCalls, 0);
});

test("3. runMonitoredFfmpeg 集成：持续危急只终止当前存活子进程、等实际退出写清 failed 与禁自动重试；保留取消、watchdog 与清理", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mem-guard-"));
  const activePids = new Set<number>();
  t.after(async () => {
    for (const pid of activePids) {
      if (isPidAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  const writeNodeScript = (name: string, body: string): string => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!${process.execPath}\nsetTimeout(() => process.exit(99), 30_000);\n${body}\n`, "utf8");
    chmodSync(file, 0o755);
    return file;
  };
  const waitFile = async (file: string, timeoutMs = 10_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(file)) {
      if (Date.now() >= deadline) assert.fail(`等待子进程就绪文件超时：${file}`);
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
  };

  // 3a. 持续归因内存危急：先发 SIGTERM，等待捕获 SIGTERM 后延迟 120ms 退出的真实子进程完全退出，再返回 failed（非 terminated）
  const delayedExitReady = path.join(dir, "delayed-exit.ready");
  const delayedExitLog = path.join(dir, "delayed-exit.log");
  const delayedExitScript = writeNodeScript("delayed-sigterm.cjs", `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {
      fs.writeFileSync(${JSON.stringify(delayedExitLog)}, String(Date.now()), "utf8");
      setTimeout(() => process.exit(255), 120);
    });
    const tmp = ${JSON.stringify(`${delayedExitReady}.tmp`)};
    fs.writeFileSync(tmp, String(process.pid), "utf8");
    fs.renameSync(tmp, ${JSON.stringify(delayedExitReady)});
    setInterval(() => {
      process.stdout.write("frame=10\\nout_time_us=400000\\nprogress=continue\\n");
    }, 30);
  `);

  let sampleIdx = 0;
  let observedPid: number | undefined;
  const sampledPids: number[] = [];
  const resA = await runMonitoredFfmpeg(delayedExitScript, ["-y", "out.mp4"], {
    stallTimeoutMs: 10_000,
    onSpawn: tracked => {
      observedPid = tracked.child.pid;
      if (observedPid) activePids.add(observedPid);
    },
    memoryGuard: {
      platform: "linux",
      thresholds: { sampleIntervalMs: 20, consecutiveCriticalSamples: 3, graceKillMs: 2_000 },
      sampler: async pid => {
        sampledPids.push(pid);
        // 等待子进程完成冷启动并注册 SIGTERM 处理器后再注入连续危急采样，消除冷启动竞速。
        if (!existsSync(delayedExitReady)) {
          return makeSample({
            sampledAtMs: 0,
            memAvailableBytes: 2 * GiB,
            psiFullTotalUs: 100_000_000,
            psiFullAvg10: 0,
          });
        }
        const step = sampleIdx++;
        return makeSample({
          sampledAtMs: (step + 1) * 2_000,
          psiFullTotalUs: 100_000_000 + (step + 1) * 1_720_000,
          psiFullAvg10: 86,
        });
      },
    },
  });
  const finishedAtMs = Date.now();
  const sigtermReceivedAtMs = Number(readFileSync(delayedExitLog, "utf8"));
  const waitedAfterSigtermMs = finishedAtMs - sigtermReceivedAtMs;

  assert.ok(observedPid !== undefined, "应记录真实 spawned child PID");
  assert.equal(isPidAlive(observedPid), false, "runMonitoredFfmpeg 返回前必须已等待子进程实际退出");
  assert.ok(Number.isFinite(sigtermReceivedAtMs) && sigtermReceivedAtMs > 0, "应优先对当前子进程发 SIGTERM");
  assert.ok(waitedAfterSigtermMs >= 90, `必须等待子进程实际退出后再返回（实际等待 ${waitedAfterSigtermMs}ms）`);
  assert.equal(new Set(sampledPids).size, 1);
  assert.equal(sampledPids[0], observedPid);
  assert.equal(resA.kind, "failed", "内存保护终止必须归类 failed 而非 cancelled/terminated");
  assert.match(resA.detail ?? "", /MemAvailable/);
  assert.match(resA.detail ?? "", /RSS/);
  assert.match(resA.detail ?? "", /PSI memory full/);
  assert.match(resA.detail ?? "", /禁止自动重试/);

  // 3b. 子进程忽略 SIGTERM 时，宽限期后升级 SIGKILL，仍等实际退出并返回 failed
  const ignoreTermReady = path.join(dir, "ignore-term.ready");
  const ignoreTermGotSignal = path.join(dir, "ignore-term.got");
  const ignoreTermScript = writeNodeScript("ignore-sigterm.cjs", `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {
      fs.writeFileSync(${JSON.stringify(ignoreTermGotSignal)}, "ignored-sigterm", "utf8");
    });
    const tmp = ${JSON.stringify(`${ignoreTermReady}.tmp`)};
    fs.writeFileSync(tmp, String(process.pid), "utf8");
    fs.renameSync(tmp, ${JSON.stringify(ignoreTermReady)});
    setInterval(() => {}, 1000);
  `);
  let stepB = 0;
  let pidB: number | undefined;
  const resB = await runMonitoredFfmpeg(ignoreTermScript, ["-y", "out.mp4"], {
    stallTimeoutMs: 10_000,
    onSpawn: tracked => {
      pidB = tracked.child.pid;
      if (pidB) activePids.add(pidB);
    },
    memoryGuard: {
      platform: "linux",
      thresholds: { sampleIntervalMs: 20, consecutiveCriticalSamples: 2, graceKillMs: 80 },
      sampler: async () => {
        if (!existsSync(ignoreTermReady)) {
          return makeSample({
            sampledAtMs: 0,
            memAvailableBytes: 2 * GiB,
            psiFullTotalUs: 50_000_000,
            psiFullAvg10: 0,
          });
        }
        const cur = stepB++;
        return makeSample({
          sampledAtMs: (cur + 1) * 2_000,
          psiFullTotalUs: 50_000_000 + (cur + 1) * 1_720_000,
          psiFullAvg10: 86,
        });
      },
    },
  });
  assert.ok(pidB !== undefined);
  assert.equal(readFileSync(ignoreTermGotSignal, "utf8"), "ignored-sigterm", "子进程应先收到 SIGTERM 再被 SIGKILL 强制回收");
  assert.equal(isPidAlive(pidB), false, "升级 SIGKILL 后必须等子进程真实退出");
  assert.equal(resB.kind, "failed");
  assert.match(resB.detail ?? "", /禁止自动重试/);

  // 3c. 正常完成（含其它负载危急但本子进程 RSS 不显著）：不误杀，返回 completed，且退出后停止采样
  const normalScript = writeNodeScript("normal-exit.cjs", `
    setTimeout(() => {
      process.stdout.write("frame=2\\nout_time_us=100000\\nprogress=end\\n");
      process.exit(0);
    }, 120);
  `);
  let stepC = 0;
  const resC = await runMonitoredFfmpeg(normalScript, ["-y", "out.mp4"], {
    stallTimeoutMs: 10_000,
    memoryGuard: {
      platform: "linux",
      thresholds: { sampleIntervalMs: 20, consecutiveCriticalSamples: 2 },
      sampler: async () => {
        const cur = stepC++;
        return makeSample({
          sampledAtMs: cur * 2_000,
          childRssBytes: 150 * MiB, // 其它负载危急，本 ffmpeg RSS 不显著
          psiFullTotalUs: 10_000_000 + cur * 1_720_000,
          psiFullAvg10: 86,
        });
      },
    },
  });
  assert.equal(resC.kind, "completed");
  const samplesAtExit = stepC;
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(stepC, samplesAtExit, "子进程退出后必须清理内存保护采样定时器");

  // 3d. AbortSignal 取消仍返回 terminated，且停止内存保护
  const cancelReady = path.join(dir, "cancel-guard.ready");
  const cancelScript = writeNodeScript("cancel-guard.cjs", `
    const fs = require("node:fs");
    const tmp = ${JSON.stringify(`${cancelReady}.tmp`)};
    fs.writeFileSync(tmp, String(process.pid), "utf8");
    fs.renameSync(tmp, ${JSON.stringify(cancelReady)});
    setInterval(() => {}, 1000);
  `);
  const ac = new AbortController();
  let stepD = 0;
  const cancelPromise = runMonitoredFfmpeg(cancelScript, ["-y", "out.mp4"], {
    stallTimeoutMs: 10_000,
    signal: ac.signal,
    memoryGuard: {
      platform: "linux",
      thresholds: { sampleIntervalMs: 20, consecutiveCriticalSamples: 3 },
      sampler: async () => {
        const cur = stepD++;
        return makeSample({
          sampledAtMs: cur * 2_000,
          memAvailableBytes: 2 * GiB, // 正常内存
          psiFullTotalUs: 10_000_000,
          psiFullAvg10: 0,
        });
      },
    },
  });
  await waitFile(cancelReady);
  const cancelPid = Number(readFileSync(cancelReady, "utf8"));
  activePids.add(cancelPid);
  ac.abort();
  const resD = await cancelPromise;
  assert.equal(resD.kind, "terminated");
  assert.equal(isPidAlive(cancelPid), false);
  const samplesAfterCancel = stepD;
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(stepD, samplesAfterCancel, "取消后必须停止内存保护采样");

  // 3e. Watchdog 停滞超时在正常内存下照常生效
  const stallReady = path.join(dir, "stall-guard.ready");
  const stallScript = writeNodeScript("stall-guard.cjs", `
    const fs = require("node:fs");
    const tmp = ${JSON.stringify(`${stallReady}.tmp`)};
    fs.writeFileSync(tmp, String(process.pid), "utf8");
    fs.renameSync(tmp, ${JSON.stringify(stallReady)});
    setInterval(() => {}, 1000);
  `);
  let stepE = 0;
  const resE = await runMonitoredFfmpeg(stallScript, ["-y", "out.mp4"], {
    stallTimeoutMs: 150,
    memoryGuard: {
      platform: "linux",
      thresholds: { sampleIntervalMs: 30, consecutiveCriticalSamples: 3 },
      sampler: async () => {
        const cur = stepE++;
        return makeSample({
          sampledAtMs: cur * 2_000,
          memAvailableBytes: 2 * GiB,
          psiFullTotalUs: 10_000_000,
          psiFullAvg10: 0,
        });
      },
    },
  });
  assert.equal(resE.kind, "failed");
  assert.match(resE.detail ?? "", /无真实进展/);
  const samplesAfterWatchdog = stepE;
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(stepE, samplesAfterWatchdog, "watchdog 终止后必须停止内存保护采样");
});

test("4. LocalRenderPort 失败路径传播：内存危急终止落 failed 收据、worker 不自动重试且保留无收据 unknown 语义", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mem-port-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeFfprobe = path.join(dir, "fake-ffprobe.cjs");
  writeFileSync(fakeFfprobe, `#!${process.execPath}
    const fs = require("node:fs");
    const target = process.argv[process.argv.length - 1];
    if (!fs.existsSync(target) || fs.statSync(target).size < 8) {
      process.stderr.write("Invalid data found when processing input\\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1.0" },
      streams: [{
        codec_type: "video", codec_name: "h264", width: 640, height: 360,
        r_frame_rate: "24/1", avg_frame_rate: "24/1", duration: "1.0"
      }],
    }));
  `, "utf8");
  chmodSync(fakeFfprobe, 0o755);

  const ffmpegReady = path.join(dir, "port-ffmpeg.ready");
  const fakeFfmpeg = path.join(dir, "fake-ffmpeg.cjs");
  writeFileSync(fakeFfmpeg, `#!${process.execPath}
    const fs = require("node:fs");
    const tmp = ${JSON.stringify(`${ffmpegReady}.tmp`)};
    fs.writeFileSync(tmp, String(process.pid), "utf8");
    fs.renameSync(tmp, ${JSON.stringify(ffmpegReady)});
    setInterval(() => {}, 1000);
  `, "utf8");
  chmodSync(fakeFfmpeg, 0o755);

  const clock = () => "2026-12-22T03:00:00.000Z";
  const workRoot = path.join(dir, "work");
  let sampleStep = 0;
  let portRef!: LocalRenderPort;
  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "rt"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "rev-1" },
      name: "Faux", kind: "text", features: ["chat", "tools"], availability: "configured",
      verificationNote: "offline", isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (db, blobs) => {
        portRef = new LocalRenderPort(db, blobs, clock, {
          workRoot,
          ffmpegPath: fakeFfmpeg,
          ffprobePath: fakeFfprobe,
          memoryGuard: {
            platform: "linux",
            thresholds: { sampleIntervalMs: 20, consecutiveCriticalSamples: 2, graceKillMs: 200 },
            sampler: async () => {
              if (!existsSync(ffmpegReady)) {
                return makeSample({ sampledAtMs: 0, memAvailableBytes: 2 * GiB, psiFullTotalUs: 1_000_000, psiFullAvg10: 0 });
              }
              const step = sampleStep++;
              return makeSample({
                sampledAtMs: (step + 1) * 2_000,
                psiFullTotalUs: 1_000_000 + (step + 1) * 1_720_000,
                psiFullAvg10: 86,
              });
            },
          },
        });
        return {
          port: portRef,
          catalog: () => ({
            "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: false },
          }),
          models: () => [],
        };
      },
    },
  });
  t.after(() => runtime.close());

  const conv = runtime.service.createConversation("local-owner", { commandId: "mem-conv", title: "内存止损传播" }).conversation;
  const work = seedConfirmedWork(runtime.database, clock(), { ownerId: "local-owner", conversationId: conv.id }, "内存止损视频");
  const blob = runtime.production!.blobs.persist("local-owner", conv.id, Buffer.from("0123456789fake-mp4"), "video/mp4", 1000);
  const content = { format: "media" as const, blobId: blob.id, mimeType: "video/mp4" as const, durationMs: 1000 };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)",
  ).run(artifactId, conv.id, "local-owner", "测试片段", "video", revisionId, nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)",
  ).run(revisionId, artifactId, digestOf(content), canonicalJson(content), clock());
  const ref = { kind: "artifact_revision" as const, artifactId, revisionId, digest: digestOf(content) };
  const intent: ProductionIntent = {
    workId: work.workId,
    title: "内存危急混剪",
    inputSources: [ref],
    reviewInputs: [work.reviewInput],
    purpose: "production",
    scope: "验证内存止损传播与禁自动重试",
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
  const runId = (await admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conv.id }, intent, false)).run.id;

  await runtime.worker!.pollOnce();
  // 再次轮询确认 worker 不会自动发起第 2 次重试
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();

  const run = runtime.service.getRun("local-owner", runId);
  const attempts = attemptsFor(runtime.database, runId);
  assert.equal(run.state, "failed");
  assert.equal(attempts.length, 1, "内存止损失败后绝不自动重试创建第 2 次 attempt");
  const receipt = attemptOutput(runtime.database, attempts[0]!.id);
  assert.equal(receipt?.exit_kind, "failed");
  assert.match(receipt?.detail ?? "", /MemAvailable.*RSS.*PSI memory full.*禁止自动重试/);
  assert.match(run.issue?.message ?? "", /宿主内存持续危急.*禁止自动重试/);

  // 保留无收据 unknown 语义：对没有退出收据且无产物的 attempt 做 query 仍返回 stableUnknown
  const unknownObs = await portRef.query({
    kind: "local",
    runId,
    operationId: "render",
    attemptId: "att-no-receipt-unknown",
    requestIdentity: "req-unknown",
  });
  assert.equal(unknownObs.state, "unknown");
});
