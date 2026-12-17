import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { exportTimeline } from "../src/server/agent/edit-timeline.js";
import { AgentError } from "../src/server/agent/errors.js";
import { archiveBlob, frozenArchive } from "../src/server/agent/export-bundle.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { frozenEdit, readTimeline, resolveVerifiedMediaBlob } from "../src/server/agent/remix.js";
import { patchEdit, recutEdit, videoSource } from "../src/server/agent/source-edit.js";
import type { CreativeProjectContent, MediaContent, RevisionRef, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

async function makeVideo(file: string, color: string, durationSec: number, freqHz: number) {
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=f=${freqHz}:r=48000:d=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    file,
  ]);
}

async function setupEnv(t: test.TestContext, prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-main";
  const now = "2026-12-17T04:30:00.000Z";

  const convA = service.createConversation(ownerId, { commandId: `conv-a-${prefix}`, title: "昨日历史会话" }).conversation.id;
  const convB = service.createConversation(ownerId, { commandId: `conv-b-${prefix}`, title: "今日续改会话" }).conversation.id;
  const scopeB = { ownerId, conversationId: convB };
  const { workId: workB } = seedConfirmedWork(db, now, scopeB);
  const workOther = createWork(db, now, scopeB, "同会话其它作品").id;
  const reqB = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(convB) as { requestId: string; messageId: string };

  const seedMedia = async (
    targetOwner: string,
    conversationId: string,
    id: string,
    file: string,
    durationMs: number,
    workId: string | null = null,
    origin: "user_upload" | "delivered" | "production_output" | "library_import" = "user_upload",
  ): Promise<RevisionRef & { blobId: string; digest: string; filePath: string }> => {
    const blob = await production.blobs.persistFromFileAsync(targetOwner, conversationId, file, "video/mp4", durationMs);
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, targetOwner, id, "video", workId, nextSeq(db, "artifacts", conversationId), now, now);
    const content: MediaContent = { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs };
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, targetOwner, id)!,
      null,
      { title: id, kind: "video", content },
      null,
      origin,
    );
    return {
      artifactId: id,
      revisionId: row.id,
      blobId: blob.id,
      digest: row.digest,
      filePath: production.blobs.filePath(blob.digest),
    };
  };

  /** 模拟 library-reuse.ts:799 / agent-service.ts:1101 的跨会话物化导入（共享原 blob，自动写 revision_blob_links）。 */
  const materializeImport = (
    targetOwner: string,
    conversationId: string,
    id: string,
    sharedBlobId: string,
    durationMs: number,
    workId: string | null,
    origin: "library_import" | "user_upload" | "delivered" | "production_output" = "library_import",
  ): RevisionRef & { digest: string } => {
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, targetOwner, id, "video", workId, nextSeq(db, "artifacts", conversationId), now, now);
    const content: MediaContent = { format: "media", mimeType: "video/mp4", blobId: sharedBlobId, durationMs };
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, targetOwner, id)!,
      null,
      { title: id, kind: "video", content },
      null,
      origin,
    );
    return { artifactId: id, revisionId: row.id, digest: row.digest };
  };

  const executeRender = async (intent: ToolRenderProject) => {
    const probes = await probeRenderInputs(db, production.blobs, scopeB, intent);
    const receipt = production.admitLocalRender(ownerId, convB, reqB, intent, probes);
    for (let i = 0; i < 20; i++) {
      const latest = service.getRun(ownerId, receipt.run.id);
      if (latest.state === "succeeded" || latest.state === "failed" || latest.state === "cancelled") {
        const opRow = db.prepare(
          "SELECT id, output_revision_id, output_blob_id FROM production_operations WHERE run_id = ? LIMIT 1",
        ).get(receipt.run.id) as { id: string; output_revision_id: string | null; output_blob_id: string | null };
        return { run: latest, revisionId: opRow.output_revision_id, blobId: opRow.output_blob_id };
      }
      await runtime.worker!.pollOnce();
    }
    throw new Error("本地渲染未在轮询上限内结束");
  };

  return {
    dir,
    runtime,
    service,
    db,
    production,
    ownerId,
    now,
    convA,
    convB,
    scopeB,
    workB,
    workOther,
    seedMedia,
    materializeImport,
    executeRender,
  };
}

