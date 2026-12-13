import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { recordReviewConfirmation, requireWork, workProjection } from "../src/server/agent/creative-work.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { recutEdit } from "../src/server/agent/source-edit.js";
import { validateSubtitleCommand } from "../src/server/agent/subtitle-service.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

test("E3a 完整回归：37s 成片→回到原片找回 S3 得 52s→定稿入库与归档→双标签冲突/清理/缺字幕→成片删 8–10s 变 35s→对话工具消歧与回滚预览", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "edit-e3a-"));
  const runtime = await buildLocalRuntime(dir);
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  let now = "2026-12-13T10:00:00.000Z";
  const scope = {
    ownerId,
    conversationId: service.createConversation(ownerId, { commandId: "create-e3a", title: "E3a 续改回归" }).conversation.id,
  };
  const edits = new EditService(db, () => now, new EventHub(), production, async () => ({
    words: [
      { text: "第一句说明。", offsetMs: 0, durationMs: 1400 },
      { text: "第二句结论。", offsetMs: 1800, durationMs: 1600 },
    ],
    starts: [0, 1800],
    ends: [1400, 3400],
  }));
  t.after(async () => {
    await edits.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const makeClip = async (id: string, title: string, durationSec: number, color: string, freqHz: number) => {
    const file = path.join(dir, `${id}.mp4`);
    await run("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", `color=${color}:r=10:s=180x320:d=${durationSec}`,
      "-f", "lavfi", "-i", `sine=f=${freqHz}:r=48000:d=${durationSec}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", file,
    ]);
    const blob = await production.blobs.persistFromFileAsync(ownerId, scope.conversationId, file, "video/mp4", durationSec * 1000);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',0,?,?,?)")
      .run(id, scope.conversationId, ownerId, title, nextSeq(db, "artifacts", scope.conversationId), now, now);
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      { title, kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: durationSec * 1000, upload: { fileName: title, sizeBytes: blob.size_bytes, rights: "owned_or_licensed", hasAudio: true, previewBlobId: blob.id } } },
      null,
      "user_upload",
    );
    return { artifactId: id, revisionId: row.id, blobId: blob.id };
  };

  const waitForEditReady = async (jobId: string) => {
    for (let i = 0; i < 400 && edits.read(scope, jobId).state !== "ready"; i++) await delay(25);
    const job = edits.read(scope, jobId);
    assert.equal(job.state, "ready", job.stage);
    return job;
  };

  const waitForRun = async (runId: string) => {
    for (let i = 0; i < 40 && service.getRun(ownerId, runId).state !== "succeeded"; i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(ownerId, runId);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const videoRef = done.outputRevisions.find(ref => getArtifactRow(db, ownerId, ref.artifactId)?.kind === "video")!;
    assert.ok(videoRef, "运行应产出视频修订");
    const rev = service.readRevision(ownerId, videoRef.artifactId, videoRef.revisionId);
    assert.equal(rev.content.format, "media");
    const filePath = service.readBlob(ownerId, rev.content.blobId).path;
    const probed = await probeVideoFile(filePath);
    return { run: done, ref: videoRef, rev, filePath, ms: probed.videoDurationMs };
  };

  // 生成 4 条实拍原素材：S1=10s, S2=15s, S3=15s, S4=15s（总计 55s）
  const s1 = await makeClip("src-s1", "S1_open_secret.mp4", 10, "red", 330);
  const s2 = await makeClip("src-s2", "S2_pour_secret.mp4", 15, "green", 440);
  const s3 = await makeClip("src-s3", "S3_dropped_secret.mp4", 15, "blue", 550);
  const s4 = await makeClip("src-s4", "S4_sunset_secret.mp4", 15, "yellow", 660);

  // 建立两个独立作品：workA（目标测试作品）与 workB（验证不污染其他作品）
  const workA = seedConfirmedWork(db, now, scope);
  const reqA = db.prepare("SELECT id, message_id, execution_epoch FROM requests ORDER BY rowid DESC LIMIT 1").get() as {
    id: string; message_id: string; execution_epoch: number;
  };
  const workB = seedConfirmedWork(db, now, scope);
  const workBBefore = JSON.stringify(workProjection(db, requireWork(db, ownerId, scope.conversationId, workB.workId)));

  // 1. 初始分析（含 S1 必留约束）-> 手动改选为 37s（留 S1 10s + S2 15s + S4 前 12s，丢 S3 全部 15s 与 S4 尾 3s）
  const suggested = edits.suggest(scope, reqA.id, {
    action: "suggest",
    mode: "highlights",
    workId: workA.workId,
    goal: "剪出紧凑版本",
    targetMs: 120_000,
    sources: [
      { artifactId: s1.artifactId, revisionId: s1.revisionId },
      { artifactId: s2.artifactId, revisionId: s2.revisionId },
      { artifactId: s3.artifactId, revisionId: s3.revisionId },
      { artifactId: s4.artifactId, revisionId: s4.revisionId },
    ],
    mustKeep: [{ slot: 0, startMs: 0, endMs: 5000 }],
  });
  let job1 = await waitForEditReady(suggested.id);
  // 若 S4 最后一段超 12s，分割出 12s 剪点以精确形成 37s（S1 10s + S2 15s + S4 12s）
  const s4Span = job1.decision!.items.find(c => c.slot === 3 && c.startMs < 12_000 && c.endMs > 12_000);
  if (s4Span) {
    job1 = await edits.command(scope, job1.id, {
      action: "split",
      commandId: "split-s4-12s",
      expectedRevision: job1.revision,
      candidateId: s4Span.id,
      atMs: 12_000,
    });
  }
  const keep37 = job1.decision!.items
    .filter(c => c.slot === 0 || c.slot === 1 || (c.slot === 3 && c.endMs <= 12_000))
    .map(c => c.id);
  const hardLocked = job1.decision!.items.filter(c => c.requiredRange).map(c => c.id);
  assert.ok(hardLocked.length >= 1, "应保留 mustKeep 硬性必留标记");

  job1 = await edits.command(scope, job1.id, {
    action: "revise",
    commandId: "pick-37s",
    expectedRevision: job1.revision,
    order: keep37,
    locked: hardLocked,
  });
  assert.equal(job1.decision!.durationMs, 37_000);

  // 验证对话工具 edit_video read 提供 sources/shots/removed 消歧元数据 & 历史版本 diffFromCurrent，且零泄漏
  db.prepare("UPDATE requests SET state='running', stop_requested=0, delivery_closed=0 WHERE id=?").run(reqA.id);
  const tools = new BusinessTools(
    db,
    () => now,
    () => ({}),
    undefined,
    production.blobs,
    undefined,
    production,
    undefined,
    false,
    undefined,
    edits,
  );
  const ctx = {
    actorId: ownerId,
    conversationId: scope.conversationId,
    requestId: reqA.id,
    actionSourceMessageId: reqA.message_id,
    executionEpoch: reqA.execution_epoch,
    toolCallId: "tc-e3a-read",
    target: null,
  } as unknown as RequestContext;

  const toolRead = await tools.editVideo(ctx, { action: "read", jobId: job1.id }) as {
    sources: Array<{ sourceIndex: number; keptDurationMs: number; unusedDurationMs: number; droppedCandidateIds: string[] }>;
    shots: Array<{ shotIndex: number; sourceIndex: number; durationMs: number }>;
    removed: Array<{ removedIndex: number; id: string; sourceIndex: number }>;
    locked: string[];
    requiredIds: string[];
  };
  const serializedRead = JSON.stringify(toolRead);
  assert.ok(!serializedRead.includes("S1_open_secret.mp4"), "不得泄漏文件名");
  assert.ok(!serializedRead.includes("S3_dropped_secret.mp4"), "不得泄漏文件名");
  assert.ok(!serializedRead.includes("\"reason\""), "不得泄漏模型/初筛理由");
  assert.ok(!serializedRead.includes("\"label\""), "不得泄漏候选文本标签");
  assert.equal(toolRead.sources.length, 4);
  assert.equal(toolRead.sources[2]!.sourceIndex, 3);
  assert.equal(toolRead.sources[2]!.keptDurationMs, 0);
  assert.equal(toolRead.sources[2]!.unusedDurationMs, 15_000);
  assert.ok(toolRead.sources[2]!.droppedCandidateIds.length >= 1);
  assert.equal(toolRead.shots.length, 3, "37s 应合并为 3 个连续镜头");
  assert.equal(toolRead.shots[2]!.sourceIndex, 4, "成片第 3 镜是素材 4（不同于素材 3）");
  assert.ok(toolRead.removed.length >= 2, "已删片段列表可用于消歧");
  assert.deepEqual(toolRead.locked, hardLocked);
  assert.deepEqual(toolRead.requiredIds, hardLocked);

  // 读取历史方案 v1 预览与当前方案的差异（只读）
  const toolDiff = await tools.editVideo(ctx, { action: "read", jobId: job1.id, revision: 1 }) as {
    decisionRevision: number;
    diffFromCurrent?: { fromRevision: number; toRevision: number; durationDeltaMs: number; addedIds: string[]; removedIds: string[] };
  };
  assert.equal(toolDiff.decisionRevision, 1);
  assert.ok(toolDiff.diffFromCurrent);
  assert.equal(toolDiff.diffFromCurrent.fromRevision, job1.decision!.revision);
  assert.equal(toolDiff.diffFromCurrent.toRevision, 1);

  // 确认剪辑生成 37s v1 成片
  const submitted1 = await edits.command(scope, job1.id, {
    action: "confirm",
    commandId: "confirm-37s",
    expectedRevision: job1.revision,
    plan: job1.decision!.plan,
    captions: [],
    subtitleMode: "soft",
  });
  assert.equal(submitted1.state, "submitted");
  const v1 = await waitForRun(submitted1.runId!);
  assert.ok(Math.abs(v1.ms - 37_000) <= 150, `预期 37000ms，实际 ${v1.ms}ms`);
  const workAfterV1 = workProjection(db, requireWork(db, ownerId, scope.conversationId, workA.workId));
  const groupsAfterV1 = workAfterV1.reviewGroups.length;

  // 成功出片的 job1 不可 reopen / revise
  await assert.rejects(
    edits.command(scope, submitted1.id, { action: "reopen", commandId: "reopen-done", expectedRevision: submitted1.revision }),
    { code: "STALE_REVISION" },
  );
  await assert.rejects(
    edits.command(scope, submitted1.id, { action: "revise", commandId: "revise-done", expectedRevision: submitted1.revision, order: keep37, locked: hardLocked }),
    { code: "STALE_REVISION" },
  );

  // 认可并定稿 37s v1（入作品库）
  const videoGroup = workAfterV1.reviewGroups.find(g => g.items.some(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === v1.ref.revisionId))!;
  const videoItem = videoGroup.items.find(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === v1.ref.revisionId)!;
  recordReviewConfirmation(
    db,
    now,
    scope,
    { workId: workA.workId, groupId: videoGroup.id, action: "approve", items: [{ itemId: videoItem.id, source: videoItem.draft! }] },
    { kind: "pi_tool", sourceId: "approve-v1" },
  );
  recordReviewConfirmation(
    db,
    now,
    scope,
    { workId: workA.workId, groupId: videoGroup.id, action: "finalize_video", items: [{ itemId: videoItem.id, source: videoItem.draft! }] },
    { kind: "pi_tool", sourceId: "finalize-v1" },
  );

  // 2. 回到原片调整（derive）：重复点击只产生 1 个新草稿，旧 job/run/选段/定稿均不改写
  const deriveCmd = {
    action: "derive" as const,
    commandId: "derive-restore-s3",
    expectedRevision: submitted1.revision,
    decisionRevision: submitted1.decision!.revision,
    plan: submitted1.decision!.plan,
    baseVideo: v1.ref,
  };
  validateSubtitleCommand("EditCommand", deriveCmd);
  const derived1 = await edits.command(scope, submitted1.id, deriveCmd);
  const derivedReplay = await edits.command(scope, submitted1.id, deriveCmd);
  assert.equal(derivedReplay.id, derived1.id, "重复点击同 commandId 只能产生 1 个新草稿");
  assert.notEqual(derived1.id, submitted1.id);
  assert.equal(derived1.state, "ready");
  assert.equal(derived1.runId, undefined);
  assert.equal(derived1.confirmedReview, undefined);
  assert.equal(derived1.confirmedCaptions, undefined);
  assert.equal(derived1.contentConsent, undefined);
  assert.deepEqual(derived1.derivedFrom?.baseVideo, v1.ref);
  assert.equal(derived1.derivedFrom?.jobId, submitted1.id);

  // 旧 job1 保持原样不可改写；原会话多任务读取返回 [derived1, submitted1]
  const parentReloaded = edits.read(scope, submitted1.id);
  assert.equal(parentReloaded.state, "submitted");
  assert.equal(parentReloaded.revision, submitted1.revision);
  assert.equal(parentReloaded.runId, submitted1.runId);
  assert.deepEqual(edits.list(scope).items.map(j => j.id), [derived1.id, submitted1.id]);

  // 在已有待确认草稿期间，另一标签页以不同 commandId 再次 derive 应报 RUN_BUSY
  await assert.rejects(
    edits.command(scope, submitted1.id, { ...deriveCmd, commandId: "derive-second-tab" }),
    { code: "RUN_BUSY" },
  );

  // 不重复创建同组事项
  const workAfterDerive = workProjection(db, requireWork(db, ownerId, scope.conversationId, workA.workId));
  assert.equal(workAfterDerive.reviewGroups.length, groupsAfterV1, "派生草稿不得重复创建审阅组");

  // 3. 在派生草稿上找回未入选的 S3（保留硬性必留）-> 得到 52s 待确认建议；旧 37s 仍可独立播放
  const s3Ids = derived1.decision!.items.filter(c => c.slot === 2).map(c => c.id);
  assert.ok(s3Ids.length >= 1, "未入选的 S3 候选必须完整保留");
  assert.ok(derived1.decision!.items.some(c => c.requiredRange && c.locked), "硬性必留约束必须保留");
  const keep52 = [
    ...derived1.decision!.items.filter(c => c.slot === 0).map(c => c.id),
    ...derived1.decision!.items.filter(c => c.slot === 1).map(c => c.id),
    ...s3Ids,
    ...derived1.decision!.items.filter(c => c.slot === 3 && c.endMs <= 12_000).map(c => c.id),
  ];
  const revised52 = await edits.command(scope, derived1.id, {
    action: "revise",
    commandId: "restore-s3-to-52s",
    expectedRevision: derived1.revision,
    order: keep52,
    locked: hardLocked,
  });
  assert.equal(revised52.decision!.durationMs, 52_000);
  // 确认旧 37s 仍独立可读可播
  assert.equal((await probeVideoFile(v1.filePath)).videoDurationMs, 37_000);

  // 确认 52s 草稿 -> 新成片落在同一视频事项成为 v2，不新建组、不污染 workB
  const submitted2 = await edits.command(scope, revised52.id, {
    action: "confirm",
    commandId: "confirm-52s",
    expectedRevision: revised52.revision,
    plan: revised52.decision!.plan,
    captions: [],
    subtitleMode: "soft",
  });
  const v2 = await waitForRun(submitted2.runId!);
  assert.ok(Math.abs(v2.ms - 52_000) <= 150, `预期 52000ms，实际 ${v2.ms}ms`);
  assert.equal(v2.ref.artifactId, v1.ref.artifactId, "续版应落在同一视频产物上");
  assert.equal(v2.rev.revisionNumber, 2, "续版应升至视频 v2");
  assert.notEqual(v2.ref.revisionId, v1.ref.revisionId);

  const workAfterV2 = workProjection(db, requireWork(db, ownerId, scope.conversationId, workA.workId));
  assert.equal(workAfterV2.reviewGroups.length, groupsAfterV1, "续版落地不得新建重复组");
  const updatedVideoItem = workAfterV2.reviewGroups.find(g => g.id === videoGroup.id)!.items.find(i => i.id === videoItem.id)!;
  assert.equal(updatedVideoItem.draft?.kind === "artifact_revision" && updatedVideoItem.draft.revisionId, v2.ref.revisionId);
  assert.equal(updatedVideoItem.finalizedSource?.kind === "artifact_revision" && updatedVideoItem.finalizedSource.revisionId, v1.ref.revisionId, "已定稿 v1 引用不可被续版改写");
  assert.equal(JSON.stringify(workProjection(db, requireWork(db, ownerId, scope.conversationId, workB.workId))), workBBefore, "不得污染其他作品 workB");

  // 4. 归档/清理后从作品库重新打开：v1 定稿仍引用准确 37s 视频且磁盘文件受保护
  now = "2027-02-01T00:00:00.000Z";
  const retention = new MediaRetention(db, production.blobs, () => now, 30);
  retention.sweepUnpinnedDraftBlobs(ownerId);
  const library = service.listLibraryVideos(ownerId, undefined, 20);
  const libEntry = library.items.find(entry => entry.video.artifactId === v1.ref.artifactId && entry.video.revisionId === v1.ref.revisionId);
  assert.ok(libEntry, "作品库应保留已定稿的准确 v1 视频");
  const libRev = service.readRevision(ownerId, libEntry.video.artifactId, libEntry.video.revisionId);
  assert.equal(libRev.content.format, "media");
  const libBlob = production.blobs.get(ownerId, libRev.content.blobId);
  production.blobs.verify(libBlob);
  assert.equal((await probeVideoFile(production.blobs.filePath(libBlob.digest))).videoDurationMs, 37_000);

  // 5. 双标签旧基准冲突：拿旧基准 v1 再次 derive（此时当前草稿已是 v2）必须报 STALE_REVISION
  await assert.rejects(
    edits.command(scope, submitted1.id, { ...deriveCmd, commandId: "stale-base-v1", baseVideo: v1.ref }),
    { code: "STALE_REVISION" },
  );

  // 6. 另一独立作品验证：成片坐标删除 8–10 秒（37s -> 35s），不影响旧稿 v1
  await t.test("成片坐标删除 8–10 秒：37 秒变 35 秒，旧 37 秒稿件完整保留；续改草稿遭遇并发重剪时确认冲突保护", async () => {
    const workC = seedConfirmedWork(db, now, scope);
    const reqC = db.prepare("SELECT id, message_id FROM requests ORDER BY rowid DESC LIMIT 1").get() as { id: string; message_id: string };
    // 先在 workC 确认 37s 成片
    const j = edits.suggest(scope, reqC.id, {
      action: "suggest",
      mode: "highlights",
      workId: workC.workId,
      goal: "剪 37 秒",
      targetMs: 120_000,
      sources: [
        { artifactId: s1.artifactId, revisionId: s1.revisionId },
        { artifactId: s2.artifactId, revisionId: s2.revisionId },
        { artifactId: s3.artifactId, revisionId: s3.revisionId },
        { artifactId: s4.artifactId, revisionId: s4.revisionId },
      ],
    });
    let readyC = await waitForEditReady(j.id);
    const span = readyC.decision!.items.find(c => c.slot === 3 && c.startMs < 12_000 && c.endMs > 12_000);
    if (span) {
      readyC = await edits.command(scope, readyC.id, {
        action: "split",
        commandId: "c-split-12s",
        expectedRevision: readyC.revision,
        candidateId: span.id,
        atMs: 12_000,
      });
    }
    const order37 = readyC.decision!.items
      .filter(c => c.slot === 0 || c.slot === 1 || (c.slot === 3 && c.endMs <= 12_000))
      .map(c => c.id);
    readyC = await edits.command(scope, readyC.id, {
      action: "revise",
      commandId: "c-revise-37s",
      expectedRevision: readyC.revision,
      order: order37,
      locked: [],
    });
    const subC = await edits.command(scope, readyC.id, {
      action: "confirm",
      commandId: "c-confirm-37s",
      expectedRevision: readyC.revision,
      plan: readyC.decision!.plan,
      captions: [],
      subtitleMode: "soft",
    });
    const out37 = await waitForRun(subC.runId!);
    assert.ok(Math.abs(out37.ms - 37_000) <= 150);

    // 先验证：有未确认草稿时，引擎阻止绕过草稿直接重剪；取消草稿后成片重剪可正常受理
    const staleDraft = await edits.command(scope, subC.id, {
      action: "derive",
      commandId: "c-derive-before-recut",
      expectedRevision: subC.revision,
      decisionRevision: subC.decision!.revision,
      plan: subC.decision!.plan,
      baseVideo: out37.ref,
    });
    const recutIntent = recutEdit(db, production.blobs, scope, {
      action: "recut",
      runId: out37.run.id,
      baseRevisionId: out37.ref.revisionId,
      keep: [{ startMs: 0, endMs: 8000 }, { startMs: 10_000, endMs: 37_000 }],
    });
    const probes = await probeRenderInputs(db, production.blobs, scope, recutIntent);
    assert.throws(
      () => production.admitLocalRender(ownerId, scope.conversationId, { requestId: reqC.id, messageId: reqC.message_id }, recutIntent, probes, out37.run.id),
      { code: "AUTHORIZATION_REQUIRED" },
    );
    const cancelledStale = await edits.command(scope, staleDraft.id, {
      action: "cancel",
      commandId: "c-cancel-before-recut",
      expectedRevision: staleDraft.revision,
    });

    // 成片时间轴删除 8–10 秒：keep = [0, 8000) + [10000, 37000) -> 35 秒
    const recutReceipt = production.admitLocalRender(ownerId, scope.conversationId, { requestId: reqC.id, messageId: reqC.message_id }, recutIntent, probes, out37.run.id);
    const out35 = await waitForRun(recutReceipt.run.id);
    assert.ok(Math.abs(out35.ms - 35_000) <= 150, `预期 35000ms，实际 ${out35.ms}ms`);
    assert.equal(out35.ref.artifactId, out37.ref.artifactId);
    assert.equal(out35.rev.revisionNumber, 2);
    // 旧 37 秒修订仍完整可读
    assert.equal((await probeVideoFile(out37.filePath)).videoDurationMs, 37_000);

    // #52-A1：成片已前进至 v2 35s 后，重开基于旧 37s 的派生草稿必须在 reopen 阶段即以 STALE_REVISION 拒绝
    await assert.rejects(
      edits.command(scope, cancelledStale.id, {
        action: "reopen",
        commandId: "c-reopen-stale-draft",
        expectedRevision: cancelledStale.revision,
      }),
      { code: "STALE_REVISION" },
    );

    // 测试来源被清理错误（绝不偷偷丢段）
    db.prepare("UPDATE production_blobs SET purged_at=? WHERE id=?").run(now, s3.blobId);
    await assert.rejects(
      edits.command(scope, subC.id, {
        action: "derive",
        commandId: "c-derive-cleaned-s3",
        expectedRevision: subC.revision,
        decisionRevision: subC.decision!.revision,
        plan: subC.decision!.plan,
        baseVideo: out35.ref,
      }),
      error => error instanceof Error && /素材 3.*清理|不可用/.test(error.message),
    );
    // 恢复 blob 标记以便后续清理
    db.prepare("UPDATE production_blobs SET purged_at=NULL WHERE id=?").run(s3.blobId);
  });

  // 7. 口播缺失字幕轨时 derive 明确报错，绝不偷偷丢字幕
  await t.test("口播字幕轨缺失时回到原片调整明确报错，且正常派生重置字幕与回听认可", async () => {
    const workD = seedConfirmedWork(db, now, scope);
    const reqD = db.prepare("SELECT id FROM requests ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
    const talkClip = await makeClip("src-talk-d", "talk_d.mp4", 4, "orange", 480);
    const sj = edits.suggest(scope, reqD, {
      action: "suggest",
      mode: "speech",
      workId: workD.workId,
      goal: "保留结论",
      targetMs: 5000,
      sources: [{ artifactId: talkClip.artifactId, revisionId: talkClip.revisionId }],
    });
    const readyD = await waitForEditReady(sj.id);
    assert.equal(readyD.decision!.captions.length, 1);
    const subD = await edits.command(scope, readyD.id, {
      action: "confirm",
      commandId: "d-confirm-speech",
      expectedRevision: readyD.revision,
      plan: readyD.decision!.plan,
      captions: readyD.decision!.captions,
      subtitleMode: "soft",
      reviewed: true,
    });
    const outD = await waitForRun(subD.runId!);

    // 正常派生应重置 confirmedReview / confirmedCaptions / confirmedMode
    const derivedSpeech = await edits.command(scope, subD.id, {
      action: "derive",
      commandId: "d-derive-ok",
      expectedRevision: subD.revision,
      decisionRevision: subD.decision!.revision,
      plan: subD.decision!.plan,
      baseVideo: outD.ref,
    });
    assert.equal(derivedSpeech.confirmedReview, undefined);
    assert.equal(derivedSpeech.confirmedCaptions, undefined);
    assert.equal(derivedSpeech.confirmedMode, undefined);
    assert.equal(derivedSpeech.decision!.captions.length, 1);
    await edits.command(scope, derivedSpeech.id, { action: "cancel", commandId: "d-cancel", expectedRevision: derivedSpeech.revision });

    // #50-E3a：出片后用户校对字幕（推进字幕修订至 v2），再次 derive 不静默丢弃校对也不永久卡死 revise；
    // 先提示同步最新字幕，显式 choose(refresh) 同步后保留校对文本且 revise 正常通过。
    const origCapRef = subD.decision!.captions[0]!;
    const origCapRev = service.readRevision(ownerId, origCapRef.artifactId, origCapRef.revisionId);
    assert.equal(origCapRev.content.format, "subtitles");
    const proofreadCues = origCapRev.content.cues.map((cue, idx) => idx === 0
      ? { ...cue, text: "第一句已校对说明。" }
      : cue) as typeof origCapRev.content.cues;
    const capArtRow = getArtifactRow(db, ownerId, origCapRef.artifactId)!;
    const capRev2Row = insertRevision(
      db,
      now,
      capArtRow,
      origCapRef.revisionId,
      {
        title: capArtRow.title,
        kind: "subtitles",
        content: {
          ...origCapRev.content,
          cues: proofreadCues,
        },
      },
      null,
      "delivered",
    );
    const capRev2Ref = { artifactId: origCapRef.artifactId, revisionId: capRev2Row.id };

    const derivedAfterProofread = await edits.command(scope, subD.id, {
      action: "derive",
      commandId: "d-derive-after-proofread",
      expectedRevision: subD.revision,
      decisionRevision: subD.decision!.revision,
      plan: subD.decision!.plan,
      baseVideo: outD.ref,
    });
    assert.match(derivedAfterProofread.decision!.summary, /字幕在出片后已校对更新/);
    // 同步前直接 revise 必须返回明确可恢复的 STALE_REVISION 指引
    await assert.rejects(
      edits.command(scope, derivedAfterProofread.id, {
        action: "revise",
        commandId: "d-revise-before-sync",
        expectedRevision: derivedAfterProofread.revision,
        order: derivedAfterProofread.decision!.order,
        locked: [],
      }),
      error => error instanceof Error && (error as { code?: string }).code === "STALE_REVISION" && /更新字幕依据，保留选段/.test(error.message),
    );
    // 显式选择「更新字幕依据，保留选段」同步最新校对字幕
    const syncedDraft = await edits.command(scope, derivedAfterProofread.id, {
      action: "choose",
      variant: "refresh",
      commandId: "d-sync-proofread-captions",
      expectedRevision: derivedAfterProofread.revision,
      plan: derivedAfterProofread.decision!.plan,
      captions: [capRev2Ref],
    });
    assert.deepEqual(syncedDraft.decision!.captions, [capRev2Ref]);
    assert.ok(
      syncedDraft.decision!.items.some(item => item.label.includes("第一句已校对说明")),
      "显式同步最新字幕依据后必须保留用户校对文本，不得静默回退旧字幕",
    );
    // 同步后 revise 正常通过
    const revisedAfterSync = await edits.command(scope, syncedDraft.id, {
      action: "revise",
      commandId: "d-revise-after-sync",
      expectedRevision: syncedDraft.revision,
      order: syncedDraft.decision!.order,
      locked: [],
    });
    assert.equal(revisedAfterSync.state, "ready");
    assert.deepEqual(revisedAfterSync.decision!.captions, [capRev2Ref]);
    await edits.command(scope, revisedAfterSync.id, { action: "cancel", commandId: "d-cancel-after-sync", expectedRevision: revisedAfterSync.revision });

    // 破坏字幕归属后再次派生必须报错 NOT_FOUND，不偷偷忽略字幕
    db.prepare("UPDATE artifacts SET work_id=NULL WHERE id=?").run(subD.decision!.captions[0]!.artifactId);
    await assert.rejects(
      edits.command(scope, subD.id, {
        action: "derive",
        commandId: "d-derive-missing-sub",
        expectedRevision: subD.revision,
        decisionRevision: subD.decision!.revision,
        plan: subD.decision!.plan,
        baseVideo: outD.ref,
      }),
      { code: "NOT_FOUND" },
    );
  });
});
