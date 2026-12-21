import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "ci-cd.yml");
const TRUSTED_MAIN_GUARD = "github.ref == 'refs/heads/main' && github.event_name != 'pull_request'";

function asList(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function stepText(step) {
  return JSON.stringify(step);
}

function assertReleaseWorkflowContract(doc) {
  assert.equal(doc.concurrency, undefined, "禁止顶层 concurrency，避免取消生产 deploy");
  const jobs = doc.jobs ?? {};
  const { test: testJob, images: imagesJob, verify: verifyJob, deploy: deployJob } = jobs;
  assert.ok(testJob && imagesJob && verifyJob && deployJob, "必须包含 test/images/verify/deploy 四个作业");

  // 1) 五路 test 与独立 images 并行启动，互不阻塞。
  assert.deepEqual(asList(testJob.needs), [], "test 不应等待其他 job");
  assert.deepEqual(asList(imagesJob.needs), [], "images 必须与 test 同时开始");

  const lanes = testJob.strategy?.matrix?.include?.map((x) => x.lane) ?? [];
  assert.deepEqual(lanes, ["core", "agent-1", "agent-2", "agent-3", "agent-4"]);
  assert.equal(testJob.strategy?.["fail-fast"], false);
  assert.doesNotMatch(JSON.stringify(testJob), /secrets\./, "test 作业禁止接触任何凭据");

  const testDepsIdx = testJob.steps.findIndex((s) => /\bzstd\b/.test(s.run ?? ""));
  const coreIdx = testJob.steps.findIndex((s) => s.if === "matrix.lane == 'core'");
  assert.ok(testDepsIdx >= 0 && coreIdx > testDepsIdx, "test 必须在执行 core（含镜像归档测试）前确保 zstd 可用");
  const coreStep = testJob.steps[coreIdx];
  assert.ok(coreStep?.run, "test 必须包含 core 检查步骤");
  for (const required of [
    "npm audit --omit=dev --audit-level=high",
    "npm run contracts:check",
    "verify-openapi.py",
    "bash -n scripts/deploy-frame.sh",
    "bash -n scripts/frame-image-archive.sh",
    "bash -n scripts/prepare-frame-runner-disk.sh",
    "npm run typecheck",
    "npm run test:ultra",
    "node --test scripts/test-agent-test-shards.mjs",
    "node --test scripts/test-release-workflow.mjs",
    "bash scripts/test-frame-image-archive.sh",
    "npm run test:core --workspace @video-factory/studio",
    "npm run build",
  ]) {
    assert.ok(coreStep.run.includes(required), `core 缺少必要检查: ${required}`);
  }

  // 2) images：显式安装 Node 22、无生产凭据、无外推，PR 不碰 ACR，保留双镜像/manifest/smoke/三场演练/打包+摘要输出+覆盖上传。
  const imagesNodeSetup = imagesJob.steps.find((s) => s.uses?.startsWith("actions/setup-node@") && String(s.with?.["node-version"]) === "22");
  assert.ok(imagesNodeSetup, "images 必须显式配置 actions/setup-node node-version: 22（smoke-frame-release.sh 强制要求宿主 Node 22）");
  const imagesJson = JSON.stringify(imagesJob);
  assert.doesNotMatch(imagesJson, /secrets\.(SERVER_|SSH_|PROJECT_PATH|PUBLIC_HEALTH_URL)/, "images 禁止接触生产凭据");
  assert.doesNotMatch(imagesJson, /\bdocker\s+push\b/, "images 门禁前禁止外推镜像");

  for (const step of imagesJob.steps) {
    if (/secrets\./.test(stepText(step))) {
      assert.equal(step.if, TRUSTED_MAIN_GUARD, `images 含凭据步骤必须仅限可信 main: ${step.name}`);
      assert.doesNotMatch(stepText(step), /\bdocker\s+push\b/);
    }
  }

  const imagesRuns = imagesJob.steps.map((s) => s.run ?? "").join("\n");
  for (const required of [
    "bash scripts/prepare-frame-runner-disk.sh",
    "video-factory:release-$GITHUB_SHA",
    "frame-creative:release-$GITHUB_SHA",
    "frame-release.json",
    "smoke-studio-container.mjs",
    "bash scripts/smoke-frame-release.sh",
    "bash scripts/frame-image-archive.sh pack frame-images.tar.zst",
    "sha256sum frame-images.tar.zst",
  ]) {
    assert.ok(imagesRuns.includes(required), `images 缺少必要步骤: ${required}`);
  }

  const packStep = imagesJob.steps.find((s) => s.id === "pack");
  assert.ok(packStep?.run?.includes('"$BASE_TAG"'), "ACR 新建 base 时 pack 必须一并打包 baseTag");
  assert.ok(imagesJob.outputs?.manifest_sha256 && imagesJob.outputs?.archive_sha256, "images 必须通过 job outputs 中转摘要");

  const imgUploads = imagesJob.steps.filter((s) => s.uses?.startsWith("actions/upload-artifact@"));
  const uploadedNames = new Set(imgUploads.map((s) => s.with?.name));
  for (const name of ["frame-release-manifest", "frame-release-images", "frame-release-rehearsal"]) {
    assert.ok(uploadedNames.has(name), `images 缺少 artifact 上传: ${name}`);
  }
  for (const upload of imgUploads) {
    assert.equal(upload.with?.overwrite, true, `重跑安全要求 upload-artifact 设置 overwrite: true (${upload.with?.name})`);
  }

  // 3) verify：保留门禁名、needs=[test, images]、先验证分片与清单摘要，门禁通过后才按需加载并推 ACR。
  assert.equal(verifyJob.name, "Test and build Frame", "必须保留既有受保护状态检查名称");
  assert.deepEqual([...asList(verifyJob.needs)].sort(), ["images", "test"]);
  assert.doesNotMatch(JSON.stringify(verifyJob), /\bnpm\s+ci\b/, "verify 轻量门禁不应重跑 npm ci");
  assert.equal(verifyJob.outputs?.transport, "${{ steps.transport.outputs.mode }}", "verify transport 输出不得用 || 兜底掩盖缺失");

  const expectedShardCount = (testJob.strategy?.matrix?.include ?? []).filter((x) => Number(x.shard) > 0).length;
  const shardVerifyIdx = verifyJob.steps.findIndex((s) => (s.run ?? "").includes(`agent-test-shards.mjs verify ${expectedShardCount}`));
  const manifestVerifyIdx = verifyJob.steps.findIndex((s) => (s.run ?? "").includes("actual_manifest_sha256"));
  const acrDiskPrepIdx = verifyJob.steps.findIndex((s) => (s.run ?? "").includes("prepare-frame-runner-disk.sh"));
  const acrDownloadIdx = verifyJob.steps.findIndex((s) => s.uses?.startsWith("actions/download-artifact@") && s.with?.name === "frame-release-images");
  const acrPushIdx = verifyJob.steps.findIndex((s) => /\bdocker\s+push\b/.test(s.run ?? ""));
  assert.ok(shardVerifyIdx >= 0 && manifestVerifyIdx > shardVerifyIdx, `verify 必须依次验证 ${expectedShardCount} 分片与清单 SHA/摘要`);
  assert.ok(acrDiskPrepIdx > manifestVerifyIdx && acrDiskPrepIdx < acrDownloadIdx, "verify 必须在门禁通过后、ACR 下载归档前执行磁盘检查");
  assert.ok(
    verifyJob.steps[acrDiskPrepIdx].if?.includes(TRUSTED_MAIN_GUARD) && verifyJob.steps[acrDiskPrepIdx].if?.includes("mode == 'acr'"),
    "verify 磁盘检查仅限可信 main + ACR 分支",
  );
  assert.ok(acrPushIdx > acrDownloadIdx, "ACR 推送必须严格位于门禁校验与归档下载之后");

  const acrPushStep = verifyJob.steps[acrPushIdx];
  assert.ok(acrPushStep.if?.includes(TRUSTED_MAIN_GUARD) && acrPushStep.if?.includes("mode == 'acr'"));
  assert.ok(acrPushStep.run.includes("bash scripts/frame-image-archive.sh load"));
  assert.ok(acrPushStep.run.includes("docker") && acrPushStep.run.includes("inspect"), "推送前必须核对加载后的镜像 ID 与标签");

  for (const step of verifyJob.steps) {
    if (/secrets\.ACR_/.test(stepText(step))) {
      assert.ok(step.if?.includes(TRUSTED_MAIN_GUARD), `verify 接触 ACR 凭据步骤必须仅限可信 main: ${step.name}`);
    }
  }

  // 4) deploy：保留生产保护、显式正整数保留策略变量、archive 单次 scp+远端验摘要加载、ACR 0600 密码文件不打包。
  assert.deepEqual(asList(deployJob.needs), ["verify"]);
  assert.equal(deployJob.if, TRUSTED_MAIN_GUARD);
  assert.equal(deployJob.environment, "production");
  assert.equal(deployJob.concurrency?.["cancel-in-progress"], false, "生产 deploy 绝不可被新提交取消");

  const archiveScps = deployJob.steps.filter(
    (s) => s.uses?.startsWith("appleboy/scp-action@") && (s.if ?? "").includes("transport == 'archive'"),
  );
  assert.equal(archiveScps.length, 1, "archive 运输必须合并为单次 scp");
  const archiveSource = archiveScps[0].with?.source ?? "";
  for (const ext of [".bundle", ".json", ".tar.zst"]) {
    assert.ok(archiveSource.includes(ext), `archive 单次 scp 缺少 ${ext}`);
  }
  assert.doesNotMatch(archiveSource, /password/i, "archive scp 严禁包含密码文件");

  const acrBundleScp = deployJob.steps.find(
    (s) => s.uses?.startsWith("appleboy/scp-action@") && (s.if ?? "").includes("transport == 'acr'") && (s.with?.source ?? "").includes(".bundle"),
  );
  assert.match(String(acrBundleScp?.with?.command_timeout ?? ""), /^[1-9]\d*m$/, "ACR bundle+manifest scp 必须显式配置超时");
  const pwScp = deployJob.steps.find(
    (s) => s.uses?.startsWith("appleboy/scp-action@") && (s.with?.source ?? "").includes("frame-acr-password-"),
  );
  assert.match(String(pwScp?.with?.command_timeout ?? ""), /^[1-9]\d*m$/, "ACR 密码文件 scp 必须显式配置超时");

  const pwStageStep = deployJob.steps.find((s) => (s.run ?? "").includes("frame-acr-password-"));
  assert.ok(pwStageStep?.run?.includes("install -m 600"), "ACR 密码文件必须保持 0600 权限");

  const sshStep = deployJob.steps.find((s) => s.uses?.startsWith("appleboy/ssh-action@"));
  assert.ok(sshStep?.with?.script, "deploy 必须包含远端 SSH 发布步骤");
  assert.ok((sshStep.with?.envs ?? "").includes("TRANSPORT") && (sshStep.with?.envs ?? "").includes("MANIFEST_SHA256"));
  const remoteScript = sshStep.with.script;
  assert.match(remoteScript, /flock\s+-w\s+[1-9]\d*\s+9/, "远端 deploy 必须持有带超时的 flock 部署锁");
  for (const required of [
    "trap 'rm -f",
    "git bundle verify",
    "git merge-base --is-ancestor",
    'sha256sum "$RELEASE_MANIFEST"',
    'if [[ "$TRANSPORT" == acr ]]; then',
    'elif [[ "$TRANSPORT" == archive ]]; then',
    'bash "$release_path/scripts/acr-pull-frame.sh"',
    'bash "$release_path/scripts/frame-image-archive.sh" load "$image" "$ARCHIVE_SHA256"',
  ]) {
    assert.ok(remoteScript.includes(required), `远端 deploy 缺少保护: ${required}`);
  }
  assert.ok(
    remoteScript.indexOf('sha256sum "$RELEASE_MANIFEST"') < remoteScript.indexOf('if [[ "$TRANSPORT" == acr ]]; then'),
    "远端必须在拉取/导入镜像前先核对 manifest 摘要",
  );

  // 按 deploy-frame.sh 既有契约验证三项保留参数均显式传正整数给发布脚本，不锁死具体业务数值。
  const deployLines = remoteScript.split(/\r?\n/).filter((line) => line.includes('bash "$release_path/scripts/deploy-frame.sh"'));
  assert.equal(deployLines.length, 1, '远端脚本必须调用一次 bash "$release_path/scripts/deploy-frame.sh"');
  const deployCmdLine = deployLines[0];
  for (const key of ["FRAME_KEEP_BEFORE_CONTAINERS", "FRAME_KEEP_BACKUPS", "FRAME_KEEP_RELEASE_IMAGES"]) {
    const match = new RegExp(`(?:^|\\s)${key}=([^\\s]+)(?=\\s)`).exec(deployCmdLine);
    assert.ok(match, `deploy-frame.sh 调用缺少显式保留变量: ${key}`);
    assert.match(match[1], /^[1-9]\d*$/, `${key} 必须为正整数（deploy-frame.sh 契约），实得: ${match[1]}`);
  }
}

test("ci-cd.yml 满足并行流水线、凭据隔离、门禁、归档校验与生产部署契约", () => {
  const doc = parseYaml(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  assertReleaseWorkflowContract(doc);
});

test("ci-cd.yml 所有内联 run 与远端 ssh script 均通过 bash -n 语法检查且无裸 [[ ]] 阻断", () => {
  const doc = parseYaml(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
    for (const [idx, step] of (job.steps ?? []).entries()) {
      for (const [field, script] of [["run", step.run], ["with.script", step.with?.script]]) {
        if (typeof script !== "string") continue;
        // 替换 GitHub Actions 表达式为安全占位符后用 bash -n 校验脚本语法。
        const sanitized = script.replace(/\$\{\{[^}]+\}\}/g, "GHA_EXPR");
        const res = spawnSync("bash", ["-n"], { input: sanitized, encoding: "utf8" });
        assert.equal(res.status, 0, `jobs.${jobId}.steps[${idx}].${field} (${step.name ?? "unnamed"}) bash -n 失败:\n${res.stderr}`);
        // 防止 bash 3.2 下 set -e 对独立 [[ ... ]] 失效：所有阻断型 [[ ... ]] 必须显式接 || exit。
        for (const line of script.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.startsWith("[[ ") && !trimmed.includes("||")) {
            assert.fail(`jobs.${jobId}.steps[${idx}].${field} 含无显式 || exit 保护的独立 [[ ]]: ${trimmed}`);
          }
        }
      }
    }
  }
});