test("跨会话 library_import 合法复用闭环：2 镜 mixed_concat -> readTimeline 回读 2 镜 -> patchEdit / recutEdit / standalonePatchEdit 续改全通", async (t) => {
  const h = await setupEnv(t, "reuse-ok-");
  const histFileA = path.join(h.dir, "hist-a.mp4");
  const histFileB = path.join(h.dir, "hist-b.mp4");
  const localFile = path.join(h.dir, "local.mp4");
  await makeVideo(histFileA, "#2b8a3e", 2, 440);
  await makeVideo(histFileB, "#d9480f", 2, 660);
  await makeVideo(localFile, "#1c7ed6", 2, 520);

  // 会话 A 历史原片（blob.conversation_id = convA）
  const histA = await h.seedMedia(h.ownerId, h.convA, "hist-a", histFileA, 2000);
  const histB = await h.seedMedia(h.ownerId, h.convA, "hist-b", histFileB, 2000);

  // 会话 B：1 个本会话视频 + 1 个绑到 workB 的 library_import + 1 个会话级（work_id=null）library_import
  const local = await h.seedMedia(h.ownerId, h.convB, "local-v", localFile, 2000, h.workB);
  const importedForWork = h.materializeImport(h.ownerId, h.convB, "imp-work", histA.blobId, 2000, h.workB, "library_import");
  const importedConvWide = h.materializeImport(h.ownerId, h.convB, "imp-conv", histB.blobId, 2000, null, "library_import");

  // 1) 2 镜 mixed_concat（本地镜 + 跨会话导入镜）
  const inputs = [
    { kind: "artifact_revision" as const, artifactId: local.artifactId, revisionId: local.revisionId, digest: local.digest },
    { kind: "artifact_revision" as const, artifactId: importedForWork.artifactId, revisionId: importedForWork.revisionId, digest: importedForWork.digest },
  ];
  const baseIntent: ToolRenderProject = {
    workId: h.workB,
    title: "库复用二镜初剪",
    scope: "跨会话库复用二镜混剪",
    purpose: "draft",
    inputSources: inputs,
    reviewInputs: [],
    operations: [{
      operationId: "mixed-base",
      outputSlot: "video",
      inputs,
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 1 },
        ],
        segmentIds: ["seg-local", "seg-imported"],
      },
      target: {
        group: { mode: "create", key: "cut", title: "成片", nextIntent: null },
        item: { mode: "create", key: "video", label: "二镜成片", role: "video", required: false },
      },
    }],
  };
  const v1 = await h.executeRender(baseIntent);
  assert.equal(v1.run.state, "succeeded", v1.run.issue?.message);
  assert.ok(v1.revisionId);

  // 2) readTimeline 与 frozenEdit 必须准确回读 2 镜（不再因跨会话 blob 误抛 NOT_FOUND）
  const timeline = readTimeline(h.db, h.production.blobs, h.ownerId, v1.run.id, v1.revisionId);
  assert.equal(timeline.available, true);
  assert.equal(timeline.segments.length, 2);
  assert.deepEqual(timeline.segments.map(seg => seg.id), ["seg-local", "seg-imported"]);
  assert.ok(frozenEdit(h.db, h.production.blobs, h.ownerId, v1.run.id, v1.revisionId));

  // 3) 基于含跨会话导入镜的成片执行 patchEdit（保留第 2 镜并把第 1 镜换画为另一条跨会话 library_import）
  const patchedIntent = patchEdit(h.db, h.production.blobs, h.scopeB, {
    action: "patch",
    runId: v1.run.id,
    baseRevisionId: v1.revisionId,
    pictureReplacements: [{
      shotIndex: 1,
      source: { artifactId: importedConvWide.artifactId, revisionId: importedConvWide.revisionId },
    }],
  });
  const v2 = await h.executeRender(patchedIntent);
  assert.equal(v2.run.state, "succeeded", v2.run.issue?.message);
  assert.ok(v2.revisionId);
  const timeline2 = readTimeline(h.db, h.production.blobs, h.ownerId, v2.run.id, v2.revisionId);
  assert.equal(timeline2.available, true);
  assert.equal(timeline2.segments.length, 2);

  // 4) 基于 v2（双跨会话导入镜）连续执行 recutEdit（跨两镜保留区间）
  const recutIntent = recutEdit(h.db, h.production.blobs, h.scopeB, {
    action: "recut",
    runId: v2.run.id,
    baseRevisionId: v2.revisionId,
    keep: [{ startMs: 500, endMs: 3500 }],
  });
  const v3 = await h.executeRender(recutIntent);
  assert.equal(v3.run.state, "succeeded", v3.run.issue?.message);

  // 5) 对合法导入的独立视频执行 standalonePatchEdit（源视频与替换视频均为合法 library_import）
  const standaloneIntent = patchEdit(h.db, h.production.blobs, h.scopeB, {
    action: "patch",
    workId: h.workB,
    sourceVideo: { artifactId: importedForWork.artifactId, revisionId: importedForWork.revisionId },
    pictureReplacements: [{
      startMs: 500,
      endMs: 1500,
      source: { artifactId: importedConvWide.artifactId, revisionId: importedConvWide.revisionId },
    }],
  });
  const v4 = await h.executeRender(standaloneIntent);
  assert.equal(v4.run.state, "succeeded", v4.run.issue?.message);

  // 6) videoSource 同样放行合法 library_import
  const srcInfo = videoSource(h.db, h.production.blobs, h.scopeB, {
    artifactId: importedForWork.artifactId,
    revisionId: importedForWork.revisionId,
  });
  assert.equal(srcInfo.blobId, histA.blobId);
});

