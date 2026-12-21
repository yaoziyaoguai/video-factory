import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const BACKUP_SCRIPT = path.resolve(import.meta.dirname, "../../../scripts/frame-workspace-backup.sh");
const DEPLOY_SCRIPT = path.resolve(import.meta.dirname, "../../../scripts/deploy-frame.sh");
const MAGIC = Buffer.from("FRAME-CMS-1\n", "ascii");
const MAX_CHUNK = 8 * 1024 * 1024 + 64 * 1024;
const MAX_TRAILER = 64 * 1024;
const PAYLOAD_BYTES = 17 * 1024 * 1024;

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function u32(n: number): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function flipAt(source: Buffer, idx: number): Buffer {
  const copy = Buffer.from(source);
  copy[idx] = copy[idx]! ^ 0x01;
  return copy;
}

function runBash(
  script: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): SpawnSyncReturns<Buffer> {
  return spawnSync("bash", ["-e", "-o", "pipefail", "-c", script, "frame", BACKUP_SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? "", ...extraEnv },
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
}

function assertOk(res: SpawnSyncReturns<Buffer>, label: string): void {
  assert.equal(res.error, undefined, `${label}: ${res.error?.message}`);
  assert.equal(res.signal, null, `${label}: terminated by ${res.signal}`);
  assert.equal(res.status, 0, `${label}: exit ${res.status}: ${res.stderr.toString("utf8")}`);
}

function assertRejected(
  res: SpawnSyncReturns<Buffer>,
  label: string,
  { requireZeroStdout }: { requireZeroStdout: boolean },
): void {
  // 被 signal 终止或超时不得计作期望拒绝。
  assert.equal(res.error, undefined, `${label}: spawn error/timeout ${res.error?.message}`);
  assert.equal(res.signal, null, `${label}: terminated by signal ${res.signal}`);
  assert.ok(typeof res.status === "number" && res.status !== 0, `${label}: expected non-zero exit, got ${res.status}`);
  if (requireZeroStdout) {
    assert.equal(res.stdout.length, 0, `${label}: leaked ${res.stdout.length} bytes of unverified stdout`);
  }
}

async function assertMissing(filePath: string): Promise<void> {
  await assert.rejects(stat(filePath), { code: "ENOENT" });
}

test("workspace backup：FRAME-CMS-1 跨块备份、旧单 CMS 兼容、篡改拒收零泄漏与原子写入", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "frame-backup-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const srcDir = path.join(temp, "workspace");
  const backupDir = path.join(temp, "backup");
  const restoreDir = path.join(temp, "restored");
  const keysA = path.join(temp, "keys-a");
  const keysB = path.join(temp, "keys-b");
  await Promise.all([
    mkdir(path.join(srcDir, "nested"), { recursive: true }),
    mkdir(backupDir, { mode: 0o700 }),
    mkdir(restoreDir),
  ]);

  const marker = `frame-backup-marker-${randomBytes(16).toString("hex")}`;
  const payload = randomBytes(PAYLOAD_BYTES);
  const payloadHash = sha256(payload);
  await Promise.all([
    writeFile(path.join(srcDir, "uncompressible.bin"), payload),
    writeFile(path.join(srcDir, "nested", "marker.txt"), marker, "utf8"),
  ]);
  for (const keys of [keysA, keysB]) {
    assertOk(runBash(`source "$1"; frame_backup_prepare "$2"`, [keys]), `prepare ${path.basename(keys)}`);
  }

  const archivePath = path.join(backupDir, "workspace.tar.gz.cms");
  let archive = Buffer.alloc(0);
  const recs: Array<[number, number]> = [];
  let sentinelPos = 0;
  let trailerBodyStart = 0;
  let trailerLen = 0;

  await t.test("17 MiB 不可压缩跨块写入、定长 DER 封装与完整恢复", async () => {
    assertOk(
      runBash(`umask 077; source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`, [
        keysA,
        srcDir,
        backupDir,
      ]),
      "frame_backup_write 17 MiB",
    );
    assert.equal((await stat(archivePath)).mode & 0o777, 0o600);
    await assertMissing(`${archivePath}.partial`);
    const fileList = await readFile(path.join(backupDir, "workspace-files.txt"), "utf8");
    assert.ok(fileList.includes("uncompressible.bin") && fileList.includes("marker.txt"));

    archive = await readFile(archivePath);
    assert.equal(archive.includes(Buffer.from(marker, "utf8")), false);
    assert.deepEqual(archive.subarray(0, MAGIC.length), MAGIC, "archive must start with FRAME-CMS-1\\n");

    let pos = MAGIC.length;
    while (true) {
      assert.ok(pos + 4 <= archive.length, `chunk len EOF at ${pos}`);
      const len = archive.readUInt32BE(pos);
      if (len === 0) break;
      assert.ok(len <= MAX_CHUNK, `chunk len ${len} exceeds ${MAX_CHUNK}`);
      assert.ok(pos + 4 + len <= archive.length, `chunk body EOF at ${pos}`);
      // 去掉 -stream 后单块应为定长 DER（0x30 开头且长度首字节不为 BER 不定长 0x80）。
      assert.equal(archive[pos + 4], 0x30);
      assert.notEqual(archive[pos + 5], 0x80);
      recs.push([pos, pos + 4 + len]);
      pos += 4 + len;
    }
    sentinelPos = pos;
    pos += 4;
    assert.ok(pos + 4 <= archive.length, "trailer len EOF");
    trailerLen = archive.readUInt32BE(pos);
    assert.ok(trailerLen > 0 && trailerLen <= MAX_TRAILER, `trailer len ${trailerLen} out of bounds`);
    trailerBodyStart = pos + 4;
    assert.equal(trailerBodyStart + trailerLen, archive.length, "strict EOF required after trailer");
    assert.equal(archive[trailerBodyStart], 0x30);
    assert.notEqual(archive[trailerBodyStart + 1], 0x80);
    assert.ok(recs.length >= 3, `17 MiB incompressible must span >= 3 chunks, got ${recs.length}`);

    assertOk(
      runBash(`source "$1"; frame_backup_prepare "$2"; frame_backup_decode "$3" | tar xzf - -C "$4"`, [
        keysA,
        archivePath,
        restoreDir,
      ]),
      "restore 17 MiB",
    );
    const restored = await readFile(path.join(restoreDir, "uncompressible.bin"));
    assert.equal(restored.length, payload.length);
    assert.equal(sha256(restored), payloadHash);
    assert.equal(await readFile(path.join(restoreDir, "nested", "marker.txt"), "utf8"), marker);
  });

  await t.test("错误身份与缺块/调序/改密文/过长/截断/尾随内容均拒收且零明文泄漏", async (st) => {
    assert.ok(recs.length >= 3, "prerequisite: chunked archive not produced");
    const [c0Start, c0End] = recs[0]!;
    const [c1Start, c1End] = recs[1]!;
    const [cLastStart, cLastEnd] = recs[recs.length - 1]!;
    const mutatePath = path.join(temp, "mutated.cms");

    const decode = (file: string, keys: string) =>
      runBash(`source "$1"; frame_backup_prepare "$2"; frame_backup_decode "$3"`, [keys, file]);

    await st.test("wrong-identity", () => {
      assertRejected(decode(archivePath, keysB), "wrong-identity", { requireZeroStdout: true });
    });

    // 逐项构造并立即删除，避免同时在内存中持有多个 17 MiB 变体。
    const cases: Array<[string, () => Buffer]> = [
      ["missing-chunk", () => Buffer.concat([archive.subarray(0, c1Start), archive.subarray(c1End)])],
      [
        "reordered-chunks",
        () =>
          Buffer.concat([
            archive.subarray(0, c0Start),
            archive.subarray(c1Start, c1End),
            archive.subarray(c0Start, c0End),
            archive.subarray(c1End),
          ]),
      ],
      ["tampered-first-chunk", () => flipAt(archive, c0Start + 4 + ((c0End - c0Start - 4) >> 1))],
      ["tampered-last-chunk", () => flipAt(archive, cLastStart + 4 + ((cLastEnd - cLastStart - 4) >> 1))],
      ["tampered-trailer", () => flipAt(archive, trailerBodyStart + (trailerLen >> 1))],
      [
        "oversized-chunk-length",
        () => Buffer.concat([MAGIC, u32(MAX_CHUNK + 1), Buffer.alloc(MAX_CHUNK + 1), archive.subarray(sentinelPos)]),
      ],
      [
        "oversized-trailer-length",
        () => Buffer.concat([archive.subarray(0, sentinelPos + 4), u32(MAX_TRAILER + 1), Buffer.alloc(MAX_TRAILER + 1)]),
      ],
      ["truncated-header", () => MAGIC.subarray(0, 6)],
      ["truncated-mid-chunk", () => archive.subarray(0, c0End - 64)],
      ["truncated-missing-trailer", () => archive.subarray(0, sentinelPos + 4)],
      ["truncated-mid-trailer", () => archive.subarray(0, archive.length - 16)],
      ["trailing-bytes", () => Buffer.concat([archive, Buffer.from([0x00])])],
      ["unknown-header", () => Buffer.from("NOT-FRAME-OR-DER\n", "utf8")],
    ];

    for (const [name, build] of cases) {
      await st.test(name, async () => {
        await writeFile(mutatePath, build());
        try {
          assertRejected(decode(mutatePath, keysA), name, { requireZeroStdout: true });
        } finally {
          await rm(mutatePath, { force: true });
        }
      });
    }
  });

  await t.test("兼容旧版单块 -stream CMS 归档且错误身份拒收", async () => {
    const legacyArchive = path.join(temp, "legacy.cms");
    assertOk(
      runBash(
        `source "$1"; frame_backup_prepare "$2"; tar czf - -C "$3" ./nested/marker.txt | openssl cms -encrypt -aes-256-gcm -binary -stream -outform DER -recip "$FRAME_BACKUP_OPENSSL_CERT" > "$4"`,
        [keysA, srcDir, legacyArchive],
      ),
      "create legacy -stream CMS",
    );
    const legacyBytes = await readFile(legacyArchive);
    assert.notDeepEqual(legacyBytes.subarray(0, MAGIC.length), MAGIC);
    assert.equal(legacyBytes[0], 0x30);
    assert.equal(legacyBytes[1], 0x80);

    const decoded = runBash(
      `source "$1"; frame_backup_prepare "$2"; frame_backup_decode "$3" | tar xzOf - ./nested/marker.txt`,
      [keysA, legacyArchive],
    );
    assertOk(decoded, "decode legacy -stream CMS");
    assert.equal(decoded.stdout.toString("utf8"), marker);

    // 旧版走原 OpenSSL 单 CMS，不与新格式两遍校验的 stdout=0 要求混淆。
    const wrongLegacy = runBash(
      `source "$1"; frame_backup_prepare "$2"; frame_backup_decode "$3"`,
      [keysB, legacyArchive],
    );
    assertRejected(wrongLegacy, "legacy-wrong-identity", { requireZeroStdout: false });
  });

  await t.test("写入失败不提升 partial、自动清理 partial 且不破坏已有原档", async (st) => {
    const mismatchEnv = {
      FRAME_BACKUP_OPENSSL_CERT: path.join(keysA, "recovery.crt"),
      FRAME_BACKUP_OPENSSL_KEY: path.join(keysB, "recovery.key"),
    };
    const smallSrc = path.join(srcDir, "nested");

    await st.test("新目录校验失败不提升且不残留 partial", async () => {
      const freshDir = path.join(temp, "fail-fresh");
      await mkdir(freshDir, { mode: 0o700 });
      const res = runBash(
        `source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
        [path.join(temp, "unused-keys"), smallSrc, freshDir],
        mismatchEnv,
      );
      assertRejected(res, "mismatched cert/key write", { requireZeroStdout: false });
      await assertMissing(path.join(freshDir, "workspace.tar.gz.cms"));
      await assertMissing(path.join(freshDir, "workspace.tar.gz.cms.partial"));
    });

    await st.test("已有原档目录再次写入失败时原档保持完整且无 partial", async () => {
      const beforeHash = sha256(await readFile(archivePath));
      const res = runBash(
        `source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
        [path.join(temp, "unused-keys"), smallSrc, backupDir],
        mismatchEnv,
      );
      assertRejected(res, "mismatched cert/key overwrite", { requireZeroStdout: false });
      await assertMissing(`${archivePath}.partial`);
      assert.equal(sha256(await readFile(archivePath)), beforeHash);
    });

    await st.test("源目录缺失打包失败时不产出原档也不残留 partial", async () => {
      const emptyDir = path.join(temp, "fail-missing-src");
      await mkdir(emptyDir, { mode: 0o700 });
      const res = runBash(
        `source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
        [keysA, path.join(temp, "no-such-source"), emptyDir],
      );
      assertRejected(res, "missing source write", { requireZeroStdout: false });
      await assertMissing(path.join(emptyDir, "workspace.tar.gz.cms"));
      await assertMissing(path.join(emptyDir, "workspace.tar.gz.cms.partial"));
    });
  });
});

function resolveSystemBin(name: string): string {
  const res = spawnSync("bash", ["-c", `command -v "$1"`, "find-bin", name], {
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `required binary missing in PATH: ${name}`);
  return res.stdout.trim();
}

async function createIsolatedBinDir(
  root: string,
  name: string,
  overrides: Record<string, string>,
): Promise<string> {
  const binDir = path.join(root, name);
  await mkdir(binDir, { recursive: true });
  const baseBins = ["bash", "cat", "chmod", "dirname", "gzip", "head", "mktemp", "mv", "openssl", "python3", "rm", "tar"];
  for (const tool of baseBins) {
    if (Object.prototype.hasOwnProperty.call(overrides, tool)) continue;
    await symlink(resolveSystemBin(tool), path.join(binDir, tool));
  }
  for (const [tool, scriptBody] of Object.entries(overrides)) {
    const target = path.join(binDir, tool);
    await writeFile(target, scriptBody, "utf8");
    await chmod(target, 0o755);
  }
  return binDir;
}

test("workspace backup：pigz 可用/缺失/中途失败、新旧双向还原与脱敏耗时", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "frame-backup-pigz-"));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const realGzip = resolveSystemBin("gzip");
  const srcDir = path.join(temp, "workspace");
  const keysDir = path.join(temp, "keys");
  await mkdir(path.join(srcDir, "agent"), { recursive: true });

  const secretMarker = `secret-workspace-marker-${randomBytes(12).toString("hex")}`;
  const sampleData = Buffer.concat([Buffer.from("frame-compressible-header\n".repeat(400)), randomBytes(2 * 1024 * 1024)]);
  const sampleHash = sha256(sampleData);
  await Promise.all([
    writeFile(path.join(srcDir, "agent", "media.bin"), sampleData),
    writeFile(path.join(srcDir, "agent", "marker.txt"), secretMarker, "utf8"),
  ]);
  assertOk(runBash(`source "$1"; frame_backup_prepare "$2"`, [keysDir]), "prepare keys");

  const timingRe = /^Frame workspace backup timing: compressor=(pigz|gzip) write=\d+s readback=\d+s total=\d+s\.$/m;

  await t.test("pigz 可用时调用 pigz -p 2 -1 与 -dc -p 2，产出标准 tar.gz 且不含敏感计时信息", async () => {
    const pigzLog = path.join(temp, "pigz-ok.log");
    const gzipLog = path.join(temp, "gzip-unused.log");
    const binDir = await createIsolatedBinDir(temp, "bin-pigz-ok", {
      pigz: `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> ${JSON.stringify(pigzLog)}
if [[ "$*" == "-p 2 -1" ]]; then
  exec ${JSON.stringify(realGzip)} -1
elif [[ "$*" == "-dc -p 2" ]]; then
  exec ${JSON.stringify(realGzip)} -dc
else
  echo "unexpected pigz args: $*" >&2
  exit 2
fi
`,
      gzip: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(gzipLog)}
exec ${JSON.stringify(realGzip)} "$@"
`,
    });
    const outDir = path.join(temp, "backup-pigz");
    const restoreDir = path.join(temp, "restore-pigz");
    await Promise.all([mkdir(outDir, { mode: 0o700 }), mkdir(restoreDir)]);

    const res = runBash(
      `umask 077; source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
      [keysDir, srcDir, outDir],
      { PATH: binDir },
    );
    assertOk(res, "frame_backup_write with pigz");
    assert.equal(res.stdout.length, 0, "frame_backup_write stdout must stay clean");
    const stderrText = res.stderr.toString("utf8");
    const match = timingRe.exec(stderrText);
    assert.ok(match && match[1] === "pigz", `expected pigz timing line, got: ${stderrText}`);
    assert.equal(stderrText.includes(secretMarker), false, "timing stderr must not leak workspace content");
    assert.equal(stderrText.includes(outDir), false, "timing stderr must not leak backup path");
    assert.equal(stderrText.includes(keysDir), false, "timing stderr must not leak key path");

    const pigzCalls = (await readFile(pigzLog, "utf8")).trim().split("\n");
    assert.deepEqual(pigzCalls, ["-p 2 -1", "-dc -p 2"]);
    await assertMissing(gzipLog);

    const archivePath = path.join(outDir, "workspace.tar.gz.cms");
    assert.equal((await stat(archivePath)).mode & 0o777, 0o600);
    await assertMissing(`${archivePath}.partial`);
    await assertMissing(path.join(outDir, "workspace-files.txt.partial"));

    // 不依赖 pigz，用原 tar xzf - 完整还原（验证标准 tar.gz 格式双向兼容）
    const noPigzBin = await createIsolatedBinDir(temp, "bin-restore-no-pigz", {});
    assertOk(
      runBash(
        `source "$1"; frame_backup_prepare "$2"; frame_backup_decode "$3" | tar xzf - -C "$4"`,
        [keysDir, archivePath, restoreDir],
        { PATH: noPigzBin },
      ),
      "restore pigz-written archive without pigz",
    );
    assert.equal(sha256(await readFile(path.join(restoreDir, "agent", "media.bin"))), sampleHash);
    assert.equal(await readFile(path.join(restoreDir, "agent", "marker.txt"), "utf8"), secretMarker);
  });

  await t.test("pigz 缺失时回退 gzip -1 与 gzip -dc，且旧 tar czf 归档与新归档均可还原", async () => {
    const gzipLog = path.join(temp, "gzip-fallback.log");
    const binDir = await createIsolatedBinDir(temp, "bin-no-pigz", {
      gzip: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(gzipLog)}
exec ${JSON.stringify(realGzip)} "$@"
`,
    });
    const outDir = path.join(temp, "backup-gzip");
    const restoreNewDir = path.join(temp, "restore-gzip-new");
    const restoreOldDir = path.join(temp, "restore-gzip-old");
    await Promise.all([mkdir(outDir, { mode: 0o700 }), mkdir(restoreNewDir), mkdir(restoreOldDir)]);

    const res = runBash(
      `umask 077; source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
      [keysDir, srcDir, outDir],
      { PATH: binDir },
    );
    assertOk(res, "frame_backup_write without pigz");
    const stderrText = res.stderr.toString("utf8");
    const match = timingRe.exec(stderrText);
    assert.ok(match && match[1] === "gzip", `expected gzip timing line, got: ${stderrText}`);
    const gzipCalls = (await readFile(gzipLog, "utf8")).trim().split("\n");
    assert.deepEqual(gzipCalls, ["-1", "-dc"]);

    const newArchive = path.join(outDir, "workspace.tar.gz.cms");
    assert.equal((await stat(newArchive)).mode & 0o777, 0o600);
    assertOk(
      runBash(
        `source "$1"; frame_backup_prepare "$2"; frame_backup_decode "$3" | tar xzf - -C "$4"`,
        [keysDir, newArchive, restoreNewDir],
        { PATH: binDir },
      ),
      "restore gzip -1 archive",
    );
    assert.equal(sha256(await readFile(path.join(restoreNewDir, "agent", "media.bin"))), sampleHash);

    // 旧版 tar czf（默认 gzip -6）生成的 FRAME-CMS-1 归档同样可经原路径和 frame_backup_decompress 还原
    const oldArchive = path.join(temp, "legacy-gzip6.tar.gz.cms");
    assertOk(
      runBash(
        `source "$1"; frame_backup_prepare "$2"; tar czf - -C "$3" . | frame_backup_encode > "$4"`,
        [keysDir, srcDir, oldArchive],
        { PATH: binDir },
      ),
      "create old gzip -6 archive",
    );
    assertOk(
      runBash(
        `source "$1"; frame_backup_prepare "$2"; frame_backup_decode "$3" | tar xzf - -C "$4"`,
        [keysDir, oldArchive, restoreOldDir],
        { PATH: binDir },
      ),
      "restore old gzip -6 archive",
    );
    assert.equal(sha256(await readFile(path.join(restoreOldDir, "agent", "media.bin"))), sampleHash);
    assert.equal(await readFile(path.join(restoreOldDir, "agent", "marker.txt"), "utf8"), secretMarker);
  });

  await t.test("pigz 写入中途失败绝不吞错或回退 gzip，不留原档/清单/partial，也不破坏已有原档", async (st) => {
    const gzipSpyLog = path.join(temp, "gzip-must-not-run.log");
    const binFailWrite = await createIsolatedBinDir(temp, "bin-pigz-fail-write", {
      pigz: `#!/usr/bin/env bash
set -euo pipefail
# 写入部分压缩字节后中途异常退出，验证 pipefail + && 链不会生成假成功或回退 gzip。
${JSON.stringify(realGzip)} -1 | head -c 4096 || true
echo "simulated pigz mid-stream crash" >&2
exit 1
`,
      gzip: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(gzipSpyLog)}
exec ${JSON.stringify(realGzip)} "$@"
`,
    });

    await st.test("新目录与 if 条件调用均拒绝并零残留", async () => {
      const failDir = path.join(temp, "backup-fail-mid");
      await mkdir(failDir, { mode: 0o700 });
      const res = runBash(
        `source "$1"; frame_backup_prepare "$2"; if frame_backup_write "$3" "$4"; then echo FAKE_SUCCESS; exit 0; else exit 42; fi`,
        [keysDir, srcDir, failDir],
        { PATH: binFailWrite },
      );
      assert.equal(res.status, 42, `expected failure branch (42), got ${res.status}: ${res.stderr.toString("utf8")}`);
      assert.equal(res.stdout.toString("utf8").includes("FAKE_SUCCESS"), false);
      assert.equal(timingRe.test(res.stderr.toString("utf8")), false, "failed write must not emit success timing");
      await assertMissing(path.join(failDir, "workspace.tar.gz.cms"));
      await assertMissing(path.join(failDir, "workspace.tar.gz.cms.partial"));
      await assertMissing(path.join(failDir, "workspace-files.txt"));
      await assertMissing(path.join(failDir, "workspace-files.txt.partial"));
      await assertMissing(gzipSpyLog);
    });

    await st.test("已有原档目录在 pigz 中途失败时原档与清单完整不变", async () => {
      const keepDir = path.join(temp, "backup-keep-existing");
      await mkdir(keepDir, { mode: 0o700 });
      const noPigzBin = await createIsolatedBinDir(temp, "bin-seed-existing", {});
      assertOk(
        runBash(
          `umask 077; source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
          [keysDir, srcDir, keepDir],
          { PATH: noPigzBin },
        ),
        "seed existing backup",
      );
      const beforeArchiveHash = sha256(await readFile(path.join(keepDir, "workspace.tar.gz.cms")));
      const beforeList = await readFile(path.join(keepDir, "workspace-files.txt"), "utf8");

      const res = runBash(
        `umask 077; source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
        [keysDir, srcDir, keepDir],
        { PATH: binFailWrite },
      );
      assertRejected(res, "pigz mid-stream fail over existing", { requireZeroStdout: true });
      assert.equal(sha256(await readFile(path.join(keepDir, "workspace.tar.gz.cms"))), beforeArchiveHash);
      assert.equal(await readFile(path.join(keepDir, "workspace-files.txt"), "utf8"), beforeList);
      await assertMissing(path.join(keepDir, "workspace.tar.gz.cms.partial"));
      await assertMissing(path.join(keepDir, "workspace-files.txt.partial"));
      await assertMissing(gzipSpyLog);
    });

    await st.test("回读阶段 pigz -dc -p 2 中途失败同样中止并不发布原档", async () => {
      const binFailReadback = await createIsolatedBinDir(temp, "bin-pigz-fail-readback", {
        pigz: `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == "-p 2 -1" ]]; then
  exec ${JSON.stringify(realGzip)} -1
fi
echo "simulated pigz readback crash" >&2
exit 1
`,
        gzip: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(gzipSpyLog)}
exec ${JSON.stringify(realGzip)} "$@"
`,
      });
      const failRbDir = path.join(temp, "backup-fail-readback");
      await mkdir(failRbDir, { mode: 0o700 });
      const res = runBash(
        `umask 077; source "$1"; frame_backup_prepare "$2"; frame_backup_write "$3" "$4"`,
        [keysDir, srcDir, failRbDir],
        { PATH: binFailReadback },
      );
      assertRejected(res, "pigz readback failure", { requireZeroStdout: true });
      assert.equal(timingRe.test(res.stderr.toString("utf8")), false);
      await assertMissing(path.join(failRbDir, "workspace.tar.gz.cms"));
      await assertMissing(path.join(failRbDir, "workspace.tar.gz.cms.partial"));
      await assertMissing(path.join(failRbDir, "workspace-files.txt"));
      await assertMissing(path.join(failRbDir, "workspace-files.txt.partial"));
      await assertMissing(gzipSpyLog);
    });
  });

  await t.test("deploy-frame.sh 维护窗口计时点在正常恢复与失败恢复路径均保留脱敏秒差日志", async () => {
    const deployText = await readFile(DEPLOY_SCRIPT, "utf8");
    assert.ok(deployText.includes("maintenance_closed_sec=$SECONDS"));
    assert.ok(deployText.includes('Frame maintenance window timing: closed_to_restored=%ss.'));
    assert.ok(deployText.includes("if ((entry_changed)); then restore_entry; fi"));

    // 校验正常恢复与失败回滚子壳内均继承 SECONDS 起点并仅输出脱敏整数秒差
    const res = runBash(
      `maintenance_closed_sec=$SECONDS
       restore_entry() {
         if [[ -n \${maintenance_closed_sec:-} ]]; then
           printf 'Frame maintenance window timing: closed_to_restored=%ss.\\n' "$((SECONDS - maintenance_closed_sec))" >&2
           maintenance_closed_sec=""
         fi
       }
       ( set -e; restore_entry )
       restore_entry`,
      [],
    );
    assertOk(res, "maintenance timing normal and rollback subshell");
    assert.equal(res.stdout.length, 0);
    const lines = res.stderr.toString("utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.match(line, /^Frame maintenance window timing: closed_to_restored=\d+s\.$/);
    }
  });
});
