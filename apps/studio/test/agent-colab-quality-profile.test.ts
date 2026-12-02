import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "node:test";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { ColabLtxVideoPort } from "../src/server/agent/colab-ltx-video.js";
import { initializeArkVideoSettings } from "../src/server/agent/ark-video-settings.js";
import {
  insertAdditionalMediaVersion,
  readAdditionalMediaCurrent,
  resolveColabVideoBinding,
} from "../src/server/agent/additional-media-settings.js";
import {
  connectedColabVideoChoices,
  connectedMediaPool,
  initializeProviderConnections,
  readProviderConnections,
  saveProviderConnection,
} from "../src/server/agent/provider-connections.js";
import {
  colabConfigIssue,
  colabVideoBinding,
  colabVideoCatalogEntry,
  colabVideoProfile,
  type ColabVideoProfile,
} from "../src/server/agent/media-config.js";
import type { QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { initializeTextModelSettings } from "../src/server/agent/text-model-settings.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { ModelBinding, ProviderUsage } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const execFileAsync = promisify(execFile);
const MODEL_ID = "Lightricks/LTX-2.5-distilled";
const COLAB_URL = "https://colab.research.google.com";
// aa976ab 的 colabVideoBinding 对两代旧 profile（固定连接 ID）的冻结结果。
const GEN2_REVISION = "cfg-c7abeb9a2b8c5b088ac5b24d";
const GEN1_REVISION = "cfg-c4ffdbca42b57030873dffeb";

// 只记录执行器 argv 并回报「已启动」，不触达 Colab、不读取 stdin 凭据。
function writeRecordingExecutor(dir: string): { script: string; callsFile: string } {
  const script = path.join(dir, "recording-executor.py");
  const callsFile = path.join(dir, "executor-calls.jsonl");
  writeFileSync(callsFile, "");
  writeFileSync(script, `import json, sys
argv = sys.argv[1:]
with open(${JSON.stringify(callsFile)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(argv) + "\\n")
cmd = argv[0]
if cmd == "submit":
    attempt = argv[argv.index("--attempt-id") + 1]
    print(json.dumps({"state": "running", "providerTaskId": "colab:recorded:" + attempt}))
elif cmd == "query":
    # 让已提交的尝试确定性结束，后续运行才能进入提交；结束后绝不允许再创建。
    print(json.dumps({"state": "failed", "message": "recorder finished"}))
else:
    print(json.dumps({"state": "unknown", "message": "recorder"}))
`);
  chmodSync(script, 0o755);
  return { script, callsFile };
}

const argAfter = (args: string[], flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

describe("Colab 高质量 profile（H100 → A100、DiffVAE、BF16）与旧绑定兼容", () => {
  it("COLAB-Q1 新默认、显式卡与 T4 拒绝；两代旧绑定哈希不变", () => {
    const profile = colabVideoProfile(MODEL_ID, COLAB_URL, {})!;
    assert.deepEqual(profile.execution, {
      gpuCandidates: ["H100", "A100"], highMemory: true, vaeVariant: "diff", quantization: "none",
    });
    assert.equal(profile.modelRevision, "69ecadd4932572caf956135d41cbcdbd697aa442");
    assert.deepEqual(profile.video, {
      durationSecondsMin: 5, durationSecondsMax: 5, aspectRatio: "16:9", resolution: "720p", audioModes: ["none", "native"],
    });
    // 显式卡不隐含回退；显式备选按原顺序保留。
    assert.deepEqual(colabVideoProfile(MODEL_ID, COLAB_URL, { COLAB_LTX_GPU: "A100" })!.execution!.gpuCandidates, ["A100"]);
    assert.deepEqual(
      colabVideoProfile(MODEL_ID, COLAB_URL, { COLAB_LTX_GPU: "L4", COLAB_LTX_GPU_FALLBACKS: "A100" })!.execution!.gpuCandidates,
      ["L4", "A100"],
    );
    for (const env of [{ COLAB_LTX_GPU: "T4" }, { COLAB_LTX_GPU_FALLBACKS: "A100,t4" }]) {
      assert.equal(colabVideoProfile(MODEL_ID, COLAB_URL, env), null, "T4 不生成新 profile，也不偷偷换卡");
      assert.match(colabConfigIssue(env) ?? "", /T4/);
    }
    assert.equal(colabConfigIssue({}), null);

    // 两代旧绑定：仅含 gpuCandidates 的第二代与无 execution 的第一代；哈希须与 aa976ab 冻结值一致。
    const { vaeVariant: _vae, quantization: _quant, ...gen2Execution } = profile.execution!;
    const gen2: ColabVideoProfile = { ...profile, execution: { ...gen2Execution, gpuCandidates: ["A100", "L4"] } };
    const { execution: _execution, ...gen1Base } = profile;
    const gen1: ColabVideoProfile = { ...gen1Base, modelRevision: "main", mountDrive: false };
    assert.equal(colabVideoBinding(gen2, "conn-gen2").configurationRevisionId, GEN2_REVISION);
    assert.equal(colabVideoBinding(gen1, "conn-gen1").configurationRevisionId, GEN1_REVISION);
    // 质量字段进入新绑定哈希：同连接、同卡序但 conv/fp8-cast → diff/none 必须是不同身份。
    const sameGpus: ColabVideoProfile = { ...profile, execution: { ...gen2Execution, gpuCandidates: ["H100", "A100"] } };
    assert.notEqual(
      colabVideoBinding(profile, "conn-x").configurationRevisionId,
      colabVideoBinding(sameGpus, "conn-x").configurationRevisionId,
    );
  });

  it("COLAB-Q2 已启用连接启动投影升级、新旧绑定子进程参数、受理后不重复付费创建", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "vf-colab-quality-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const recorder = writeRecordingExecutor(dir);
    const db = openAgentDatabase(dir);
    t.after(() => db.close());
    let nowIso = "2026-12-03T01:00:00.000Z";
    const clock = () => nowIso;
    const hub = new EventHub();
    t.after(() => hub.close());
    const blobs = new ProductionBlobs(db, dir, clock);
    const workRoot = path.join(dir, "work");

    initializeArkVideoSettings(db, { clock });
    initializeTextModelSettings(db, clock);
    db.prepare("INSERT INTO provider_connection_settings(id,revision) VALUES(1,0)").run();
    saveProviderConnection(db, clock, "owner", {
      commandId: "cfg-colab-quality",
      expectedRevision: 0,
      connection: {
        id: "c-colab", name: "Colab", protocol: "colab", baseUrl: COLAB_URL, apiKey: "hf_quality_fixture_token",
        credentialConfigured: true, enabled: true,
        models: [{
          id: "m-ltx", kind: "video", name: "LTX-2.5", modelId: MODEL_ID, features: [],
          contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true,
        }],
      },
    });
    const savedCurrent = readAdditionalMediaCurrent(db, "colab-video")!;
    const savedProfile = JSON.parse(savedCurrent.version.profile_json) as ColabVideoProfile;
    const apiKey = savedCurrent.version.api_key!;

    // 还原 aa976ab 时期的库：只有第二代版本行且为当前；另存一条第一代已冻结版本。
    const { vaeVariant: _vae, quantization: _quant, ...gen2Execution } = savedProfile.execution!;
    const gen2Profile: ColabVideoProfile = { ...savedProfile, execution: { ...gen2Execution, gpuCandidates: ["A100", "L4"] } };
    const gen2Binding = colabVideoBinding(gen2Profile, "conn-gen2");
    const { execution: _execution, ...gen1Base } = savedProfile;
    const gen1Profile: ColabVideoProfile = { ...gen1Base, modelRevision: "main", mountDrive: false };
    const gen1Binding = colabVideoBinding(gen1Profile, "conn-gen1");
    insertAdditionalMediaVersion(db, clock(), "colab-video", gen1Binding, gen1Profile, apiKey);
    insertAdditionalMediaVersion(db, clock(), "colab-video", gen2Binding, gen2Profile, apiKey);
    db.prepare("UPDATE additional_media_settings SET current_configuration_revision_id=? WHERE channel_id='colab-video'")
      .run(gen2Binding.configurationRevisionId);
    db.prepare("DELETE FROM additional_media_versions WHERE configuration_revision_id=?").run(savedCurrent.version.configuration_revision_id);
    assert.equal(connectedColabVideoChoices(db, true).models.length, 0, "升级前新 profile 尚无版本行");

    const known: { profile: ColabVideoProfile; binding: ModelBinding }[] = [
      { profile: gen1Profile, binding: gen1Binding },
      { profile: gen2Profile, binding: gen2Binding },
    ];
    const catalog = (): QuoteCatalog => Object.fromEntries(known.map(item =>
      [`video:${item.binding.configurationRevisionId}`, colabVideoCatalogEntry(item.profile, item.binding)]));

    const colabPort = new ColabLtxVideoPort(db, blobs, clock, {
      resolve: b => resolveColabVideoBinding(db, b),
      workRoot,
      executorScriptPath: recorder.script,
      stateDir: path.join(dir, "state"),
    });
    const gateway = new RealMediaGateway(new LocalRenderPort(db, blobs, clock, { workRoot }), {
      resolveProviderPort: b => (resolveColabVideoBinding(db, b) ? colabPort : null),
      clock,
      closeables: [colabPort],
    });
    const service = new ProductionService(db, clock, hub, catalog, blobs);
    const worker = new ProductionWorker(db, clock, hub, blobs, gateway, { leaseMs: 1000 });
    t.after(async () => {
      await worker.close();
      await gateway.close();
    });

    db.prepare("INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES('conv','owner','质量档',1,'pi',?,?)")
      .run(clock(), clock());
    const firstFrame = path.join(dir, "frame.png");
    await execFileAsync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=navy:s=1280x720:d=1", "-frames:v", "1", firstFrame]);
    const frameBlob = await blobs.persistFromFileAsync("owner", "conv", firstFrame, "image/png", null);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-frame','conv','owner','首帧','image','rev-frame',1,1,?,?)")
      .run(clock(), clock());
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,content_json,origin_kind,created_at) VALUES('rev-frame','art-frame',1,?,?,'user_upload',?)")
      .run(frameBlob.digest, JSON.stringify({ format: "media", blobId: frameBlob.id, mimeType: "image/png", durationMs: null }), clock());
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-frame',?)").run(frameBlob.id);
    const { applyPrepareProposal, rowToProposal } = await import("../src/server/agent/artifact-store.js");
    const { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } = await import("../src/server/agent/conversation-store.js");
    // 每次受理用独立作品：同一作品同时只允许一个进行中的运行。
    const acceptWith = (cmdId: string, selected: ModelBinding): string => {
      const work = seedConfirmedWork(db, clock(), { ownerId: "owner", conversationId: "conv" }, cmdId);
      const reqId = `req-${cmdId}`;
      const msgId = `msg-${cmdId}`;
      insertMessage(db, clock(), {
        id: msgId, conversationId: "conv", ownerId: "owner", requestId: reqId, role: "system_notice", kind: "notice",
        state: "completed", text: cmdId, target: null, createdSeq: nextSeq(db, "messages", "conv"), references: emptyReferences(),
      });
      insertQueuedRequest(db, clock(), {
        id: reqId, conversationId: "conv", ownerId: "owner", commandId: reqId, text: "", target: null, skillId: null,
        modelId: null, queueSeq: nextQueueSeq(db, "conv"), messageId: msgId,
      });
      db.prepare("UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(reqId);
      const prepared = applyPrepareProposal(db, clock(), { ownerId: "owner", conversationId: "conv" }, {
        workId: work.workId, title: cmdId, inputSources: [], reviewInputs: [work.reviewInput], purpose: "production", scope: cmdId,
        operations: [{
          operationId: `shot-${cmdId}`, outputSlot: "video", kind: "video", model: selected,
          inputs: [{ kind: "blob", blobId: frameBlob.id, digest: frameBlob.digest }, { kind: "text", text: "Camera pans right." }],
          maxCreateAttempts: 1,
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native", firstFrameSlot: 0 },
        }],
        finalOutput: { operationId: `shot-${cmdId}`, outputSlot: "video" },
        outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 0 },
      }, catalog(), { requestId: reqId, messageId: msgId });
      const proposal = rowToProposal(prepared.proposal, db);
      return service.accept("owner", proposal.id, { commandId: `acc-${cmdId}`, proposalDigest: proposal.digest }).run.id;
    };

    // 升级前已受理的两代旧任务。
    const runGen1 = acceptWith("gen1", gen1Binding);
    const runGen2 = acceptWith("gen2", gen2Binding);

    // 代码升级后重启：已启用连接幂等补建新 profile 版本行并更新当前行，旧版本保留可解析。
    initializeProviderConnections(db, [], clock);
    initializeProviderConnections(db, [], clock);
    const upgraded = readAdditionalMediaCurrent(db, "colab-video")!;
    const upgradedProfile = JSON.parse(upgraded.version.profile_json) as ColabVideoProfile;
    const upgradedBinding = JSON.parse(upgraded.version.binding_json) as ModelBinding;
    assert.deepEqual(upgradedProfile.execution, {
      gpuCandidates: ["H100", "A100"], highMemory: true, vaeVariant: "diff", quantization: "none",
    });
    assert.notEqual(upgradedBinding.configurationRevisionId, gen2Binding.configurationRevisionId);
    assert.equal(
      (db.prepare("SELECT COUNT(*) FROM additional_media_versions WHERE channel_id='colab-video' AND profile_json=?").pluck()
        .get(upgraded.version.profile_json)) as number,
      1,
      "重复启动不重复补建版本行",
    );
    assert.deepEqual(connectedColabVideoChoices(db, true).models.map(model => model.binding), [upgradedBinding]);
    assert.deepEqual(resolveColabVideoBinding(db, gen2Binding)?.profile, gen2Profile, "第二代冻结版本原样可解析");
    assert.deepEqual(resolveColabVideoBinding(db, gen1Binding)?.profile, gen1Profile, "第一代冻结版本原样可解析");
    assert.equal((db.prepare("SELECT COUNT(*) FROM production_runs").pluck().get()) as number, 2, "启动投影不产生额外受理");

    known.push({ profile: upgradedProfile, binding: upgradedBinding });
    const runNew = acceptWith("new", upgradedBinding);

    const submitCalls = () => readFileSync(recorder.callsFile, "utf8").split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as string[]).filter(argv => argv[0] === "submit");
    for (let step = 0; step < 20 && submitCalls().length < 3; step++) {
      nowIso = new Date(Date.parse(nowIso) + 2_000).toISOString();
      await worker.pollOnce();
    }
    const submitFor = (runId: string) => {
      const matches = submitCalls().filter(argv => argAfter(argv, "--run-id") === runId);
      assert.equal(matches.length, 1, `运行 ${runId} 恰好一次付费创建`);
      return matches[0]!;
    };

    const newArgs = submitFor(runNew);
    assert.equal(argAfter(newArgs, "--gpu"), "H100");
    assert.equal(argAfter(newArgs, "--gpu-fallbacks"), "A100");
    assert.ok(newArgs.includes("--high-mem"));
    assert.equal(argAfter(newArgs, "--vae-variant"), "diff");
    assert.equal(argAfter(newArgs, "--quantization"), "none");
    assert.equal(argAfter(newArgs, "--model-revision"), "69ecadd4932572caf956135d41cbcdbd697aa442");
    assert.equal(argAfter(newArgs, "--preset"), "720p");
    assert.equal(argAfter(newArgs, "--duration-sec"), "5");

    const gen2Args = submitFor(runGen2);
    assert.equal(argAfter(gen2Args, "--gpu"), "A100");
    assert.equal(argAfter(gen2Args, "--gpu-fallbacks"), "L4");
    assert.ok(gen2Args.includes("--high-mem"));
    assert.equal(argAfter(gen2Args, "--vae-variant"), "conv");
    assert.equal(argAfter(gen2Args, "--quantization"), "fp8-cast");
    assert.equal(argAfter(gen2Args, "--model-revision"), "69ecadd4932572caf956135d41cbcdbd697aa442");

    const gen1Args = submitFor(runGen1);
    assert.equal(argAfter(gen1Args, "--gpu"), "T4");
    assert.equal(argAfter(gen1Args, "--gpu-fallbacks"), "L4,T4,A100");
    assert.ok(gen1Args.includes("--no-high-mem"));
    assert.ok(gen1Args.includes("--legacy-drive-cache-path"));
    assert.equal(argAfter(gen1Args, "--vae-variant"), "conv");
    assert.equal(argAfter(gen1Args, "--quantization"), "fp8-cast");
    assert.equal(argAfter(gen1Args, "--model-revision"), "main");
    assert.ok(submitCalls().every(argv => !argv.some(arg => arg.includes("hf_quality_fixture_token"))), "凭据不进 argv");

    // 再次重启投影并继续轮询：只查询，不再创建。
    initializeProviderConnections(db, [], clock);
    for (let step = 0; step < 3; step++) {
      nowIso = new Date(Date.parse(nowIso) + 2_000).toISOString();
      await worker.pollOnce();
    }
    assert.equal(submitCalls().length, 3, "受理后绝不重复付费创建");
    assert.equal((db.prepare("SELECT COUNT(*) FROM production_runs").pluck().get()) as number, 3);

    // 可选实测证据经 Run 投影原样公开，并满足合同。
    const evidence: ProviderUsage = {
      externalUnit: "colab_cu",
      accelerator: "NVIDIA A100-SXM4-40GB",
      colab: {
        requestedGpu: "H100", assignedGpu: "A100", measurementSource: "remote_worker",
        vaeVariant: "diff", quantization: "none", vramGiB: 39.5, hostRamTotalGiB: 83.5,
      },
    };
    db.prepare("UPDATE production_attempts SET usage_json=? WHERE run_id=?").run(JSON.stringify(evidence), runNew);
    const projected = service.get("owner", runNew);
    assert.deepEqual(projected.operations[0]?.usage, evidence);
    const runCheck = validatorFor("Run")(projected);
    assert.ok(runCheck.ok, runCheck.ok ? "" : runCheck.message);
  });

  it("COLAB-Q3 ColabExecutionEvidence 新旧合同：可选字段缺省合法，未知值与非正数拒绝", () => {
    const validate = validatorFor("ProviderUsage");
    const legacy: ProviderUsage = { externalUnit: "colab_cu", accelerator: "Tesla T4", colab: { assignedGpu: "T4", warmReuse: false } };
    assert.deepEqual(validate(legacy), { ok: true });
    const observed: ProviderUsage = {
      externalUnit: "colab_cu",
      colab: { vaeVariant: "conv", quantization: "fp8-scaled-mm", vramGiB: 79.2, hostRamTotalGiB: 167.0 },
    };
    assert.deepEqual(validate(observed), { ok: true });
    for (const colab of [
      { vaeVariant: "bf16" },
      { quantization: "bf16" },
      { vramGiB: 0 },
      { hostRamTotalGiB: -1 },
      { hostRamTotalGiB: "83.5" },
      { vramGb: 40 },
    ]) {
      assert.equal(validate({ externalUnit: "colab_cu", colab }).ok, false, JSON.stringify(colab));
    }
  });

  it("COLAB-Q4 旧 T4 环境不阻断启动：仅新 Colab 配置不可用，其他通道与冻结版本照常，改回合法配置保存即恢复", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "vf-colab-t4-boot-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = openAgentDatabase(dir);
    t.after(() => db.close());
    const clock = () => "2026-12-03T02:00:00.000Z";
    initializeArkVideoSettings(db, { clock });
    initializeTextModelSettings(db, clock);
    db.prepare("INSERT INTO provider_connection_settings(id,revision) VALUES(1,0)").run();
    const videoModel = (id: string, name: string, modelId: string, isDefault: boolean) => ({
      id, kind: "video" as const, name, modelId, features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault,
    });
    saveProviderConnection(db, clock, "owner", {
      commandId: "save-minimax", expectedRevision: readProviderConnections(db).revision,
      connection: {
        id: "conn-minimax", name: "MiniMax", protocol: "minimax", baseUrl: "https://api.minimax.cn", apiKey: "mm-key-t4",
        credentialConfigured: true, enabled: true, models: [videoModel("m-mm", "MiniMax H3", "MiniMax-H3", false)],
      },
    });
    const colabConnection = (isDefault: boolean, apiKey: string | null) => ({
      id: "conn-colab", name: "Colab", protocol: "colab" as const, baseUrl: COLAB_URL, apiKey,
      credentialConfigured: true, enabled: true, models: [videoModel("m-ltx", "LTX-2.5", MODEL_ID, isDefault)],
    });
    saveProviderConnection(db, clock, "owner", {
      commandId: "save-colab", expectedRevision: readProviderConnections(db).revision, connection: colabConnection(true, "hf_t4_boot_token"),
    });
    const frozen = JSON.parse(readAdditionalMediaCurrent(db, "colab-video")!.version.binding_json) as ModelBinding;

    const previousGpu = process.env.COLAB_LTX_GPU;
    t.after(() => {
      if (previousGpu === undefined) delete process.env.COLAB_LTX_GPU;
      else process.env.COLAB_LTX_GPU = previousGpu;
    });
    process.env.COLAB_LTX_GPU = "T4";
    assert.doesNotThrow(() => initializeProviderConnections(db, [], clock), "T4 环境下 Frame 仍可启动");
    const status = readProviderConnections(db).modelStatuses.find(item => item.modelEntryId === "m-ltx");
    assert.match(status?.unavailableReason ?? "", /不支持 T4/);
    assert.equal(readAdditionalMediaCurrent(db, "colab-video"), null, "无效配置不保留可受理的新入口");
    assert.deepEqual(connectedColabVideoChoices(db, true).models, []);
    const pool = connectedMediaPool(db, { available: true, aacAvailable: true, probeAvailable: true, reason: "" });
    assert.deepEqual(pool.models.filter(model => model.kind === "video").map(model => model.binding.providerId), ["minimax"]);
    assert.equal(resolveColabVideoBinding(db, frozen)?.profile.execution?.vaeVariant, "diff", "已冻结版本仍可解析");
    assert.throws(() => saveProviderConnection(db, clock, "owner", {
      commandId: "save-colab-t4", expectedRevision: readProviderConnections(db).revision, connection: colabConnection(true, null),
    }), /默认型号/);

    delete process.env.COLAB_LTX_GPU;
    saveProviderConnection(db, clock, "owner", {
      commandId: "save-colab-fixed", expectedRevision: readProviderConnections(db).revision, connection: colabConnection(true, null),
    });
    assert.deepEqual(JSON.parse(readAdditionalMediaCurrent(db, "colab-video")!.version.binding_json), frozen, "合法配置复用原版本恢复");
    assert.equal(readProviderConnections(db).modelStatuses.find(item => item.modelEntryId === "m-ltx")?.unavailableReason, null);
  });
});