test("跨会话复用拒绝边界矩阵：严拒裸 blob、非导入伪造、无链接、其它作品、跨账号、摘要篡改与损坏/缺件/已归档", async (t) => {
  const h = await setupEnv(t, "reuse-deny-");
  const histFile = path.join(h.dir, "hist.mp4");
  const localFile = path.join(h.dir, "local.mp4");
  const otherOwnerFile = path.join(h.dir, "other-owner.mp4");
  await makeVideo(histFile, "#2b8a3e", 2, 440);
  await makeVideo(localFile, "#1c7ed6", 2, 520);
  await makeVideo(otherOwnerFile, "#e03131", 2, 700);

  const hist = await h.seedMedia(h.ownerId, h.convA, "hist-raw", histFile, 2000);
  const local = await h.seedMedia(h.ownerId, h.convB, "local-v", localFile, 2000, h.workB);

  // 另一账号的会话与素材
  const otherOwner = "owner-evil";
  const convEvil = h.service.createConversation(otherOwner, { commandId: "conv-evil", title: "他账号会话" }).conversation.id;
  const evilMedia = await h.seedMedia(otherOwner, convEvil, "evil-v", otherOwnerFile, 2000);

  // 合法导入到 workB 的修订（用于先建合法基准 run，并在后续测试篡改/损坏）
  const legalImport = h.materializeImport(h.ownerId, h.convB, "imp-legal", hist.blobId, 2000, h.workB, "library_import");

  // 各类非法导入夹具：
  // B) 非导入伪造（origin_kind='user_upload' / 'delivered'，即便 revision_blob_links 里有记录）
  const forgedUpload = h.materializeImport(h.ownerId, h.convB, "forged-upload", hist.blobId, 2000, h.workB, "user_upload");
  const forgedDelivered = h.materializeImport(h.ownerId, h.convB, "forged-delivered", hist.blobId, 2000, h.workB, "delivered");

  // C) 无 revision_blob_links 链接（即使 origin_kind='library_import' 且 content_json 指向 hist.blobId）
  const unlinkedImport = h.materializeImport(h.ownerId, h.convB, "imp-unlinked", hist.blobId, 2000, h.workB, "library_import");
  h.db.prepare("DELETE FROM revision_blob_links WHERE revision_id = ?").run(unlinkedImport.revisionId);

  // D) 仅导入到同会话其它作品 workOther 的合法 library_import
  const otherWorkImport = h.materializeImport(h.ownerId, h.convB, "imp-other-work", hist.blobId, 2000, h.workOther, "library_import");

  // E) 伪造指向他账号 blob 的修订
  const crossOwnerForged = h.materializeImport(h.ownerId, h.convB, "forged-cross-owner", evilMedia.blobId, 2000, h.workB, "library_import");

  // 先产出一个合法 2 镜基准 run（供后续验证 patchEdit、frozenEdit 快照篡改与损坏边界）
  const baseInputs = [
    { kind: "artifact_revision" as const, artifactId: local.artifactId, revisionId: local.revisionId, digest: local.digest },
    { kind: "artifact_revision" as const, artifactId: legalImport.artifactId, revisionId: legalImport.revisionId, digest: legalImport.digest },
  ];
  const baseRes = await h.executeRender({
    workId: h.workB,
    title: "安全边界基准",
    scope: "安全边界基准混剪",
    purpose: "draft",
    inputSources: baseInputs,
    reviewInputs: [],
    operations: [{
      operationId: "mixed-sec",
      outputSlot: "video",
      inputs: baseInputs,
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 1 },
        ],
        segmentIds: ["seg-1", "seg-2"],
      },
      target: {
        group: { mode: "create", key: "cut", title: "成片", nextIntent: null },
        item: { mode: "create", key: "video", label: "边界成片", role: "video", required: false },
      },
    }],
  });
  assert.equal(baseRes.run.state, "succeeded", baseRes.run.issue?.message);
  assert.ok(baseRes.revisionId);

  // —— 1. 裸跨会话 blob：即使同账号且同会话存在合法 library_import 链接到该 blob，也不允许裸 blob 引用通过 ——
  assert.throws(
    () => resolveVerifiedMediaBlob(h.db, h.production.blobs, { ownerId: h.ownerId, conversationId: h.convB, workId: h.workB }, hist.blobId),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
    "裸跨会话 blob 必须被拒绝",
  );

  // 将该 run 的快照克隆改写为裸 blob 输入进行 frozenEdit 验证（先临时关闭不可变触发器不改生产代码，改为新建隔离 run+snapshot 验证）
  const snapshotRow = h.db.prepare("SELECT s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id WHERE r.id = ?")
    .get(baseRes.run.id) as { spec_json: string };
  let nextMutRunSeq = 100;
  const cloneRunWithMutatedInput = (suffix: string, mutatedInput: unknown): { runId: string; revId: string } => {
    const spec = JSON.parse(snapshotRow.spec_json) as { operations: Array<{ operationId: string; inputs: unknown[] }> };
    spec.operations[0]!.inputs[1] = mutatedInput;
    const snapId = `snap-mut-${suffix}`;
    const runId = `run-mut-${suffix}`;
    const revId = baseRes.revisionId!;
    h.db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, JSON.stringify(spec), `sha256:mut-${suffix}`, h.now);
    const origRun: Record<string, unknown> = {
      ...(h.db.prepare("SELECT * FROM production_runs WHERE id = ?").get(baseRes.run.id) as Record<string, unknown>),
      id: runId,
      snapshot_id: snapId,
      created_seq: ++nextMutRunSeq,
    };
    if ("command_id" in origRun && origRun.command_id !== null) origRun.command_id = `cmd-mut-${suffix}`;
    const runCols = Object.keys(origRun);
    h.db.prepare(`INSERT INTO production_runs(${runCols.join(",")}) VALUES(${runCols.map(() => "?").join(",")})`)
      .run(...runCols.map(col => origRun[col]));
    const origOp: Record<string, unknown> = {
      ...(h.db.prepare("SELECT * FROM production_operations WHERE run_id = ? LIMIT 1").get(baseRes.run.id) as Record<string, unknown>),
      run_id: runId,
    };
    const opCols = Object.keys(origOp);
    h.db.prepare(`INSERT INTO production_operations(${opCols.join(",")}) VALUES(${opCols.map(() => "?").join(",")})`)
      .run(...opCols.map(col => origOp[col]));
    return { runId, revId };
  };

  // 反例 A：frozenEdit 拒绝裸跨会话 blob
  const bareBlobRun = cloneRunWithMutatedInput("bare-blob", { kind: "blob", blobId: hist.blobId, digest: "sha256:fake" });
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, h.ownerId, bareBlobRun.runId, bareBlobRun.revId),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );

  // 反例 B：非导入伪造（user_upload / delivered）在 frozenEdit、patchEdit、standalonePatchEdit、videoSource 全部拒绝
  for (const [tag, forged] of [["upload", forgedUpload], ["delivered", forgedDelivered]] as const) {
    const forgedRun = cloneRunWithMutatedInput(`forged-${tag}`, {
      kind: "artifact_revision",
      artifactId: forged.artifactId,
      revisionId: forged.revisionId,
      digest: forged.digest,
    });
    assert.throws(
      () => frozenEdit(h.db, h.production.blobs, h.ownerId, forgedRun.runId, forgedRun.revId),
      (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
      `frozenEdit 必须拒绝非导入伪造（${tag}）`,
    );
    assert.throws(
      () => patchEdit(h.db, h.production.blobs, h.scopeB, {
        action: "patch",
        runId: baseRes.run.id,
        baseRevisionId: baseRes.revisionId!,
        pictureReplacements: [{ shotIndex: 1, source: { artifactId: forged.artifactId, revisionId: forged.revisionId } }],
      }),
      (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
      `patchEdit 必须拒绝非导入伪造替换素材（${tag}）`,
    );
    assert.throws(
      () => patchEdit(h.db, h.production.blobs, h.scopeB, {
        action: "patch",
        workId: h.workB,
        sourceVideo: { artifactId: forged.artifactId, revisionId: forged.revisionId },
        pictureReplacements: [{ startMs: 0, endMs: 1000, source: { artifactId: local.artifactId, revisionId: local.revisionId } }],
      }),
      (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
      `standalonePatchEdit 必须拒绝非导入伪造源视频（${tag}）`,
    );
    assert.throws(
      () => videoSource(h.db, h.production.blobs, h.scopeB, { artifactId: forged.artifactId, revisionId: forged.revisionId }),
      (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
      `videoSource 必须拒绝非导入伪造（${tag}）`,
    );
  }

  // 反例 C：无 revision_blob_links 链接全部拒绝
  const unlinkedRun = cloneRunWithMutatedInput("unlinked", {
    kind: "artifact_revision",
    artifactId: unlinkedImport.artifactId,
    revisionId: unlinkedImport.revisionId,
    digest: unlinkedImport.digest,
  });
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, h.ownerId, unlinkedRun.runId, unlinkedRun.revId),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );
  assert.throws(
    () => patchEdit(h.db, h.production.blobs, h.scopeB, {
      action: "patch",
      runId: baseRes.run.id,
      baseRevisionId: baseRes.revisionId!,
      pictureReplacements: [{ shotIndex: 1, source: { artifactId: unlinkedImport.artifactId, revisionId: unlinkedImport.revisionId } }],
    }),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );
  assert.throws(
    () => patchEdit(h.db, h.production.blobs, h.scopeB, {
      action: "patch",
      workId: h.workB,
      sourceVideo: { artifactId: unlinkedImport.artifactId, revisionId: unlinkedImport.revisionId },
      pictureReplacements: [{ startMs: 0, endMs: 1000, source: { artifactId: local.artifactId, revisionId: local.revisionId } }],
    }),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );

  // 反例 D：同会话其它作品（workOther）的导入修订不得混入 workB
  const otherWorkRun = cloneRunWithMutatedInput("other-work", {
    kind: "artifact_revision",
    artifactId: otherWorkImport.artifactId,
    revisionId: otherWorkImport.revisionId,
    digest: otherWorkImport.digest,
  });
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, h.ownerId, otherWorkRun.runId, otherWorkRun.revId),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );
  assert.throws(
    () => patchEdit(h.db, h.production.blobs, h.scopeB, {
      action: "patch",
      runId: baseRes.run.id,
      baseRevisionId: baseRes.revisionId!,
      pictureReplacements: [{ shotIndex: 1, source: { artifactId: otherWorkImport.artifactId, revisionId: otherWorkImport.revisionId } }],
    }),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );
  assert.throws(
    () => patchEdit(h.db, h.production.blobs, h.scopeB, {
      action: "patch",
      workId: h.workB,
      sourceVideo: { artifactId: otherWorkImport.artifactId, revisionId: otherWorkImport.revisionId },
      pictureReplacements: [{ startMs: 0, endMs: 1000, source: { artifactId: local.artifactId, revisionId: local.revisionId } }],
    }),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );

  // 反例 E：跨账号拒绝（他账号读取 run、或本账号伪造链接他账号 blob）
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, otherOwner, baseRes.run.id, baseRes.revisionId!),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );
  assert.throws(
    () => patchEdit(h.db, h.production.blobs, h.scopeB, {
      action: "patch",
      runId: baseRes.run.id,
      baseRevisionId: baseRes.revisionId!,
      pictureReplacements: [{ shotIndex: 1, source: { artifactId: crossOwnerForged.artifactId, revisionId: crossOwnerForged.revisionId } }],
    }),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );

  // 反例 F：快照内修订摘要不匹配（digest 篡改）必须拒绝
  const badDigestRun = cloneRunWithMutatedInput("bad-digest", {
    kind: "artifact_revision",
    artifactId: legalImport.artifactId,
    revisionId: legalImport.revisionId,
    digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  });
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, h.ownerId, badDigestRun.runId, badDigestRun.revId),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );

  // 反例 G：物理文件损坏、缺失、已清理归档均必须拒绝续改，readTimeline 优雅返回 available: false
  const backupFile = path.join(h.dir, "hist-backup.mp4");
  await copyFile(hist.filePath, backupFile);
  // G1) 磁盘文件损坏（SHA-256 不匹配）
  await writeFile(hist.filePath, Buffer.from("corrupted-bytes"));
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, h.ownerId, baseRes.run.id, baseRes.revisionId!),
    (err: unknown) => err instanceof AgentError && (err.code === "CAPABILITY_UNAVAILABLE" || err.code === "MEDIA_ARCHIVED"),
  );
  assert.deepEqual(readTimeline(h.db, h.production.blobs, h.ownerId, baseRes.run.id, baseRes.revisionId!), { available: false });
  assert.throws(
    () => patchEdit(h.db, h.production.blobs, h.scopeB, {
      action: "patch",
      workId: h.workB,
      sourceVideo: { artifactId: legalImport.artifactId, revisionId: legalImport.revisionId },
      pictureReplacements: [{ startMs: 0, endMs: 1000, source: { artifactId: local.artifactId, revisionId: local.revisionId } }],
    }),
    (err: unknown) => err instanceof AgentError && (err.code === "CAPABILITY_UNAVAILABLE" || err.code === "MEDIA_ARCHIVED"),
  );

  // G2) 物理文件缺失
  await unlink(hist.filePath);
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, h.ownerId, baseRes.run.id, baseRes.revisionId!),
    (err: unknown) => err instanceof AgentError && (err.code === "CAPABILITY_UNAVAILABLE" || err.code === "MEDIA_ARCHIVED"),
  );
  assert.deepEqual(readTimeline(h.db, h.production.blobs, h.ownerId, baseRes.run.id, baseRes.revisionId!), { available: false });

  // 恢复磁盘文件并测试 G3) 已清理归档（purged_at IS NOT NULL）
  await copyFile(backupFile, hist.filePath);
  h.db.prepare("UPDATE production_blobs SET purged_at = ? WHERE id = ?").run(h.now, hist.blobId);
  assert.throws(
    () => frozenEdit(h.db, h.production.blobs, h.ownerId, baseRes.run.id, baseRes.revisionId!),
    (err: unknown) => err instanceof AgentError && err.code === "MEDIA_ARCHIVED",
  );
  assert.deepEqual(readTimeline(h.db, h.production.blobs, h.ownerId, baseRes.run.id, baseRes.revisionId!), { available: false });
});

