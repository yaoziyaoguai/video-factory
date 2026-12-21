import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_REPO_ROOT,
  DEFAULT_STUDIO_DIR,
  DEFAULT_TEST_WEIGHT_SEC,
  HEAVY_TEST_WEIGHTS_SEC,
  RECEIPT_SCHEMA_VERSION,
  TEST_CONCURRENCY,
  TEST_TIMEOUT_MS,
  assignAgentTestShards,
  discoverAgentTestFiles,
  parseTapSummary,
  receiptPathForShard,
  runShard,
  verifyShards,
} from "./agent-test-shards.mjs";

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "agent-test-shards.mjs");
const SHA_A = "9e78a1701234567890abcdef1234567890abcdef";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function runCliProc(args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: "utf8",
  });
}

function makeFixtureStudio(root, files, linkDeps = false) {
  const studioDir = path.join(root, "apps", "studio");
  const testDir = path.join(studioDir, "test");
  fs.mkdirSync(testDir, { recursive: true });
  if (linkDeps) {
    fs.symlinkSync(path.join(DEFAULT_REPO_ROOT, "node_modules"), path.join(root, "node_modules"), "dir");
    fs.writeFileSync(path.join(studioDir, "package.json"), '{"name":"fixture","type":"module"}\n', "utf8");
  }
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(testDir, name), content, "utf8");
  }
  return studioDir;
}