test("verify 门禁 manifest 摘要校验脚本实跑：正例通过，空 ARCHIVE_SHA256、错 manifest 摘要与错 SHA 均阻断", (t) => {
  const doc = parseYaml(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const gateStep = doc.jobs.verify.steps.find((s) => s.name === "Verify release manifest SHA and digests");
  assert.ok(gateStep?.run);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-manifest-gate-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gateDir = path.join(tmp, "frame-release-gate");
  fs.mkdirSync(gateDir, { recursive: true });

  const sha = "dc0d1c001234567890abcdef1234567890abcdef";
  const goodArchiveSha = "a".repeat(64);
  const manifestPath = path.join(gateDir, "frame-release.json");
  const writeManifest = (manifestSha) => {
    const body = JSON.stringify({
      sha: manifestSha,
      platform: "linux/amd64",
      app: { tag: `video-factory:release-${manifestSha}`, id: `sha256:${"1".repeat(64)}` },
      creative: { tag: `frame-creative:release-${manifestSha}`, id: `sha256:${"2".repeat(64)}` },
    }, null, 2);
    fs.writeFileSync(manifestPath, body, "utf8");
    return createHash("sha256").update(body).digest("hex");
  };
  const runGate = (envOverrides) => spawnSync("bash", ["-eo", "pipefail", "-c", gateStep.run], {
    env: { ...process.env, RUNNER_TEMP: tmp, GITHUB_SHA: sha, ...envOverrides },
    encoding: "utf8",
  });

  const validManifestSha256 = writeManifest(sha);
  const ok = runGate({ MANIFEST_SHA256: validManifestSha256, ARCHIVE_SHA256: goodArchiveSha });
  assert.equal(ok.status, 0, ok.stderr);

  const emptyArchive = runGate({ MANIFEST_SHA256: validManifestSha256, ARCHIVE_SHA256: "" });
  assert.notEqual(emptyArchive.status, 0, "空 ARCHIVE_SHA256 必须立即非 0 阻断");

  const wrongManifestDigest = runGate({ MANIFEST_SHA256: "b".repeat(64), ARCHIVE_SHA256: goodArchiveSha });
  assert.notEqual(wrongManifestDigest.status, 0, "错误 manifest 摘要必须立即非 0 阻断");

  const mismatchedManifestSha256 = writeManifest("f".repeat(40));
  const wrongShaContent = runGate({ MANIFEST_SHA256: mismatchedManifestSha256, ARCHIVE_SHA256: goodArchiveSha });
  assert.notEqual(wrongShaContent.status, 0, "manifest 内 SHA 与 GITHUB_SHA 不一致必须非 0 阻断");
});

test("prepare-frame-runner-disk.sh 隔离模拟：高余量早退、低余量仅删3目录、异常读数可见、非托管环境拒删", (t) => {
  const scriptPath = path.join(REPO_ROOT, "scripts", "prepare-frame-runner-disk.sh");
  assert.equal(spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" }).status, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runner-disk-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mockBin = path.join(tmp, "bin");
  fs.mkdirSync(mockBin, { recursive: true });
  const sudoLog = path.join(tmp, "sudo.log");

  const writeMock = (name, body) => {
    const p = path.join(mockBin, name);
    fs.writeFileSync(p, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  };
  fs.symlinkSync("/bin/bash", path.join(mockBin, "bash"));
  fs.symlinkSync("/usr/bin/awk", path.join(mockBin, "awk"));
  writeMock("uname", 'printf "%s\\n" "${MOCK_UNAME:-Linux}"');
  writeMock("sudo", 'printf "%s\\n" "$*" >> "$MOCK_SUDO_LOG"');
  writeMock("df", [
    'if [[ "$1" == "-Pk" ]]; then',
    '  if [[ "${MOCK_DF_FAIL:-0}" == 1 ]]; then echo "df: mock failure" >&2; exit 1; fi',
    '  printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/root 100000000 10000000 %s 10%% /\\n" "${MOCK_DF_AVAIL}"',
    'else',
    '  echo "Filesystem Size Used Avail Use% Mounted on"',
    'fi',
  ].join("\n"));

  const runScript = (env) => {
    fs.rmSync(sudoLog, { force: true });
    // PATH 严格仅含 mockBin（只链接 bash/awk 并提供假 uname/df/sudo），杜绝回落真实 sudo/rm。
    const res = spawnSync("/bin/bash", [scriptPath], {
      env: {
        PATH: mockBin,
        MOCK_SUDO_LOG: sudoLog,
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "github-hosted",
        RUNNER_OS: "Linux",
        ...env,
      },
      encoding: "utf8",
    });
    const sudoCalls = fs.existsSync(sudoLog) ? fs.readFileSync(sudoLog, "utf8").trim().split("\n").filter(Boolean) : [];
    return { ...res, sudoCalls };
  };

  // 1) 高余量（85 GiB >= 32 GiB）：早退并记录日志，不调用 sudo。
  const high = runScript({ MOCK_DF_AVAIL: String(85 * 1024 * 1024) });
  assert.equal(high.status, 0, high.stderr);
  assert.match(high.stdout, /skipping cleanup/);
  assert.deepEqual(high.sudoCalls, []);

  // 2) 低余量（20 GiB < 32 GiB）：仅在 GitHub 托管 Linux 下调用原 3 目录清理。
  const low = runScript({ MOCK_DF_AVAIL: String(20 * 1024 * 1024) });
  assert.equal(low.status, 0, low.stderr);
  assert.match(low.stdout, /reclaiming preinstalled runner directories/);
  assert.deepEqual(low.sudoCalls, ["rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc"]);

  // 3) 读数无效（非数字或 df 报错）：stderr 显式告警可见，在托管 Linux 下安全兜底原 3 目录。
  const badRead = runScript({ MOCK_DF_AVAIL: "N/A" });
  assert.equal(badRead.status, 0);
  assert.match(badRead.stderr, /WARNING: unreadable 'df -Pk \/'.*N\/A/);
  assert.deepEqual(badRead.sudoCalls, ["rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc"]);

  const dfFail = runScript({ MOCK_DF_FAIL: "1" });
  assert.equal(dfFail.status, 0);
  assert.match(dfFail.stderr, /WARNING: unreadable 'df -Pk \/'/);
  assert.deepEqual(dfFail.sudoCalls, ["rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc"]);

  // 4) 非 GitHub 托管或非 Linux（本机/生产 ECS）：即使低余量也严禁调用 sudo 删除。
  for (const unsafeEnv of [
    { GITHUB_ACTIONS: "", MOCK_DF_AVAIL: "1000" },
    { RUNNER_ENVIRONMENT: "self-hosted", MOCK_DF_AVAIL: "1000" },
    { RUNNER_OS: "macOS", MOCK_UNAME: "Darwin", MOCK_DF_AVAIL: "1000" },
  ]) {
    const skipped = runScript(unsafeEnv);
    assert.equal(skipped.status, 0);
    assert.match(skipped.stderr, /skip: non-GitHub-hosted or non-Linux/);
    assert.deepEqual(skipped.sudoCalls, [], `非托管/非Linux环境严禁删文件: ${JSON.stringify(unsafeEnv)}`);
  }
});

test("工作流契约负例：破坏并行、缺失门禁、PR 碰凭据、缺 overwrite、改保留数或拆 scp 均被拦截", () => {
  const baseDoc = parseYaml(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const clone = () => structuredClone(baseDoc);

  const mutations = [
    ["images 缺失显式 Node 22 安装", (d) => {
      d.jobs.images.steps = d.jobs.images.steps.filter((s) => s.uses !== "actions/setup-node@v4");
    }],
    ["images 等待 test 破坏并行", (d) => { d.jobs.images.needs = "test"; }],
    ["verify 漏依赖 images", (d) => { d.jobs.verify.needs = ["test"]; }],
    ["verify 改名破坏分支保护", (d) => { d.jobs.verify.name = "Verify Gate"; }],
    ["verify transport 用 || 掩盖缺失", (d) => {
      d.jobs.verify.outputs.transport = "${{ steps.transport.outputs.mode || 'archive' }}";
    }],
    ["images 违规外推", (d) => { d.jobs.images.steps.push({ name: "bad", run: "docker push foo" }); }],
    ["images 在 PR 暴露 ACR 凭据", (d) => {
      const s = d.jobs.images.steps.find((x) => x.id === "acr_base");
      delete s.if;
    }],
    ["images 缺失 overwrite 导致重跑混包", (d) => {
      const u = d.jobs.images.steps.find((x) => x.with?.name === "frame-release-images");
      u.with.overwrite = false;
    }],
    ["verify 门禁前偷跑 ACR 推送", (d) => {
      const i = d.jobs.verify.steps.findIndex((x) => /\bdocker\s+push\b/.test(x.run ?? ""));
      const [pushStep] = d.jobs.verify.steps.splice(i, 1);
      d.jobs.verify.steps.unshift(pushStep);
    }],
    ["deploy 允许取消生产部署", (d) => { d.jobs.deploy.concurrency["cancel-in-progress"] = true; }],
    ["deploy 远端省略 manifest 摘要核验", (d) => {
      const s = d.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/ssh-action@"));
      s.with.script = s.with.script.replace('sha256sum "$RELEASE_MANIFEST"', 'true');
    }],
    ["deploy 远端靠密码文件猜测模式而非 TRANSPORT", (d) => {
      const s = d.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/ssh-action@"));
      s.with.script = s.with.script.replace('if [[ "$TRANSPORT" == acr ]]; then', 'if [[ -s "$acr_password_file" ]]; then');
    }],
    ["deploy 缺失保留变量 FRAME_KEEP_BACKUPS", (d) => {
      const s = d.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/ssh-action@"));
      s.with.script = s.with.script.replace(/FRAME_KEEP_BACKUPS=\S+\s+/, "");
    }],
    ["deploy 保留变量设为无效 0", (d) => {
      const s = d.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/ssh-action@"));
      s.with.script = s.with.script.replace(/FRAME_KEEP_BACKUPS=\S+/, "FRAME_KEEP_BACKUPS=0");
    }],
    ["deploy 保留变量设为非正整数", (d) => {
      const s = d.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/ssh-action@"));
      s.with.script = s.with.script.replace(/FRAME_KEEP_RELEASE_IMAGES=\S+/, "FRAME_KEEP_RELEASE_IMAGES=abc");
    }],
    ["deploy 保留变量传给错误脚本", (d) => {
      const s = d.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/ssh-action@"));
      s.with.script = s.with.script.replace('bash "$release_path/scripts/deploy-frame.sh"', 'bash "$release_path/scripts/other.sh"');
    }],
    ["deploy archive 拆成两次 scp", (d) => {
      const s = d.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/scp-action@") && (x.if ?? "").includes("archive"));
      d.jobs.deploy.steps.push(structuredClone(s));
    }],
  ];

  // 正例补充：合法调整保留正整数（如 1/3/2）不应触发误报。
  const tunedRetention = clone();
  const ssh = tunedRetention.jobs.deploy.steps.find((x) => x.uses?.startsWith("appleboy/ssh-action@"));
  ssh.with.script = ssh.with.script
    .replace(/FRAME_KEEP_BEFORE_CONTAINERS=\S+/, "FRAME_KEEP_BEFORE_CONTAINERS=1")
    .replace(/FRAME_KEEP_BACKUPS=\S+/, "FRAME_KEEP_BACKUPS=3")
    .replace(/FRAME_KEEP_RELEASE_IMAGES=\S+/, "FRAME_KEEP_RELEASE_IMAGES=2");
  assertReleaseWorkflowContract(tunedRetention);

  for (const [label, mutate] of mutations) {
    const mutated = clone();
    mutate(mutated);
    assert.throws(() => assertReleaseWorkflowContract(mutated), `负例未被拦截: ${label}`);
  }
});
