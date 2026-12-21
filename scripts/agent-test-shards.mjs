#!/usr/bin/env node
// Agent 测试确定性分片执行与回执核验工具（仅用 Node 内置模块，不改原测试命令、并发与超时契约）。
// 用法（从仓库根目录执行）：
//   node scripts/agent-test-shards.mjs run K N DIR SHA
//   node scripts/agent-test-shards.mjs verify N DIR SHA

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

export const RECEIPT_SCHEMA_VERSION = 1;
export const TEST_CONCURRENCY = 1;
export const TEST_TIMEOUT_MS = 300_000;
export const DEFAULT_TEST_WEIGHT_SEC = 5;

// 仅保留少数历史耗时偏高（>= 20s）的重项近似权重（秒），用于贪心均衡排程；
// 不作静态名单筛选，每次均自动扫描 test/agent-*.test.ts，未登记的新旧文件均按默认权重纳入。
export const HEAVY_TEST_WEIGHTS_SEC = Object.freeze({
  "agent-provider-timeout-layers.test.ts": 171,
  "agent-narrated-render.test.ts": 139,
  "agent-runtime-performance.test.ts": 81,
  "agent-director-continuation.test.ts": 69,
  "agent-director-delivery-wiring.test.ts": 64,
  "agent-flow-browser.test.ts": 59,
  "agent-crash-recovery.test.ts": 43,
  "agent-delivery-qc.test.ts": 42,
  "agent-read-media.test.ts": 38,
  "agent-colab-ltx-video.test.ts": 34,
  "agent-local-creation.test.ts": 31,
  "agent-edit-review.test.ts": 29,
  "agent-additional-video-ports.test.ts": 26,
  "agent-edit-assembly.test.ts": 24,
  "agent-read-recovery.test.ts": 24,
  "agent-director-capabilities.test.ts": 24,
  "agent-vertical.test.ts": 23,
  "agent-director-stage23.test.ts": 22,
  "agent-ordered-audio.test.ts": 22,
  "agent-finishing-p1.test.ts": 22,
  "agent-text-capabilities.test.ts": 21,
});