async function listZipEntries(zipPath: string): Promise<string[]> {
  const { stdout } = await run("unzip", ["-Z1", zipPath]);
  return stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

async function readZipText(zipPath: string, entry: string): Promise<string> {
  const { stdout } = await run("unzip", ["-p", zipPath, entry]);
  return stdout;
}

async function readZipBytes(zipPath: string, entry: string): Promise<Buffer> {
  const { stdout } = await run("unzip", ["-p", zipPath, entry], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

test("跨会话导入后导出正反边界：普通无变换时间线与 frozenArchive 放行合法导入，严拒工程普通文件越权、裸 blob、非导入与无链接", async (t) => {
  const h = await setupEnv(t, "reuse-export-");
  const histFile = path.join(h.dir, "hist-export.mp4");
  const localFile = path.join(h.dir, "local-export.mp4");
  const scriptFile = path.join(h.dir, "main.py");
  await makeVideo(histFile, "#2b8a3e", 2, 440);
  await makeVideo(localFile, "#1c7ed6", 2, 520);
  await writeFile(scriptFile, "print('ok')\n", "utf8");

  const hist = await h.seedMedia(h.ownerId, h.convA, "hist-exp", histFile, 2000);
  const local = await h.seedMedia(h.ownerId, h.convB, "local-exp", localFile, 2000, h.workB);
  const legalImport = h.materializeImport(h.ownerId, h.convB, "imp-exp-ok", hist.blobId, 2000, h.workB, "library_import");
  const forgedUpload = h.materializeImport(h.ownerId, h.convB, "imp-exp-forged", hist.blobId, 2000, h.workB, "user_upload");
  const unlinkedImport = h.materializeImport(h.ownerId, h.convB, "imp-exp-unlinked", hist.blobId, 2000, h.workB, "library_import");
  h.db.prepare("DELETE FROM revision_blob_links WHERE revision_id = ?").run(unlinkedImport.revisionId);
  const otherWorkImport = h.materializeImport(h.ownerId, h.convB, "imp-exp-otherwork", hist.blobId, 2000, h.workOther, "library_import");

  // 1) 普通无变换 2 镜（含跨会话 library_import）-> FCPXML / OTIO / 剪映草稿全部成功，保持原分层多镜逻辑
  const inputs = [
    { kind: "artifact_revision" as const, artifactId: local.artifactId, revisionId: local.revisionId, digest: local.digest },
    { kind: "artifact_revision" as const, artifactId: legalImport.artifactId, revisionId: legalImport.revisionId, digest: legalImport.digest },
  ];
  const baseRes = await h.executeRender({
    workId: h.workB,
    title: "跨会话普通导出",
    scope: "普通无变换二镜混剪",
    purpose: "draft",
    inputSources: inputs,
    reviewInputs: [],
    operations: [{
      operationId: "mixed-exp",
      outputSlot: "video",
      inputs,
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 1 },
        ],
        segmentIds: ["seg-local", "seg-hist"],
      },
      target: {
        group: { mode: "create", key: "cut", title: "成片", nextIntent: null },
        item: { mode: "create", key: "video", label: "普通成片", role: "video", required: false },
      },
    }],
  });
  assert.equal(baseRes.run.state, "succeeded", baseRes.run.issue?.message);
  assert.ok(baseRes.revisionId);

  const histBlobRow = h.production.blobs.get(h.ownerId, hist.blobId);
  const localBlobRow = h.production.blobs.get(h.ownerId, local.blobId);

  for (const format of ["fcpxml", "otio", "jianying"] as const) {
    const zipPath = path.join(h.dir, `plain-${format}.zip`);
    await pipeline(
      await exportTimeline(h.db, h.production.blobs, h.ownerId, baseRes.run.id, format, baseRes.revisionId),
      createWriteStream(zipPath),
    );
    const names = await listZipEntries(zipPath);
    const prefix = format === "fcpxml" ? "Frame.fcpxmld/" : "";
    assert.ok(names.includes(`${prefix}media/${histBlobRow.digest}.mp4`), `${format} 应打包合法跨会话原素材`);
    assert.ok(names.includes(`${prefix}media/${localBlobRow.digest}.mp4`), `${format} 应打包本会话原素材`);
    assert.ok(!names.includes(`${prefix}EXPORT-LIMITATIONS.txt`), "普通无变换工程不应触发扁平化限制文件");
    const meta = JSON.parse(await readZipText(zipPath, `${prefix}Frame-timeline.json`)) as {
      visual: unknown[];
      exportMode?: string;
    };
    assert.equal(meta.visual.length, 2, `${format} 普通无变换工程应保持原 2 镜分层结构`);
    assert.equal(meta.exportMode, undefined);
  }

  // 2) archiveBlob 安全拒绝边界：裸 blob、非导入伪造、无链接、其它作品
  assert.throws(
    () => archiveBlob(h.db, h.production.blobs, h.ownerId, h.convB, { kind: "blob", blobId: hist.blobId, digest: histBlobRow.digest }, baseRes.run.id, h.workB),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
    "archiveBlob 必须拒绝裸跨会话 blob",
  );
  for (const bad of [forgedUpload, unlinkedImport, otherWorkImport]) {
    assert.throws(
      () => archiveBlob(
        h.db,
        h.production.blobs,
        h.ownerId,
        h.convB,
        { kind: "artifact_revision", artifactId: bad.artifactId, revisionId: bad.revisionId, digest: bad.digest },
        baseRes.run.id,
        h.workB,
      ),
      (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
      `archiveBlob 必须拒绝非法导入修订 ${bad.artifactId}`,
    );
  }

  // 3) frozenArchive：允许 sourceRevisions 引用同作品合法 library_import；严禁工程普通文件 project.files 跨会话放宽，且拒伪造/无链接/其它作品来源
  const localScriptBlob = await h.production.blobs.persistFromFileAsync(h.ownerId, h.convB, scriptFile, "text/plain", null);
  const seedProjectRevision = (
    artId: string,
    files: CreativeProjectContent["files"],
    sourceRevisions: RevisionRef[],
  ): RevisionRef => {
    h.db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(artId, h.convB, h.ownerId, artId, "project", h.workB, nextSeq(h.db, "artifacts", h.convB), h.now, h.now);
    const content: CreativeProjectContent = {
      format: "project",
      runtimeImage: "frame-creative:offline",
      entrypoint: { argv: ["python3", "main.py"] },
      files,
      dependencyLocks: [],
      timelineFiles: [],
      sourceRevisions,
    };
    const row = insertRevision(
      h.db,
      h.now,
      getArtifactRow(h.db, h.ownerId, artId)!,
      null,
      { title: artId, kind: "project", content },
      null,
      "delivered",
    );
    return { artifactId: artId, revisionId: row.id };
  };

  // 正例：普通文件在本会话 + 来源修订是合法 library_import -> 成功打包
  const okProject = seedProjectRevision(
    "proj-ok",
    [{ relativePath: "main.py", blobId: localScriptBlob.id, digest: localScriptBlob.digest, purpose: "script", sizeBytes: localScriptBlob.size_bytes }],
    [{ artifactId: legalImport.artifactId, revisionId: legalImport.revisionId }],
  );
  const projZip = path.join(h.dir, "proj-ok.zip");
  await pipeline(frozenArchive(h.db, h.production.blobs, h.ownerId, okProject), createWriteStream(projZip));
  const projEntries = await listZipEntries(projZip);
  assert.ok(projEntries.includes("project/main.py"));
  assert.ok(projEntries.includes("sources/inputs/0.mp4"));

  // 反例：普通工程文件 project.files 企图引用跨会话 blob（即便同账号已有 library_import）-> 严禁放宽！
  const badFileProject = seedProjectRevision(
    "proj-cross-file",
    [{ relativePath: "stolen.mp4", blobId: histBlobRow.id, digest: histBlobRow.digest, purpose: "asset", sizeBytes: histBlobRow.size_bytes }],
    [],
  );
  assert.throws(
    () => frozenArchive(h.db, h.production.blobs, h.ownerId, badFileProject),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
    "frozenArchive 绝不可放宽普通工程文件引用跨会话 blob",
  );

  // 反例：sourceRevisions 引用非导入伪造 / 无链接 / 其它作品 -> 全部拒绝
  for (const [tag, bad] of [["forged", forgedUpload], ["unlinked", unlinkedImport], ["otherwork", otherWorkImport]] as const) {
    const badSrcProj = seedProjectRevision(
      `proj-bad-${tag}`,
      [{ relativePath: "main.py", blobId: localScriptBlob.id, digest: localScriptBlob.digest, purpose: "script", sizeBytes: localScriptBlob.size_bytes }],
      [{ artifactId: bad.artifactId, revisionId: bad.revisionId }],
    );
    assert.throws(
      () => frozenArchive(h.db, h.production.blobs, h.ownerId, badSrcProj),
      (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
      `frozenArchive 必须拒绝非法来源修订（${tag}）`,
    );
  }
});

test("精修效果（timeAnchors/flipHorizontal/visualPatches）导出不静默丢失：保留可播放精修成片与原素材并明确告知限制", async (t) => {
  const h = await setupEnv(t, "reuse-finishing-export-");
  const histFile = path.join(h.dir, "hist-fin.mp4");
  const localFile = path.join(h.dir, "local-fin.mp4");
  await makeVideo(histFile, "#2b8a3e", 3, 440);
  await makeVideo(localFile, "#1c7ed6", 3, 520);

  const hist = await h.seedMedia(h.ownerId, h.convA, "hist-fin", histFile, 3000);
  const local = await h.seedMedia(h.ownerId, h.convB, "local-fin", localFile, 3000, h.workB);
  const legalImport = h.materializeImport(h.ownerId, h.convB, "imp-fin", hist.blobId, 3000, h.workB, "library_import");

  const inputs = [
    { kind: "artifact_revision" as const, artifactId: local.artifactId, revisionId: local.revisionId, digest: local.digest },
    { kind: "artifact_revision" as const, artifactId: legalImport.artifactId, revisionId: legalImport.revisionId, digest: legalImport.digest },
  ];
  const finRes = await h.executeRender({
    workId: h.workB,
    title: "精修成片导出测试",
    scope: "含重定时镜像与遮罩贴片的精修混剪",
    purpose: "draft",
    inputSources: inputs,
    reviewInputs: [],
    operations: [{
      operationId: "mixed-fin",
      outputSlot: "video",
      inputs,
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [
          {
            kind: "video",
            inputSlot: 0,
            startMs: 0,
            durationMs: 2000,
            originalGain: 1,
            flipHorizontal: true,
            timeAnchors: [
              { sourceMs: 0, targetMs: 0 },
              { sourceMs: 1500, targetMs: 800 },
              { sourceMs: 2500, targetMs: 2000 },
            ],
          },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 1 },
        ],
        segmentIds: ["seg-retimed", "seg-hist"],
        visualPatches: [{
          kind: "blur_mask",
          startMs: 500,
          endMs: 2500,
          blurStrength: 12,
          feather: 0.15,
          keyframes: [
            { timeMs: 500, x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            { timeMs: 2500, x: 0.6, y: 0.5, width: 0.2, height: 0.2 },
          ],
        }],
      },
      target: {
        group: { mode: "create", key: "cut", title: "成片", nextIntent: null },
        item: { mode: "create", key: "video", label: "精修成片", role: "video", required: false },
      },
    }],
  });
  assert.equal(finRes.run.state, "succeeded", finRes.run.issue?.message);
  assert.ok(finRes.revisionId && finRes.blobId);

  const renderedBlob = h.production.blobs.get(h.ownerId, finRes.blobId);
  const renderedDiskBytes = await readFile(h.production.blobs.filePath(renderedBlob.digest));
  const histBlob = h.production.blobs.get(h.ownerId, hist.blobId);
  const localBlob = h.production.blobs.get(h.ownerId, local.blobId);

  for (const format of ["fcpxml", "otio", "jianying"] as const) {
    const zipPath = path.join(h.dir, `fin-${format}.zip`);
    await pipeline(
      await exportTimeline(h.db, h.production.blobs, h.ownerId, finRes.run.id, format, finRes.revisionId),
      createWriteStream(zipPath),
    );
    const names = await listZipEntries(zipPath);
    const prefix = format === "fcpxml" ? "Frame.fcpxmld/" : "";
    const masterRel = `media/${renderedBlob.digest}.mp4`;
    assert.ok(names.includes(`${prefix}${masterRel}`), `${format} 必须打包可播放的主轨成片`);
    assert.ok(names.includes(`${prefix}media/${histBlob.digest}.mp4`), `${format} 必须保留跨会话原始素材`);
    assert.ok(names.includes(`${prefix}media/${localBlob.digest}.mp4`), `${format} 必须保留本会话原始素材`);
    assert.ok(names.includes("ATTRIBUTION.txt"), `${format} 必须包含素材署名文件`);
    assert.ok(names.includes(`${prefix}EXPORT-LIMITATIONS.txt`), `${format} 必须附带明确的导出说明`);

    // 校验打包进 ZIP 的主轨成片与磁盘精修成品逐字节一致，未退化成未精修原片
    const packedMaster = await readZipBytes(zipPath, `${prefix}${masterRel}`);
    assert.ok(packedMaster.equals(renderedDiskBytes), `${format} 打包的主轨成片应与渲染成品完全一致`);

    const meta = JSON.parse(await readZipText(zipPath, `${prefix}Frame-timeline.json`)) as {
      exportMode?: string;
      unsupportedEffects?: string[];
      exportLimitation?: string;
      renderedMaster?: string;
      originalMedia?: Array<{ slot: number; media: string }>;
      visual: Array<{ media: string }>;
    };
    assert.equal(meta.exportMode, "flattened_finishing_master");
    assert.deepEqual(meta.unsupportedEffects, ["timeAnchors", "flipHorizontal", "visualPatches"]);
    const expectedNotice = "分段画面重定时、水平镜像、画面遮罩与贴片 已合入主轨成片，在外部剪辑软件中无法单独调整。原素材保存在 media/ 目录，署名见 ATTRIBUTION.txt。要修改这些效果，请回到 Frame 的原作品。";
    assert.equal(meta.exportLimitation, expectedNotice);
    assert.ok(!/冒充|静默|无损分层/.test(meta.exportLimitation ?? ""), "导出说明不应包含内部术语");
    assert.equal(meta.renderedMaster, masterRel);
    assert.equal(meta.visual.length, 1, "主轨应保留已渲染成片，避免外部软件丢失效果");
    assert.equal(meta.visual[0]!.media, masterRel);
    assert.equal(meta.originalMedia?.length, 2);

    const limitTxt = await readZipText(zipPath, `${prefix}EXPORT-LIMITATIONS.txt`);
    assert.ok(limitTxt.includes(expectedNotice));
    assert.ok(limitTxt.includes("在外部剪辑软件中无法单独调整"));
    assert.ok(limitTxt.includes(masterRel));
    assert.ok(limitTxt.includes(`media/${histBlob.digest}.mp4`));
    assert.ok(limitTxt.includes(`media/${localBlob.digest}.mp4`));
    assert.ok(!/冒充|静默|无损分层/.test(limitTxt), "EXPORT-LIMITATIONS.txt 不应包含内部术语");

    if (format === "otio") {
      const otioDoc = JSON.parse(await readZipText(zipPath, "Frame.otio")) as {
        metadata: { Frame?: { exportMode?: string; unsupportedEffects?: string[]; exportLimitation?: string } };
        tracks: { children: Array<{ children: Array<{ media_references: { DEFAULT_MEDIA: { target_url: string } } }> }> };
      };
      assert.equal(otioDoc.metadata.Frame?.exportMode, "flattened_finishing_master");
      assert.deepEqual(otioDoc.metadata.Frame?.unsupportedEffects, ["timeAnchors", "flipHorizontal", "visualPatches"]);
      assert.equal(otioDoc.metadata.Frame?.exportLimitation, expectedNotice);
      assert.equal(otioDoc.tracks.children.length, 1);
      assert.equal(otioDoc.tracks.children[0]!.children.length, 1);
      assert.equal(otioDoc.tracks.children[0]!.children[0]!.media_references.DEFAULT_MEDIA.target_url, masterRel);
    } else if (format === "fcpxml") {
      const xml = await readZipText(zipPath, "Frame.fcpxmld/Info.fcpxml");
      assert.ok(xml.includes(`src="${masterRel}"`));
      assert.equal((xml.match(/<asset-clip /g) ?? []).length, 1);
    } else {
      const draft = JSON.parse(await readZipText(zipPath, "draft_content.json")) as {
        tracks: Array<{ segments: Array<{ material_id: string }> }>;
        materials: { videos: Array<{ path: string }> };
      };
      assert.equal(draft.tracks.length, 1);
      assert.equal(draft.tracks[0]!.segments.length, 1);
      assert.ok(draft.materials.videos.some(v => v.path === masterRel));
      assert.ok(draft.materials.videos.some(v => v.path === `media/${histBlob.digest}.mp4`));
    }
  }
});