function writeReceipts(dir, shards, sha, patchByShard = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const shard of shards) {
    const base = {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      sha,
      shardIndex: shard.shardIndex,
      totalShards: shard.totalShards,
      concurrency: TEST_CONCURRENCY,
      timeoutMs: TEST_TIMEOUT_MS,
      cwd: "apps/studio",
      estimatedSeconds: shard.estimatedSeconds,
      wallDurationMs: 500,
      files: shard.files,
      tap: {
        version: 13,
        plan: shard.files.length,
        tests: shard.files.length,
        suites: 0,
        pass: shard.files.length,
        fail: 0,
        cancelled: 0,
        skipped: 0,
        todo: 0,
        durationMs: 450,
      },
      completedAt: "2026-12-21T00:00:00.000Z",
    };
    const data = { ...base, ...(patchByShard[shard.shardIndex] ?? {}) };
    fs.writeFileSync(receiptPathForShard(dir, shard.shardIndex), `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }
}

test("CLI 参数校验：非法子命令、越界 K/N、非法 SHA、非法 DIR 全部返回非 0", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shards-args-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filePath = path.join(tmp, "file.txt");
  fs.writeFileSync(filePath, "x", "utf8");

  for (const args of [
    [],
    ["noop", "4", tmp, SHA_A],
    ["run", "1", "4", tmp],
    ["run", "0", "4", tmp, SHA_A],
    ["run", "5", "4", tmp, SHA_A],
    ["run", "01", "4", tmp, SHA_A],
    ["run", "1", "0", tmp, SHA_A],
    ["run", "1", "4", tmp, "short"],
    ["run", "1", "4", tmp, SHA_A.toUpperCase()],
    ["run", "1", "4", " ", SHA_A],
    ["run", "1", "4", filePath, SHA_A],
    ["verify", "4", tmp],
    ["verify", "4", tmp, `${SHA_A.slice(0, 39)}z`],
    ["verify", "4", path.join(tmp, "missing"), SHA_A],
  ]) {
    const res = runCliProc(args);
    assert.notEqual(res.status, 0, `非法参数应失败: ${JSON.stringify(args)}`);
    assert.ok(res.stderr.trim().length > 0);
  }
});

test("动态扫描与贪心分片：失效链接/非普通文件报错，新文件自动覆盖，仓库 4 片确定均衡", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shards-scan-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const studioDir = makeFixtureStudio(tmp, {
    "agent-.test.ts": "",
    "agent-a.test.ts": "",
    "agent-中文 测试.test.ts": "",
    "auth.test.ts": "",
    "agent-helper.ts": "",
  });
  assert.deepEqual(discoverAgentTestFiles(studioDir), [
    "test/agent-.test.ts",
    "test/agent-a.test.ts",
    "test/agent-中文 测试.test.ts",
  ]);
  assert.throws(() => assignAgentTestShards(discoverAgentTestFiles(studioDir), 4), /exceeds discovered/);

  // 含反斜杠、LF、CR 的 glob 候选文件名必须显式抛错阻断，不可静默跳过。
  for (const badName of ["agent-bad\\name.test.ts", "agent-bad\nname.test.ts", "agent-bad\rname.test.ts"]) {
    const badPath = path.join(studioDir, "test", badName);
    fs.writeFileSync(badPath, "", "utf8");
    assert.throws(() => discoverAgentTestFiles(studioDir), /Unsupported or unsafe agent test filename/);
    fs.rmSync(badPath);
  }

  // 失效符号链接必须显式报错，不可静默跳过。
  const brokenLink = path.join(studioDir, "test", "agent-broken.test.ts");
  fs.symlinkSync(path.join(tmp, "does-not-exist.ts"), brokenLink);
  assert.throws(() => discoverAgentTestFiles(studioDir), /Broken or unreadable/);
  fs.rmSync(brokenLink);

  // 同名目录同样必须显式报错，不可静默忽略。
  const fakeDir = path.join(studioDir, "test", "agent-dir.test.ts");
  fs.mkdirSync(fakeDir);
  assert.throws(() => discoverAgentTestFiles(studioDir), /must be a regular file/);
  fs.rmSync(fakeDir, { recursive: true });

  // 新增未登记权重文件自动纳入，按默认权重排入。
  fs.writeFileSync(path.join(studioDir, "test", "agent-brand-new.test.ts"), "", "utf8");
  const withNew = discoverAgentTestFiles(studioDir);
  assert.ok(withNew.includes("test/agent-brand-new.test.ts"));
  const split = assignAgentTestShards(withNew, 2);
  assert.deepEqual(split.flatMap((s) => s.files).sort(), [...withNew].sort());
  assert.equal(split.reduce((n, s) => n + s.estimatedSeconds, 0), withNew.length * DEFAULT_TEST_WEIGHT_SEC);

  // 真实仓库 apps/studio 4 片排程确定性、全集覆盖且前 4 重项分散。
  const realFiles = discoverAgentTestFiles(DEFAULT_STUDIO_DIR);
  const shardsA = assignAgentTestShards(realFiles, 4);
  const shardsB = assignAgentTestShards(realFiles, 4);
  assert.deepEqual(shardsA, shardsB);
  assert.deepEqual(shardsA.flatMap((s) => s.files).sort(), realFiles);
  const top4 = Object.keys(HEAVY_TEST_WEIGHTS_SEC).slice(0, 4).map((f) => `test/${f}`);
  if (top4.every((f) => realFiles.includes(f))) {
    const owners = new Set(top4.map((f) => shardsA.find((s) => s.files.includes(f)).shardIndex));
    assert.equal(owners.size, 4);
  }
});

test("TAP 汇总解析：抗测试日志伪造、真实记录 skip/todo，拒绝残缺/Bail out/失败计数", () => {
  const tap = parseTapSummary([
    "TAP version 13",
    "# \\# tests 999",
    "# 1..999",
    "ok 1 - a",
    "ok 2 - b # SKIP optional",
    "not ok 3 - c # TODO",
    "1..3",
    "# tests 3",
    "# suites 0",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 1",
    "# todo 1",
    "# duration_ms 12.5",
  ].join("\n"));
  assert.deepEqual(tap, {
    version: 13, plan: 3, tests: 3, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 1, todo: 1, durationMs: 12.5,
  });

  for (const bad of [
    "",
    "plain output",
    "TAP version 13\n1..1\n# tests 1\n# pass 1",
    "TAP version 13\nBail out! stop\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1",
    "TAP version 13\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1",
    "TAP version 13\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1",
    "TAP version 13\n1..1\n# tests 2\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1",
  ]) {
    assert.throws(() => parseTapSummary(bad));
  }
});

test("真实执行 run + verify 与失败传播：保留 skip 统计、动态新文件拦截、失败/信号清旧回执", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shards-run-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const studioDir = makeFixtureStudio(
    tmp,
    {
      "agent-.test.ts": `import test from "node:test"; import assert from "node:assert/strict"; test("empty wildcard", () => { assert.equal(1, 1); });\n`,
      "agent-one.test.ts": `import test from "node:test"; import assert from "node:assert/strict"; test("ts", () => { const n: number = 1; console.log("# tests 999"); assert.equal(n, 1); });\n`,
      "agent-two.test.ts": `import test from "node:test"; test("ok", () => {}); test("skip", { skip: "expected" }, () => {});\n`,
      "agent-中文 空格.test.ts": `import test from "node:test"; test("zh space", () => {});\n`,
    },
    true,
  );
  const receiptDir = path.join(tmp, "receipts");
  assert.equal(await runShard(1, 2, receiptDir, SHA_A, studioDir), 0);
  assert.equal(await runShard(2, 2, receiptDir, SHA_A, studioDir), 0);

  const summary = verifyShards(2, receiptDir, SHA_A, studioDir);
  assert.deepEqual(summary, { files: 4, tests: 5, suites: 0, pass: 4, skipped: 1, todo: 0, fail: 0, cancelled: 0 });

  // 动态新增未跑测试文件 -> verify 独立重扫必须立即失败。
  fs.writeFileSync(path.join(studioDir, "test", "agent-late.test.ts"), `import test from "node:test"; test("late", () => {});\n`, "utf8");
  assert.throws(() => verifyShards(2, receiptDir, SHA_A, studioDir), /files mismatch/);

  // 失败测试与信号中断：返回非 0，且运行前清除旧回执不留假通过。
  const failStudio = makeFixtureStudio(
    path.join(tmp, "fail-case"),
    { "agent-fail.test.ts": `import test from "node:test"; import assert from "node:assert/strict"; test("boom", () => { assert.equal(1, 2); });\n` },
    true,
  );
  const r1 = receiptPathForShard(receiptDir, 1);
  assert.equal(fs.existsSync(r1), true);
  assert.notEqual(await runShard(1, 1, receiptDir, SHA_A, failStudio), 0);
  assert.equal(fs.existsSync(r1), false, "失败后不得残留旧回执");

  const sigStudio = makeFixtureStudio(
    path.join(tmp, "sig-case"),
    { "agent-sig.test.ts": `import test from "node:test"; test("sig", () => { process.kill(process.pid, "SIGTERM"); });\n` },
    true,
  );
  assert.notEqual(await runShard(1, 1, receiptDir, SHA_A, sigStudio), 0);
  assert.equal(fs.existsSync(r1), false);
});

test("verify 核验防篡改与仓库根 CLI 集成：错 SHA、漏片、多片、重复、漏文件、路径越界、坏统计", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shards-verify-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const studioDir = makeFixtureStudio(tmp, {
    "agent-a.test.ts": "",
    "agent-b.test.ts": "",
    "agent-c.test.ts": "",
    "agent-d.test.ts": "",
  });
  const shards = assignAgentTestShards(discoverAgentTestFiles(studioDir), 2);

  const checkRejected = (name, mutate, re) => {
    const dir = path.join(tmp, name);
    writeReceipts(dir, shards, SHA_A);
    mutate(dir);
    assert.throws(() => verifyShards(2, dir, SHA_A, studioDir), re, `场景 ${name} 应失败`);
  };

  checkRejected("wrong-sha", (d) => writeReceipts(d, shards, SHA_A, { 2: { sha: SHA_B } }), /SHA mismatch/);
  checkRejected("missing-shard", (d) => fs.rmSync(receiptPathForShard(d, 2)), /Missing shard receipt/);
  checkRejected("extra-shard", (d) => fs.copyFileSync(receiptPathForShard(d, 1), receiptPathForShard(d, 3)), /Unexpected shard receipt/);
  checkRejected("malformed-name", (d) => fs.copyFileSync(receiptPathForShard(d, 1), path.join(d, "agent-shard-01.json")), /Unexpected shard receipt/);
  checkRejected("swapped-shard", (d) => fs.copyFileSync(receiptPathForShard(d, 1), receiptPathForShard(d, 2)), /shard identity mismatch/);
  checkRejected("dup-within-shard", (d) => writeReceipts(d, shards, SHA_A, { 1: { files: [shards[0].files[0], shards[0].files[0]] } }), /duplicate files/);
  checkRejected("dup-across-shards", (d) => writeReceipts(d, shards, SHA_A, { 2: { files: [shards[0].files[0], ...shards[1].files] } }), /files mismatch/);
  checkRejected("missing-file", (d) => writeReceipts(d, shards, SHA_A, { 1: { files: [shards[0].files[0]] } }), /files mismatch/);
  checkRejected("path-traversal", (d) => writeReceipts(d, shards, SHA_A, { 1: { files: ["../etc/passwd", shards[0].files[1]] } }), /files mismatch/);
  checkRejected("corrupt-json", (d) => fs.writeFileSync(receiptPathForShard(d, 1), "{bad", "utf8"), /invalid JSON/);
  checkRejected("bad-tap-fail", (d) => {
    const r = JSON.parse(fs.readFileSync(receiptPathForShard(d, 1), "utf8"));
    r.tap.fail = 1; r.tap.tests += 1;
    fs.writeFileSync(receiptPathForShard(d, 1), JSON.stringify(r), "utf8");
  }, /non-zero fail/);
  checkRejected("bad-tap-sum", (d) => {
    const r = JSON.parse(fs.readFileSync(receiptPathForShard(d, 1), "utf8"));
    r.tap.tests += 2;
    fs.writeFileSync(receiptPathForShard(d, 1), JSON.stringify(r), "utf8");
  }, /!= sum/);
  checkRejected("bad-contract", (d) => writeReceipts(d, shards, SHA_A, { 1: { concurrency: 4 } }), /contract mismatch/);

  // 真实仓库根目录 CLI verify 端到端核验。
  const realFiles = discoverAgentTestFiles(DEFAULT_STUDIO_DIR);
  const realShards = assignAgentTestShards(realFiles, 4);
  const realDir = path.join(tmp, "real-cli");
  writeReceipts(realDir, realShards, SHA_A);

  const ok = runCliProc(["verify", "4", realDir, SHA_A]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`verified 4 shards \\(${SHA_A}\\): files=${realFiles.length}`));

  const badSha = runCliProc(["verify", "4", realDir, SHA_B]);
  assert.notEqual(badSha.status, 0);
  assert.match(badSha.stderr, /SHA mismatch/);
});