const UNSAFE_TEST_NAME_RE = /[/\\\r\n\0]/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const RECEIPT_NAME_RE = /^agent-shard-(.+)\.json$/;
const TAP_PLAN_RE = /^1\.\.(\d+)$/;
const TAP_SUMMARY_RE = /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (\S+)$/;
const TAP_INT_KEYS = ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo"];

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const DEFAULT_REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
export const DEFAULT_STUDIO_DIR = path.join(DEFAULT_REPO_ROOT, "apps", "studio");

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parsePositiveInt(raw, label) {
  if (typeof raw !== "string" || !POSITIVE_INT_RE.test(raw)) {
    throw new Error(`Invalid ${label}: expected positive integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`Invalid ${label}: out of range (${raw})`);
  }
  return n;
}

function validateSha(raw) {
  if (typeof raw !== "string" || !SHA40_RE.test(raw)) {
    throw new Error(`Invalid SHA: expected 40 lowercase hex chars, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

function validateDir(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0 || raw.includes("\0")) {
    throw new Error(`Invalid DIR: expected non-empty path, got ${JSON.stringify(raw)}`);
  }
  return path.resolve(raw);
}

export function receiptPathForShard(dir, shardIndex) {
  return path.join(dir, `agent-shard-${shardIndex}.json`);
}

export function discoverAgentTestFiles(studioDir = DEFAULT_STUDIO_DIR) {
  const testDir = path.join(studioDir, "test");
  if (!fs.statSync(testDir).isDirectory()) {
    throw new Error(`Studio test path is not a directory: ${testDir}`);
  }

  const files = [];
  for (const entry of fs.readdirSync(testDir, { withFileTypes: true })) {
    if (!entry.name.startsWith("agent-") || !entry.name.endsWith(".test.ts")) continue;
    if (UNSAFE_TEST_NAME_RE.test(entry.name)) {
      throw new Error(`Unsupported or unsafe agent test filename: ${JSON.stringify(entry.name)}`);
    }
    const fullPath = path.join(testDir, entry.name);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch (error) {
      // 失效符号链接或不可读测试项不可静默跳过，避免 run 与 verify 同时漏跑文件。
      throw new Error(`Broken or unreadable agent test entry ${fullPath}: ${error.message}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Agent test entry must be a regular file: ${fullPath}`);
    }
    files.push(`test/${entry.name}`);
  }

  files.sort(cmp);
  if (files.length === 0) {
    throw new Error(`No test/agent-*.test.ts files found in ${testDir}`);
  }
  return files;
}

export function assignAgentTestShards(files, totalShards) {
  if (totalShards > files.length) {
    throw new Error(`Shard count N (${totalShards}) exceeds discovered file count (${files.length})`);
  }
  const weightOf = (relPath) => HEAVY_TEST_WEIGHTS_SEC[path.posix.basename(relPath)] ?? DEFAULT_TEST_WEIGHT_SEC;
  const ranked = [...files].sort((a, b) => weightOf(b) - weightOf(a) || cmp(a, b));
  const bins = Array.from({ length: totalShards }, (_, i) => ({
    shardIndex: i + 1,
    totalShards,
    estimatedSeconds: 0,
    files: [],
  }));

  for (const file of ranked) {
    let best = bins[0];
    for (let i = 1; i < bins.length; i += 1) {
      const b = bins[i];
      if (
        b.estimatedSeconds < best.estimatedSeconds
        || (b.estimatedSeconds === best.estimatedSeconds && (
          b.files.length < best.files.length
          || (b.files.length === best.files.length && b.shardIndex < best.shardIndex)
        ))
      ) {
        best = b;
      }
    }
    best.files.push(file);
    best.estimatedSeconds += weightOf(file);
  }

  for (const bin of bins) bin.files.sort(cmp);
  return bins;
}

export function validateTapSummary(tap, context = "TAP") {
  if (typeof tap !== "object" || tap === null || Array.isArray(tap)) {
    throw new Error(`${context}: missing or invalid tap summary`);
  }
  if (tap.version !== 13) {
    throw new Error(`${context}: expected TAP version 13`);
  }
  for (const key of ["plan", ...TAP_INT_KEYS]) {
    if (typeof tap[key] !== "number" || !Number.isSafeInteger(tap[key]) || tap[key] < 0) {
      throw new Error(`${context}: tap.${key} must be a non-negative integer`);
    }
  }
  if (typeof tap.durationMs !== "number" || !Number.isFinite(tap.durationMs) || tap.durationMs < 0) {
    throw new Error(`${context}: tap.durationMs must be a non-negative finite number`);
  }
  if (tap.plan < 1 || tap.tests < 1) {
    throw new Error(`${context}: expected at least 1 test executed (plan=${tap.plan}, tests=${tap.tests})`);
  }
  if (tap.fail !== 0 || tap.cancelled !== 0) {
    throw new Error(`${context}: non-zero fail/cancelled (fail=${tap.fail}, cancelled=${tap.cancelled})`);
  }
  const sum = tap.pass + tap.fail + tap.cancelled + tap.skipped + tap.todo;
  if (tap.tests !== sum) {
    throw new Error(`${context}: tap.tests (${tap.tests}) != sum (${sum})`);
  }
  return tap;
}

export function parseTapSummary(tapOutput) {
  if (typeof tapOutput !== "string" || tapOutput.length === 0) {
    throw new Error("Missing TAP output from test runner");
  }
  const lines = tapOutput.split(/\r?\n/);
  if (!lines.includes("TAP version 13")) {
    throw new Error("Missing 'TAP version 13' header in runner output");
  }
  if (lines.some((line) => /^Bail out!(?:\s|$)/.test(line))) {
    throw new Error("Detected 'Bail out!' in TAP output");
  }

  // 仅从末尾连续提取 Node TAP 汇总块，且紧邻其前必须为顶层 1..P 计划行，防止测试日志伪造统计。
  let i = lines.length - 1;
  while (i >= 0 && lines[i] === "") i -= 1;

  const raw = new Map();
  while (i >= 0) {
    const match = TAP_SUMMARY_RE.exec(lines[i]);
    if (!match) break;
    if (raw.has(match[1])) throw new Error(`Duplicate TAP summary key '# ${match[1]}'`);
    raw.set(match[1], match[2]);
    i -= 1;
  }

  for (const key of [...TAP_INT_KEYS, "duration_ms"]) {
    if (!raw.has(key)) throw new Error(`Incomplete TAP summary: missing '# ${key}'`);
  }
  const planMatch = i >= 0 ? TAP_PLAN_RE.exec(lines[i]) : null;
  if (!planMatch) {
    throw new Error(`Missing top-level TAP plan '1..N' immediately before summary`);
  }

  const tap = { version: 13, plan: Number(planMatch[1]) };
  for (const key of TAP_INT_KEYS) {
    const val = raw.get(key);
    if (!/^\d+$/.test(val)) throw new Error(`Invalid TAP integer '# ${key}': ${val}`);
    tap[key] = Number(val);
  }
  const dur = raw.get("duration_ms");
  if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(dur)) {
    throw new Error(`Invalid TAP duration_ms: ${dur}`);
  }
  tap.durationMs = Number(dur);
  return validateTapSummary(tap, "TAP output");
}

function writeJsonAtomic(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

export async function runShard(shardIndex, totalShards, dir, sha, studioDir = DEFAULT_STUDIO_DIR) {
  const files = discoverAgentTestFiles(studioDir);
  const shard = assignAgentTestShards(files, totalShards)[shardIndex - 1];

  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
    throw new Error(`Receipt DIR exists and is not a directory: ${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });

  // 执行前清除同片旧回执，确保失败或中断不会残留上次成功回执。
  const receiptPath = receiptPathForShard(dir, shardIndex);
  fs.rmSync(receiptPath, { force: true });

  const childArgs = [
    "--import",
    "tsx",
    "--test",
    `--test-concurrency=${TEST_CONCURRENCY}`,
    `--test-timeout=${TEST_TIMEOUT_MS}`,
    ...shard.files,
  ];
  const startedAt = Date.now();

  const childEnv = { ...process.env };
  // 若被外层 node --test 调用，移除父测试上下文变量，避免子进程误判递归调用而空跳过文件。
  delete childEnv.NODE_TEST_CONTEXT;

  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, childArgs, {
      cwd: studioDir,
      env: childEnv,
      stdio: ["inherit", "pipe", "inherit"],
      shell: false,
    });
    const decoder = new StringDecoder("utf8");
    let stdout = "";
    const forward = (sig) => child.kill(sig);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    const cleanup = () => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
    };

    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      stdout += decoder.write(chunk);
    });
    child.once("error", (err) => { cleanup(); reject(err); });
    child.once("close", (code, signal) => {
      cleanup();
      stdout += decoder.end();
      resolve({ code, signal, stdout });
    });
  });

  if (result.signal !== null) {
    const sigNum = os.constants.signals[result.signal];
    console.error(`[agent-test-shards] shard ${shardIndex}/${totalShards} killed by ${result.signal}; no receipt written`);
    return typeof sigNum === "number" ? 128 + sigNum : 1;
  }
  if (result.code !== 0) {
    const code = typeof result.code === "number" && result.code > 0 ? result.code : 1;
    console.error(`[agent-test-shards] shard ${shardIndex}/${totalShards} failed (exit ${code}); no receipt written`);
    return code;
  }

  let tap;
  try {
    tap = parseTapSummary(result.stdout);
  } catch (error) {
    console.error(`[agent-test-shards] shard ${shardIndex}/${totalShards} invalid TAP: ${error.message}; no receipt written`);
    return 1;
  }

  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    sha,
    shardIndex,
    totalShards,
    concurrency: TEST_CONCURRENCY,
    timeoutMs: TEST_TIMEOUT_MS,
    cwd: "apps/studio",
    estimatedSeconds: shard.estimatedSeconds,
    wallDurationMs: Date.now() - startedAt,
    files: shard.files,
    tap,
    completedAt: new Date().toISOString(),
  };
  writeJsonAtomic(receiptPath, receipt);
  console.error(
    `[agent-test-shards] shard ${shardIndex}/${totalShards} passed: files=${shard.files.length} tests=${tap.tests} pass=${tap.pass} skipped=${tap.skipped} todo=${tap.todo} fail=${tap.fail} -> ${receiptPath}`,
  );
  return 0;
}

export function verifyShards(totalShards, dir, sha, studioDir = DEFAULT_STUDIO_DIR) {
  if (!fs.statSync(dir).isDirectory()) {
    throw new Error(`Receipt DIR is not a directory: ${dir}`);
  }

  const expectedFiles = discoverAgentTestFiles(studioDir);
  const planned = assignAgentTestShards(expectedFiles, totalShards);

  // 拒绝目录内超出 1..N 或命名畸形的回执文件，防止矩阵配置漂移。
  for (const name of fs.readdirSync(dir)) {
    const match = RECEIPT_NAME_RE.exec(name);
    if (!match) continue;
    if (!POSITIVE_INT_RE.test(match[1]) || Number(match[1]) > totalShards) {
      throw new Error(`Unexpected shard receipt file in ${dir}: ${name}`);
    }
  }

  const summary = { files: 0, tests: 0, suites: 0, pass: 0, skipped: 0, todo: 0, fail: 0, cancelled: 0 };

  for (let k = 1; k <= totalShards; k += 1) {
    const receiptPath = receiptPathForShard(dir, k);
    const label = `agent-shard-${k}.json`;
    if (!fs.existsSync(receiptPath) || !fs.statSync(receiptPath).isFile()) {
      throw new Error(`Missing shard receipt: ${receiptPath}`);
    }

    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    } catch (error) {
      throw new Error(`${label}: invalid JSON (${error.message})`);
    }
    if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) {
      throw new Error(`${label}: root must be an object`);
    }
    if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
      throw new Error(`${label}: invalid schemaVersion ${JSON.stringify(receipt.schemaVersion)}`);
    }
    if (receipt.sha !== sha) {
      throw new Error(`${label}: SHA mismatch (got ${JSON.stringify(receipt.sha)}, expected ${sha})`);
    }
    if (receipt.shardIndex !== k || receipt.totalShards !== totalShards) {
      throw new Error(`${label}: shard identity mismatch (got ${receipt.shardIndex}/${receipt.totalShards}, expected ${k}/${totalShards})`);
    }
    if (receipt.concurrency !== TEST_CONCURRENCY || receipt.timeoutMs !== TEST_TIMEOUT_MS || receipt.cwd !== "apps/studio") {
      throw new Error(`${label}: execution contract mismatch (concurrency=${receipt.concurrency}, timeoutMs=${receipt.timeoutMs}, cwd=${receipt.cwd})`);
    }

    const expectedShardFiles = planned[k - 1].files;
    if (!Array.isArray(receipt.files) || !receipt.files.every((f) => typeof f === "string")) {
      throw new Error(`${label}: files must be a string array`);
    }
    if (new Set(receipt.files).size !== receipt.files.length) {
      throw new Error(`${label}: duplicate files in receipt`);
    }
    if (
      receipt.files.length !== expectedShardFiles.length
      || receipt.files.some((file, idx) => file !== expectedShardFiles[idx])
    ) {
      const actualSet = new Set(receipt.files);
      const expectedSet = new Set(expectedShardFiles);
      const missing = expectedShardFiles.filter((f) => !actualSet.has(f));
      const extra = receipt.files.filter((f) => !expectedSet.has(f));
      throw new Error(
        `${label}: files mismatch shard ${k}/${totalShards} plan (missing=${missing.join(",") || "none"}, unexpected=${extra.join(",") || "none"})`,
      );
    }

    const tap = validateTapSummary(receipt.tap, label);
    summary.files += receipt.files.length;
    summary.tests += tap.tests;
    summary.suites += tap.suites;
    summary.pass += tap.pass;
    summary.skipped += tap.skipped;
    summary.todo += tap.todo;
    summary.fail += tap.fail;
    summary.cancelled += tap.cancelled;
  }

  return summary;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "run") {
    if (rest.length !== 4) {
      throw new Error(`Usage: node scripts/agent-test-shards.mjs run K N DIR SHA`);
    }
    const shardIndex = parsePositiveInt(rest[0], "K");
    const totalShards = parsePositiveInt(rest[1], "N");
    if (shardIndex > totalShards) {
      throw new Error(`Invalid shard index K (${shardIndex}): must be <= N (${totalShards})`);
    }
    const dir = validateDir(rest[2]);
    const sha = validateSha(rest[3]);
    return await runShard(shardIndex, totalShards, dir, sha);
  }
  if (cmd === "verify") {
    if (rest.length !== 3) {
      throw new Error(`Usage: node scripts/agent-test-shards.mjs verify N DIR SHA`);
    }
    const totalShards = parsePositiveInt(rest[0], "N");
    const dir = validateDir(rest[1]);
    const sha = validateSha(rest[2]);
    const s = verifyShards(totalShards, dir, sha);
    console.log(
      `[agent-test-shards] verified ${totalShards} shards (${sha}): files=${s.files} tests=${s.tests} suites=${s.suites} pass=${s.pass} skipped=${s.skipped} todo=${s.todo} fail=${s.fail}`,
    );
    return 0;
  }
  throw new Error(`Unknown command ${JSON.stringify(cmd)}; expected 'run' or 'verify'`);
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT_PATH);
  } catch {
    return path.resolve(process.argv[1]) === SCRIPT_PATH;
  }
}

if (isDirectEntrypoint()) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(`[agent-test-shards] ERROR: ${error.message}`);
    process.exit(1);
  }
}
