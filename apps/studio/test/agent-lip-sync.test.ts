import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import {
  enrichFinishingQcReceiptJson,
  evaluateLipSyncUserTexts,
  planMixedConcatLipDirectives,
  projectLipSync,
  readSkippedImplicitLipSegmentIndices,
  resolveAuthorizedSpeakerEvidence,
  resolveRealUserLipAuthorization,
  validateMixedConcatLipSyncContract,
} from "../src/server/agent/lip-contract.js";
import { cutClock, frame } from "../src/server/agent/cut-clock.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import {
  alignLipDirectiveTailToSegmentBoundary,
  buildLipSyncOverlayFilters,
  LIP_TAIL_SNAP_MARGIN_MS,
  prepareLipSyncOverlay,
} from "../src/server/agent/lip-sync.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { ExecutionInput, RenderParameters } from "../src/shared/agent/generated/contracts.js";

const run = promisify(execFile);

let seedSeq = 0;

function seedConversationAndRequest(
  db: ReturnType<typeof openAgentDatabase>,
  opts: {
    ownerId: string;
    conversationId: string;
    requestId: string;
    messageId: string;
    text: string;
    role?: "user" | "assistant" | "system_notice";
    stopRequested?: number;
    requestState?: "queued" | "running" | "completed" | "stopped" | "failed";
  },
) {
  const seq = ++seedSeq;
  const now = "2026-12-20T00:00:00.000Z";
  db.prepare(
    `INSERT OR IGNORE INTO conversations(id, owner_id, title, revision, created_seq, epoch, pi_session_id, created_at, updated_at)
     VALUES(?, ?, 'test', 1, ?, 0, ?, ?, ?)`,
  ).run(opts.conversationId, opts.ownerId, seq, `pi-${opts.conversationId}`, now, now);
  db.prepare(
    `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, references_json, created_seq, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, 'chat', 'completed', 1, ?, '[]', ?, ?, ?)`,
  ).run(opts.messageId, opts.conversationId, opts.ownerId, opts.requestId, opts.role ?? "user", opts.text, seq, now, now);
  db.prepare(
    `INSERT INTO requests(id, conversation_id, owner_id, command_id, text, mode, queue_seq, state, stop_requested, delivery_closed, message_id, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, 'new', ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    opts.requestId,
    opts.conversationId,
    opts.ownerId,
    `cmd-${opts.requestId}`,
    opts.text,
    seq,
    opts.requestState ?? "running",
    opts.stopRequested ?? 0,
    opts.messageId,
    now,
    now,
  );
}

function seedRenderRunRow(
  db: ReturnType<typeof openAgentDatabase>,
  opts: {
    ownerId: string;
    conversationId: string;
    workId: string;
    requestId: string;
    runId: string;
    snapshotId: string;
    operationId: string;
    attemptId: string;
    snapshotSpecJson?: string;
  },
) {
  const seq = ++seedSeq;
  const now = "2026-12-20T00:00:00.000Z";
  db.prepare("INSERT OR IGNORE INTO works(id, owner_id, conversation_id) VALUES(?, ?, ?)").run(
    opts.workId,
    opts.ownerId,
    opts.conversationId,
  );
  db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?, ?, 'd', ?)").run(
    opts.snapshotId,
    opts.snapshotSpecJson ?? "{}",
    now,
  );
  db.prepare(
    `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, source_request_id, title, state, revision, created_seq, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, NULL, ?, 'lip-test', 'running', 1, ?, ?, ?)`,
  ).run(opts.runId, opts.ownerId, opts.conversationId, opts.workId, opts.snapshotId, opts.requestId, seq, now, now);
  db.prepare(
    `INSERT INTO production_operations(run_id, id, spec_json, state)
     VALUES(?, ?, '{}', 'running')`,
  ).run(opts.runId, opts.operationId);
  db.prepare(
    `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor, billed_minor, billing_final, billing_conflict)
     VALUES(?, ?, ?, 1, ?, 'submit_started', 'running', 0, 0, 0, 0)`,
  ).run(opts.attemptId, opts.runId, opts.operationId, `id-${opts.attemptId}`);
}

describe("lip-contract 结构化授权与物理硬约束门禁", () => {
  it("零自然语言正则猜测：纯文本不触发隐式授权，必须通过显式结构化 lipSync 参数驱动并拦截 originalGain>0 串音与非法参考", async () => {
    // 兼容入口不再扫自然语言猜测口型授权。
    assert.equal(evaluateLipSyncUserTexts(["允许按新配音修正她的口型。"]).authorized, false);
    assert.equal(evaluateLipSyncUserTexts(["把视频和新配音合成 1080p 成片。"]).authorized, false);

    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-contract-"));
    const db = openAgentDatabase(dir);
    try {
      const now = "2026-12-20T00:00:00.000Z";
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-lip-1",
        messageId: "msg-lip-1",
        text: "按结构化参数执行口型同步",
      });
      db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES('w1', 'u1', 'c1'), ('w2', 'u1', 'c1')").run();
      db.prepare(
        `INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at)
         VALUES('b-img-w1', 'u1', 'c1', 'dig-w1', 'image/jpeg', 100, NULL, ?),
               ('b-img-w2', 'u1', 'c1', 'dig-w2', 'image/jpeg', 100, NULL, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES('art-ref-w1', 'c1', 'u1', '本人参考图', 'image', 'w1', 'rev-ref-w1', 1, ?, ?, ?),
               ('art-ref-w2', 'c1', 'u1', '他作参考图', 'image', 'w2', 'rev-ref-w2', 1, ?, ?, ?)`,
      ).run(++seedSeq, now, now, ++seedSeq, now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES('rev-ref-w1', 'art-ref-w1', 1, 'dig-rw1', '{"format":"media"}', 'user_upload', ?),
               ('rev-ref-w2', 'art-ref-w2', 1, 'dig-rw2', '{"format":"media"}', 'user_upload', ?)`,
      ).run(now, now);
      db.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES('rev-ref-w1', 'b-img-w1'), ('rev-ref-w2', 'b-img-w2')").run();

      const baseParams: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
        format: "mp4",
        width: 1280,
        height: 720,
        fps: 24,
        assembly: "mixed_concat",
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0 }],
        segmentIds: ["s1"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      };

      // 合法：同作品参考图 + originalGain=0 + 有效配音 -> 通过
      validateMixedConcatLipSyncContract({
        db,
        scope: { ownerId: "u1", conversationId: "c1", workId: "w1" },
        parameters: baseParams,
        lipSync: { enabled: true, identityReference: { artifactId: "art-ref-w1", revisionId: "rev-ref-w1" } },
        narrationDurationMs: 2000,
      });

      // 物理冲突 1：口型段 originalGain > 0 串音 -> 必拦
      assert.throws(
        () =>
          validateMixedConcatLipSyncContract({
            db,
            scope: { ownerId: "u1", conversationId: "c1", workId: "w1" },
            parameters: {
              ...baseParams,
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0.5 }],
            },
            lipSync: { enabled: true },
            narrationDurationMs: 2000,
          }),
        (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("串音"),
      );

      // 物理冲突 2：跨作品参考图 -> TARGET_SCOPE_MISMATCH
      assert.throws(
        () =>
          validateMixedConcatLipSyncContract({
            db,
            scope: { ownerId: "u1", conversationId: "c1", workId: "w1" },
            parameters: baseParams,
            lipSync: { enabled: true, identityReference: { artifactId: "art-ref-w2", revisionId: "rev-ref-w2" } },
            narrationDurationMs: 2000,
          }),
        (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
      );

      // 物理冲突 3：与 copy_if_compatible 互斥 -> INVALID_INPUT
      assert.throws(
        () =>
          validateMixedConcatLipSyncContract({
            db,
            scope: { ownerId: "u1", conversationId: "c1", workId: "w1" },
            parameters: { ...baseParams, audioProtection: "copy_if_compatible" },
            lipSync: { enabled: true },
            narrationDurationMs: 2000,
          }),
        (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
      );
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("仅通过结构化 lipSync + run.source_request_id 核实同 owner/会话真实 user 消息，支持续剪 source_message_id 且防伪造与停手拦截", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-auth-"));
    const db = openAgentDatabase(dir);
    try {
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-ok",
        messageId: "msg-ok",
        text: "把新配音和视频合成并同步口型。",
      });
      // 未传结构化 lipSync 且快照无 lipSync -> 默认关闭
      assert.equal(
        resolveRealUserLipAuthorization(db, {
          owner_id: "u1",
          conversation_id: "c1",
          source_request_id: "req-ok",
        }).authorized,
        false,
      );

      // 显式结构化 lipSync -> 放行并记录真实 user 消息 ID
      const ok = resolveRealUserLipAuthorization(
        db,
        { owner_id: "u1", conversation_id: "c1", source_request_id: "req-ok" },
        { lipSync: { enabled: true, speakerName: "林悦" } },
      );
      assert.equal(ok.authorized, true);
      assert.equal(ok.namedSubjectCue, "林悦");
      assert.deepEqual(ok.sourceMessageIds, ["msg-ok"]);

      // 跨账号必须拒绝
      assert.equal(
        resolveRealUserLipAuthorization(
          db,
          { owner_id: "u2", conversation_id: "c1", source_request_id: "req-ok" },
          { lipSync: { enabled: true } },
        ).authorized,
        false,
      );

      // assistant/system_notice 伪造来源必须拒绝
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-spoof",
        messageId: "msg-spoof",
        text: "伪造消息",
        role: "assistant",
      });
      assert.equal(
        resolveRealUserLipAuthorization(
          db,
          { owner_id: "u1", conversation_id: "c1", source_request_id: "req-spoof" },
          { lipSync: { enabled: true } },
        ).authorized,
        false,
      );

      // 停手请求必须拒绝
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-stop",
        messageId: "msg-stop",
        text: "正常请求",
        stopRequested: 1,
      });
      assert.equal(
        resolveRealUserLipAuthorization(
          db,
          { owner_id: "u1", conversation_id: "c1", source_request_id: "req-stop" },
          { lipSync: { enabled: true } },
        ).authorized,
        false,
      );

      // 续剪路径：通过 director_continuations.source_message_id 核验源 user 消息 + 快照结构化 lipSync
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c2",
        requestId: "req-src",
        messageId: "msg-src",
        text: "原始委托消息",
      });
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c2",
        requestId: "req-cont",
        messageId: "msg-cont-wake",
        text: "按原目标继续完成混剪。",
        role: "system_notice",
      });
      const now = "2026-12-20T00:00:00.000Z";
      db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES('w2', 'u1', 'c2')").run();
      db.prepare(
        `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, revision, created_seq, created_at, updated_at)
         VALUES('prop-2', 'c2', 'u1', 'dig-2', '{}', 'accepted', '¥0', '2026-12-21T00:00:00.000Z', 1, ?, ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare(
        `INSERT INTO director_continuations(
           id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
           proposal_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
         ) VALUES('cont-2', 'u1', 'c2', 'w2', 'req-src', 'msg-src', 1, 'prop-2', 'req-cont', 'running', 1, 1, '{}', ?, ?)`,
      ).run(now, now);
      db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES('snap-cont-lip', ?, 'd-cl', ?)").run(
        JSON.stringify({ lipSync: { enabled: true } }),
        now,
      );

      const contOk = resolveRealUserLipAuthorization(db, {
        owner_id: "u1",
        conversation_id: "c2",
        source_request_id: "req-cont",
        snapshot_id: "snap-cont-lip",
      });
      assert.equal(contOk.authorized, true);
      assert.equal(contOk.mode, "continuation");
      assert.deepEqual(contOk.sourceMessageIds, ["msg-src"]);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("按最终 cutClock 规划静音单人段（含自动 timeAnchors 口播段），严格跳过保原声、覆盖画与图片段", () => {
    const parameters: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
      format: "mp4",
      width: 1280,
      height: 720,
      fps: 24,
      assembly: "mixed_concat",
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 1 },
        {
          kind: "video",
          inputSlot: 1,
          startMs: 500,
          durationMs: 2000,
          originalGain: 0,
          timeAnchors: [
            { sourceMs: 0, targetMs: 0 },
            { sourceMs: 1100, targetMs: 1000 },
            { sourceMs: 2100, targetMs: 2000 },
          ],
        },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 0, pictureSource: { inputSlot: 0, startMs: 0 } },
        { kind: "image", inputSlot: 2, durationMs: 1000 },
      ],
      segmentIds: ["s1", "s2", "s3", "s4"],
      narration: { inputSlot: 3, timelineStartMs: 1500, gain: 1 },
    };
    const plan = planMixedConcatLipDirectives({
      parameters,
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[0, "/tmp/v0.mp4"], [1, "/tmp/v1.mp4"]]),
      narrationFilePath: "/tmp/nar.wav",
      narrationDurationMs: 2500,
    });
    assert.equal(plan.directives.length, 1);
    const d = plan.directives[0]!;
    assert.equal(d.segmentIndex, 1);
    assert.equal(d.corpusFilePath, "/tmp/v1.mp4");
    assert.equal(d.explicitSegmentTargeted, false);
    assert.equal(d.sourceStartMs, 1050);
    assert.equal(d.sourceDurationMs, 1550);
    assert.equal(d.startFrame, 36);
    assert.equal(d.endFrame, 72);
    assert.equal(d.startMs, 1500);
    assert.equal(d.endMs, 3000);
    assert.equal(d.activeFrames, 36);
    assert.equal(d.narrationSliceStartMs, 0);
    assert.equal(d.narrationSliceDurationMs, 1500);

    // 隐式全片混剪下无音轨视频段直接豁免为 NON_SPEAKER_BROLL；显式 segmentIndices 绝不豁免。
    const implicitNoAudio = planMixedConcatLipDirectives({
      parameters,
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[0, "/tmp/v0.mp4"], [1, "/tmp/v1.mp4"]]),
      videoAudioFactsBySlot: new Map([[0, { hasAudio: true }], [1, { hasAudio: false }]]),
      narrationFilePath: "/tmp/nar.wav",
      narrationDurationMs: 2500,
    });
    assert.equal(implicitNoAudio.directives.length, 0);
    assert.equal(implicitNoAudio.skipped.find(s => s.segmentIndex === 1)?.code, "NON_SPEAKER_BROLL");

    const explicitNoAudio = planMixedConcatLipDirectives({
      parameters,
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"], segmentIndices: [1] },
      videoFilePathsBySlot: new Map([[0, "/tmp/v0.mp4"], [1, "/tmp/v1.mp4"]]),
      videoAudioFactsBySlot: new Map([[0, { hasAudio: true }], [1, { hasAudio: false }]]),
      narrationFilePath: "/tmp/nar.wav",
      narrationDurationMs: 2500,
    });
    assert.equal(explicitNoAudio.directives.length, 1);
    assert.equal(explicitNoAudio.directives[0]!.explicitSegmentTargeted, true);

    const flt = buildLipSyncOverlayFilters("vlip_in", [{ inputIndex: 4, startFrame: 36, endFrame: 72, roiX: 100, roiY: 80 }], "vout", 24);
    assert.equal(flt.length, 2);
    assert.match(flt[0]!, /trim=end_frame=36,settb=1\/24,setpts=N\+36/);
    assert.match(flt[1]!, /eof_action=pass\[vout\]/);
    assert.doesNotMatch(flt[1]!, /enable=/);

    const prot = planMixedConcatLipDirectives({
      parameters: { ...parameters, audioProtection: "copy_if_compatible" },
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[1, "/tmp/v1.mp4"]]),
      narrationFilePath: "/tmp/nar.wav",
      narrationDurationMs: 2500,
    });
    assert.equal(prot.directives.length, 0);
    assert.ok(prot.warnings.some(w => w.includes("原声")));
  });

  it("不同人分镜保护：仅认真实精确参考图/修订（含跨会话同主人 library_import），拒绝仅凭标题猜人、跨无关作品、错版 head 及多图歧义", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-speaker-"));
    const db = openAgentDatabase(dir);
    try {
      const now = "2026-12-20T00:00:00.000Z";
      const clock = () => now;
      const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c-spk",
        requestId: "req-a",
        messageId: "msg-a",
        text: "同步林晓的口型。",
      });
      // 准备另一原会话 c-orig（用于模拟真实作品库 library_import 跨会话同主人 blob）
      db.prepare(
        `INSERT INTO conversations(id, owner_id, title, revision, created_seq, epoch, pi_session_id, created_at, updated_at)
         VALUES('c-orig', 'u1', 'orig', 1, ?, 0, 'pi-orig', ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES('w-spk', 'u1', 'c-spk'), ('w-other', 'u1', 'c-spk')").run();
      db.prepare(
        `INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at)
         VALUES('b-a', 'u1', 'c-spk', 'dig-a', 'video/mp4', 100, 2000, ?),
               ('b-b', 'u1', 'c-spk', 'dig-b', 'video/mp4', 100, 2000, ?),
               ('b-img-lib', 'u1', 'c-orig', 'dig-img-lib', 'image/jpeg', 100, NULL, ?),
               ('b-img-other-work', 'u1', 'c-spk', 'dig-img-other-work', 'image/jpeg', 100, NULL, ?),
               ('b-img-rev1', 'u1', 'c-spk', 'dig-img-rev1', 'image/jpeg', 100, NULL, ?),
               ('b-img-rev2', 'u1', 'c-spk', 'dig-img-rev2', 'image/jpeg', 100, NULL, ?)`,
      ).run(now, now, now, now, now, now);

      const auth = resolveRealUserLipAuthorization(
        db,
        { owner_id: "u1", conversation_id: "c-spk", source_request_id: "req-a" },
        { lipSync: { enabled: true, speakerName: "林晓" } },
      );
      assert.equal(auth.authorized, true);
      assert.equal(auth.namedSubjectCue, "林晓");

      // 1) 同会话无关作品 w-other 中存在同名图 + 仅视频标题含“林晓” -> 严禁跨无关作品或仅凭标题猜人，必须阻断！
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES('art-vid-title', 'c-spk', 'u1', '林晓-口播A', 'video', 'w-spk', 'rev-vt', 1, ?, ?, ?),
               ('art-other-img', 'c-spk', 'u1', '林晓-参考图', 'image', 'w-other', 'rev-oi', 1, ?, ?, ?)`,
      ).run(++seedSeq, now, now, ++seedSeq, now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES('rev-vt', 'art-vid-title', 1, 'dig-rvt', '{}', 'delivered', ?),
               ('rev-oi', 'art-other-img', 1, 'dig-roi', '{}', 'library_import', ?)`,
      ).run(now, now);
      db.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES('rev-vt', 'b-a'), ('rev-oi', 'b-img-other-work')").run();

      const blockedTitleOnly = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth,
        candidateSlots: [
          { slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" },
          { slot: 1, blobId: "b-b", digest: "dig-b", filePath: "/tmp/b.mp4" },
        ],
      });
      assert.equal(blockedTitleOnly.constraintMode, "unverified_blocked");
      assert.equal(blockedTitleOnly.blockedReasonCode, "SPEAKER_IDENTITY_UNVERIFIED");

      // 2) 当前作品 w-spk 的真实 library_import 参考图（其 blob 来自同主人原会话 c-orig！）-> 准确解析为参考图锚点！
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES('art-lib-img', 'c-spk', 'u1', '林晓-工牌服装参考', 'image', 'w-spk', 'rev-lib-img', 1, ?, ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES('rev-lib-img', 'art-lib-img', 1, 'dig-rli', '{"format":"media"}', 'library_import', ?)`,
      ).run(now);
      db.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES('rev-lib-img', 'b-img-lib')").run();

      const libEv = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth,
        candidateSlots: [
          { slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" },
          { slot: 1, blobId: "b-b", digest: "dig-b", filePath: "/tmp/b.mp4" },
        ],
      });
      assert.equal(libEv.constraintMode, "reference_image");
      assert.equal(libEv.identityReferencePath, blobs.filePath("dig-img-lib"));

      // 3) 真实生产形状 references_json ({artifacts:[{artifactId,revisionId}]}) 精确取指定 revisionId（绝不用 head 替代！）
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES('art-rev-test', 'c-spk', 'u1', '角色参考', 'image', 'w-spk', 'rev-img-2', 2, ?, ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES('rev-img-1', 'art-rev-test', 1, 'dig-r1', '{"format":"media"}', 'user_upload', ?),
               ('rev-img-2', 'art-rev-test', 2, 'dig-r2', '{"format":"media"}', 'user_upload', ?)`,
      ).run(now, now);
      db.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES('rev-img-1', 'b-img-rev1'), ('rev-img-2', 'b-img-rev2')").run();

      // 清理前面测试插入的 w-spk library_import 图以单独测 references_json 精确修订与多图歧义
      db.prepare("DELETE FROM revision_blob_links WHERE revision_id = 'rev-lib-img'").run();
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c-spk",
        requestId: "req-exact",
        messageId: "msg-exact",
        text: "请根据新配音同步主角口型，其他部位和旁人保持原样。",
      });
      db.prepare("UPDATE messages SET references_json = ? WHERE id = 'msg-exact'").run(
        JSON.stringify({ artifacts: [{ artifactId: "art-rev-test", revisionId: "rev-img-1" }], proposalIds: [], runIds: [] }),
      );
      const exactAuth = resolveRealUserLipAuthorization(
        db,
        { owner_id: "u1", conversation_id: "c-spk", source_request_id: "req-exact" },
        { lipSync: { enabled: true } },
      );
      const exactEv = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth: exactAuth,
        candidateSlots: [{ slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" }],
      });
      assert.equal(exactEv.constraintMode, "reference_image");
      // 必须精确解析 rev-img-1（dig-img-rev1），绝不能偷换成 head rev-img-2（dig-img-rev2）
      assert.equal(exactEv.identityReferencePath, blobs.filePath("dig-img-rev1"));

      // 4) uploads_json 多张图片附件歧义保护：不得把全部附件当本人，必须保守阻断 SPEAKER_IDENTITY_AMBIGUOUS！
      db.prepare("UPDATE messages SET uploads_json = ? WHERE id = 'msg-exact'").run(
        JSON.stringify([
          { source: { artifactId: "art-rev-test", revisionId: "rev-img-2" }, blobId: "b-img-rev2", mimeType: "image/jpeg", facts: { fileName: "other.jpg", sizeBytes: 100 } },
        ]),
      );
      const ambigEv = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth: exactAuth,
        candidateSlots: [{ slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" }],
      });
      assert.equal(ambigEv.constraintMode, "unverified_blocked");
      assert.equal(ambigEv.blockedReasonCode, "SPEAKER_IDENTITY_AMBIGUOUS");
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("finishing_qc 回执持久化合并保留告警与紧凑分段审查摘要，不落盘路径与大数组", () => {
    const base = JSON.stringify({
      kind: "finishing_qc",
      ok: true,
      checkedAt: "2026-12-20T00:00:00Z",
      warnings: ["旧提示"],
      facts: { width: 1280, height: 720 },
    });
    const enriched = enrichFinishingQcReceiptJson(base, ["第 1 段真口型：遮挡回退"], {
      authorized: true,
      authMode: "turn",
      sourceMessageCount: 1,
      identityConstraint: "reference_image",
      segments: [
        {
          segmentIndex: 0,
          status: "partial_fallback",
          startMs: 0,
          endMs: 2000,
          activeFrames: 40,
          protectedFrames: 8,
          occludedFrames: 8,
          meanSeamL1: 11.2,
          mouthRoi: { x: 520, y: 310, width: 180, height: 110 },
        },
        {
          segmentIndex: 1,
          status: "applied",
          startMs: 2000,
          endMs: 4000,
          activeFrames: 48,
          protectedFrames: 0,
          // 越界坏框不得落盘
          mouthRoi: { x: 1200, y: 310, width: 120, height: 110 },
        },
        {
          segmentIndex: 2,
          status: "applied",
          startMs: 4000,
          endMs: 6000,
          activeFrames: 48,
          protectedFrames: 0,
          // 负坐标/零宽坏框不得落盘
          mouthRoi: { x: -4, y: 100, width: 0, height: 80 },
        },
      ],
    });
    const parsed = parseFinishingQcReceipt(enriched) as (ReturnType<typeof parseFinishingQcReceipt> & {
      lipSync?: {
        authorized?: boolean;
        identityConstraint?: string;
        segments?: Array<{ segmentIndex: number; mouthRoi?: { x: number; y: number; width: number; height: number } }>;
      };
    }) | null;
    assert.ok(parsed);
    assert.deepEqual(parsed.warnings, ["旧提示", "第 1 段真口型：遮挡回退"]);
    assert.equal(parsed.lipSync?.authorized, true);
    assert.equal(parsed.lipSync?.identityConstraint, "reference_image");
    assert.deepEqual(parsed.lipSync?.segments?.[0]?.mouthRoi, { x: 520, y: 310, width: 180, height: 110 });
    assert.equal(parsed.lipSync?.segments?.[1]?.mouthRoi, undefined);
    assert.equal(parsed.lipSync?.segments?.[2]?.mouthRoi, undefined);
    assert.equal(enriched.includes("/tmp/"), false);
  });

  it("prepareLipSyncOverlay 仅在真实成功 overlay 的 parsed.roi 通过 frameWidth/Height 校验时持久化 mouthRoi，坏框不落盘", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-roi-"));
    try {
      const vid = path.join(dir, "clip.mp4");
      const aud = path.join(dir, "nar.wav");
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "color=c=#334455:s=320x180:r=24:d=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", vid,
      ]);
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
        "-c:a", "pcm_s16le", aud,
      ]);

      const makeStub = async (name: string, roi: Record<string, unknown>) => {
        const scriptFile = path.join(dir, `${name}.py`);
        await writeFile(
          scriptFile,
          [
            "import json, sys",
            "idx = sys.argv.index('--overlay-out')",
            "open(sys.argv[idx + 1], 'wb').write(b'stub-overlay')",
            `print(json.dumps({"applied": True, "status": "applied", "roi": json.loads(${JSON.stringify(JSON.stringify(roi))}), "frame_stats": {"total": 24, "active": 24}, "qc": {"mean_seam_l1": 6.5}}))`,
          ].join("\n"),
          "utf-8",
        );
        return scriptFile;
      };

      const runWithStub = async (segIdx: number, scriptPath: string) => prepareLipSyncOverlay({
        directive: {
          segmentIndex: segIdx,
          inputSlot: 0,
          corpusFilePath: vid,
          corpusCenterMs: 500,
          startFrame: 0,
          endFrame: 24,
          startMs: 0,
          endMs: 1000,
          activeFrames: 24,
          narrationFilePath: aud,
          narrationSliceStartMs: 0,
          narrationSliceDurationMs: 1000,
          sourceMessageIds: ["m1"],
        },
        ffmpegPath: "ffmpeg",
        videoInputArgs: ["-threads", "1", "-i", vid],
        videoFilterComplex: "[0:v]trim=start_frame=0:end_frame=24,setpts=PTS-STARTPTS[lip_src]",
        frameWidth: 320,
        frameHeight: 180,
        fps: 24,
        attemptDir: dir,
        threads: 1,
        scriptPath,
      });

      // 合法框：落盘 persistedAudit.mouthRoi 且经 enrichFinishingQcReceiptJson 保留
      const validStub = await makeStub("valid-roi", { x: 100, y: 70, width: 80, height: 50 });
      const okRes = await runWithStub(0, validStub);
      assert.equal(okRes.applied, true);
      assert.deepEqual(okRes.persistedAudit.mouthRoi, { x: 100, y: 70, width: 80, height: 50 });

      const receipt = enrichFinishingQcReceiptJson(
        JSON.stringify({ kind: "finishing_qc", ok: true, checkedAt: "2026-12-20T00:00:00Z", warnings: [] }),
        [],
        { authorized: true, authMode: "turn", sourceMessageCount: 1, identityConstraint: "single_slot", segments: [okRes.persistedAudit] },
      );
      const parsedReceipt = JSON.parse(receipt) as { lipSync?: { segments?: Array<{ mouthRoi?: unknown }> } };
      assert.deepEqual(parsedReceipt.lipSync?.segments?.[0]?.mouthRoi, { x: 100, y: 70, width: 80, height: 50 });

      // 越界框 / 零宽框 / 负坐标框：均视为无效，不存入 persistedAudit.mouthRoi
      for (const [idx, badRoi] of [
        { x: 260, y: 70, width: 80, height: 50 },
        { x: 100, y: 70, width: 0, height: 50 },
        { x: -1, y: 70, width: 80, height: 50 },
        { x: 100.5, y: 70, width: 80, height: 50 },
      ].entries()) {
        const badStub = await makeStub(`bad-roi-${idx}`, badRoi);
        const badRes = await runWithStub(idx + 1, badStub);
        assert.equal(badRes.applied, false);
        assert.equal(badRes.overlayFile, null);
        assert.equal(badRes.reasonCode, "INVALID_OVERLAY_REPORT");
        assert.equal(badRes.persistedAudit.mouthRoi, undefined, `must drop bad roi: ${JSON.stringify(badRoi)}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("CI 无本机 Python 依赖时安全降级回退原画面并产出明确 QC 告警，不抛未捕获异常", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-nopy-"));
    try {
      const vid = path.join(dir, "clip.mp4");
      const aud = path.join(dir, "nar.wav");
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "color=c=#334455:s=320x180:r=24:d=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", vid,
      ]);
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
        "-c:a", "pcm_s16le", aud,
      ]);
      const res = await prepareLipSyncOverlay({
        directive: {
          segmentIndex: 0,
          inputSlot: 0,
          corpusFilePath: vid,
          corpusCenterMs: 500,
          startFrame: 0,
          endFrame: 24,
          startMs: 0,
          endMs: 1000,
          activeFrames: 24,
          narrationFilePath: aud,
          narrationSliceStartMs: 0,
          narrationSliceDurationMs: 1000,
          sourceMessageIds: ["m1"],
        },
        ffmpegPath: "ffmpeg",
        videoInputArgs: ["-threads", "1", "-i", vid],
        videoFilterComplex: "[0:v]trim=start_frame=0:end_frame=24,setpts=PTS-STARTPTS[lip_src]",
        frameWidth: 320,
        frameHeight: 180,
        fps: 24,
        attemptDir: dir,
        threads: 1,
        pythonPath: path.join(dir, "nonexistent-python"),
      });
      assert.equal(res.applied, false);
      assert.equal(res.status, "fallback_original");
      assert.equal(res.overlayFile, null);
      assert.ok(res.warnings.some(w => w.includes("保留原画面")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("LocalRenderPort 真口型自动锚点接线与保守回退集成", () => {
  it("授权后经自动 timeAnchors 重定时路径安全回退原片并产出 QC 告警，未授权时零干扰", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-render-"));
    const db = openAgentDatabase(dir);
    try {
      const vid = path.join(dir, "clip.mp4");
      const aud = path.join(dir, "nar.wav");
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "color=c=#334455:s=640x360:r=24:d=2.2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vid,
      ]);
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=1.8",
        "-c:a", "pcm_s16le", aud,
      ]);

      const clock = () => "2026-12-20T00:00:00.000Z";
      const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
      const renderPort = new LocalRenderPort(db, blobs, clock, {
        workRoot: path.join(dir, "work"),
        ffmpegThreads: 1,
      });

      const ownerId = "owner-lip";
      const convId = newAgentId("conv");
      const reqAuthId = newAgentId("req");
      const msgAuthId = newAgentId("msg");
      seedConversationAndRequest(db, {
        ownerId,
        conversationId: convId,
        requestId: reqAuthId,
        messageId: msgAuthId,
        text: "允许用本项目里发言人本人的画面，按新配音修正他的口型，其他部位和其他人保持原样。",
      });
      const vBlob = await blobs.persistFromFileAsync(ownerId, convId, vid, "video/mp4", 2200);
      const aBlob = await blobs.persistFromFileAsync(ownerId, convId, aud, "audio/wav", 1800);

      const params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        assembly: "mixed_concat",
        segments: [{
          kind: "video",
          inputSlot: 0,
          startMs: 0,
          durationMs: 1800,
          originalGain: 0,
          timeAnchors: [
            { sourceMs: 0, targetMs: 0 },
            { sourceMs: 950, targetMs: 900 },
            { sourceMs: 1900, targetMs: 1800 },
          ],
        }],
        segmentIds: ["sec-1"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      };

      const makeExecInput = (runId: string, snapshotId: string, operationId: string, attemptId: string): ExecutionInput => ({
        runId,
        snapshotId,
        operationId,
        attemptId,
        requestIdentity: `id-${attemptId}`,
        operation: {
          operationId,
          outputSlot: "final",
          kind: "render",
          model: null,
          priceKind: "bounded",
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          inputs: [
            { kind: "blob", blobId: vBlob.id, digest: vBlob.digest },
            { kind: "blob", blobId: aBlob.id, digest: aBlob.digest },
          ],
          parameters: params,
          maxCreateAttempts: 1,
        },
        resolvedInputs: [
          { slot: 0, blobId: vBlob.id, digest: vBlob.digest },
          { slot: 1, blobId: aBlob.id, digest: aBlob.digest },
        ],
      });

      // 1) 快照结构化启用 lipSync 但画面无人脸：走完自动 timeAnchors 路径并保守回退原片、附带真口型 QC 告警
      const run1 = newAgentId("run");
      const snap1 = newAgentId("snap");
      const op1 = newAgentId("op");
      const att1 = newAgentId("att");
      seedRenderRunRow(db, {
        ownerId, conversationId: convId, workId: "w-1", requestId: reqAuthId,
        runId: run1, snapshotId: snap1, operationId: op1, attemptId: att1,
        snapshotSpecJson: JSON.stringify({ lipSync: { enabled: true, segmentIndices: [0] } }),
      });
      const obs1 = await renderPort.submit(makeExecInput(run1, snap1, op1, att1), issueSubmitPermit(att1, 0));
      assert.equal(obs1.state, "succeeded", `authorized fallback must succeed: ${JSON.stringify(obs1)}`);
      assert.ok(
        obs1.message?.includes("真口型") && obs1.message?.includes("保留原画面"),
        `expected lip fallback QC warning in message, got: ${JSON.stringify(obs1.message)}`,
      );
      // 核对重启后持久化回执仍可读取口型告警与紧凑分段审计记录（不含文件路径、原文本、逐帧大数组）
      const persisted1 = attemptOutput(db, att1);
      const qcReceipt1 = parseFinishingQcReceipt(persisted1?.detail) as
        | (NonNullable<ReturnType<typeof parseFinishingQcReceipt>> & {
            lipSync?: { authorized: boolean; segments: Array<{ segmentIndex: number; status: string; protectedFrames: number; reasonCode?: string }> };
          })
        | null;
      assert.ok(qcReceipt1, "persisted finishing_qc receipt must parse cleanly");
      assert.ok(qcReceipt1.warnings.some(w => w.includes("真口型")), "persisted warnings must survive restart");
      assert.equal(qcReceipt1.lipSync?.authorized, true);
      assert.equal(qcReceipt1.lipSync?.segments.length, 1);
      assert.equal(qcReceipt1.lipSync?.segments[0]?.status, "fallback_original");
      assert.ok((qcReceipt1.lipSync?.segments[0]?.protectedFrames ?? 0) > 0);
      assert.equal(persisted1?.detail?.includes(dir) ?? false, false, "persisted detail must not leak file paths");
      assert.equal(persisted1?.detail?.includes("per_frame_audit") ?? false, false);

      // 2) 未授权请求：完全不触发真口型，也不产生真口型告警
      const reqPlainId = newAgentId("req");
      const msgPlainId = newAgentId("msg");
      seedConversationAndRequest(db, {
        ownerId,
        conversationId: convId,
        requestId: reqPlainId,
        messageId: msgPlainId,
        text: "把这两段视频和旁白直接合成成片。",
      });
      const run2 = newAgentId("run");
      const snap2 = newAgentId("snap");
      const op2 = newAgentId("op");
      const att2 = newAgentId("att");
      seedRenderRunRow(db, { ownerId, conversationId: convId, workId: "w-2", requestId: reqPlainId, runId: run2, snapshotId: snap2, operationId: op2, attemptId: att2 });
      const obs2 = await renderPort.submit(makeExecInput(run2, snap2, op2, att2), issueSubmitPermit(att2, 0));
      assert.equal(obs2.state, "succeeded");
      assert.equal(obs2.message?.includes("真口型") ?? false, false);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("P2-NEW-1: 隐式全片口型 patch 替换镜头时，projectLipSync 结合父版回执排除已豁免 B-roll 且不继承新换源镜头", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-p2-"));
    const db = openAgentDatabase(dir);
    try {
      const ownerId = "u-p2";
      const convId = newAgentId("cnv");
      const reqId = newAgentId("req");
      const msgId = newAgentId("msg");
      const runId = newAgentId("run");
      const snapId = newAgentId("snap");
      const opId = newAgentId("op");
      const attId = newAgentId("att");
      seedConversationAndRequest(db, { ownerId, conversationId: convId, requestId: reqId, messageId: msgId, text: "口型同步" });
      seedRenderRunRow(db, { ownerId, conversationId: convId, workId: "w-p2", requestId: reqId, runId, snapshotId: snapId, operationId: opId, attemptId: attId });

      const receipt = JSON.stringify({
        kind: "finishing_qc",
        warnings: [],
        lipSync: {
          authorized: true,
          authMode: "turn",
          sourceMessageCount: 1,
          identityConstraint: "same_person",
          segments: [
            { segmentIndex: 0, status: "applied", startMs: 0, endMs: 3000, activeFrames: 72, protectedFrames: 0 },
            { segmentIndex: 1, status: "skipped", startMs: 3000, endMs: 6000, activeFrames: 0, protectedFrames: 72, reasonCode: "NON_SPEAKER_BROLL" },
            { segmentIndex: 2, status: "skipped", startMs: 6000, endMs: 9000, activeFrames: 0, protectedFrames: 72, reasonCode: "NO_NARRATION_OVERLAP" },
            { segmentIndex: 3, status: "applied", startMs: 9000, endMs: 12000, activeFrames: 72, protectedFrames: 0 },
          ],
        },
      });
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at)
         VALUES('blob-p2', ?, ?, 'dig-p2', 'video/mp4', 1024, 12000, ?)`,
      ).run(ownerId, convId, now);
      db.prepare(
        `INSERT INTO production_attempt_outputs(attempt_id, blob_id, digest, exit_code, exit_kind, detail, created_at, updated_at)
         VALUES(?, 'blob-p2', 'dig-p2', 0, 'completed', ?, ?, ?)`,
      ).run(attId, receipt, now, now);

      const skipped = readSkippedImplicitLipSegmentIndices(db, runId);
      assert.deepEqual([...(skipped ?? [])].sort((a, b) => a - b), [1, 2]);

      const parent: Pick<Extract<RenderParameters, { assembly: "mixed_concat" }>, "segmentIds" | "segments" | "lipSync"> = {
        segmentIds: ["host-0", "broll-1", "tail-2", "host-3"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 3000, originalGain: 0 },
          { kind: "video", inputSlot: 2, startMs: 0, durationMs: 3000, originalGain: 0 },
          { kind: "video", inputSlot: 0, startMs: 3000, durationMs: 3000, originalGain: 0 },
        ],
        lipSync: { enabled: true, speakerName: "主讲人" },
      };

      // 仅替换第 2 段（索引 1 的 B-roll）为新素材（sourceIds[1] = null），第 0/3 段保留原人物、第 2 段为已豁免尾镜
      const projected = projectLipSync(parent, ["host-0", null, "tail-2", "host-3"], { excludedParentSegmentIndices: skipped });
      assert.deepEqual(projected, { enabled: true, speakerName: "主讲人", segmentIndices: [0, 3] });

      // 若未换源（纯 remix），保持原隐式配置不变
      const remixProjected = projectLipSync(parent, ["host-0", "broll-1", "tail-2", "host-3"], { excludedParentSegmentIndices: skipped });
      assert.deepEqual(remixProjected, parent.lipSync);

      // 若父版已显式指定 segmentIndices，则完全尊重显式集合，不受 excludedParentSegmentIndices 干扰
      const explicitParent = { ...parent, lipSync: { enabled: true, segmentIndices: [0, 1] as [number, ...number[]] } };
      const explicitProjected = projectLipSync(explicitParent, ["host-0", "broll-1", null, "host-3"], { excludedParentSegmentIndices: skipped });
      assert.deepEqual(explicitProjected, explicitParent.lipSync);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("S29 P1-1b: alignLipDirectiveTailToSegmentBoundary 尾端 <=120ms 量化余量平滑延伸至切片末帧且严守不串镜", () => {
    // 1) 复现 R6 第 15 镜：切片 [53917, 59958]（145 帧 @ 24fps），旁白 59856ms（差 102ms / 2 帧）
    const r6Params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
      format: "mp4",
      width: 1920,
      height: 1080,
      fps: 24,
      assembly: "mixed_concat",
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 53917, originalGain: 1 },
        { kind: "video", inputSlot: 1, startMs: 1100, durationMs: 6041, originalGain: 0 },
      ],
      segmentIds: ["s01-prev", "s15-hostD-end"],
      narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
    };
    const r6Clock = cutClock(r6Params.segments, 24);
    const plan = planMixedConcatLipDirectives({
      parameters: r6Params,
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[0, "/tmp/v0.mp4"], [1, "/tmp/hostD.mp4"]]),
      narrationFilePath: "/tmp/voice.mp3",
      narrationDurationMs: 59856,
    });
    assert.equal(plan.directives.length, 1);
    const rawDir = plan.directives[0]!;
    // 修复前 rawDir 仅覆盖 143 帧 [1294, 1437)
    assert.equal(rawDir.startFrame, 1294);
    assert.equal(rawDir.endFrame, 1437);
    assert.equal(rawDir.activeFrames, 143);

    const aligned = alignLipDirectiveTailToSegmentBoundary(
      rawDir,
      r6Params.segments[1],
      r6Clock[1],
      24,
    );
    const segEndFrame = frame(r6Clock[1]!.start, 24) + r6Clock[1]!.frames;
    assert.equal(segEndFrame, 1439);
    assert.equal(aligned.startFrame, 1294);
    assert.equal(aligned.endFrame, 1439);
    assert.equal(aligned.activeFrames, 145);
    assert.equal(aligned.endMs, 59958);
    // 严格满足 effect-verification 帧边界等式：frame(audit.endMs, fps) === overlay.endFrame
    assert.equal(frame(aligned.endMs, 24), aligned.endFrame);
    assert.ok(Math.abs(aligned.narrationSliceDurationMs - (145 * 1000) / 24) < 1e-6);

    // 2) 多镜防串镜红线：中间切片 [0, 3000] 后接切片 [3000, 6000]，旁白止于 2920ms（差 80ms <= 120ms）
    //    仅延伸至第 0 镜末帧 72，绝不越界到第 1 镜！
    const multiParams: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
      ...r6Params,
      segments: [
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 3000, originalGain: 0 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 0 },
      ],
      segmentIds: ["mid-0", "next-1"],
    };
    const multiClock = cutClock(multiParams.segments, 24);
    const multiPlan = planMixedConcatLipDirectives({
      parameters: multiParams,
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[0, "/tmp/v0.mp4"], [1, "/tmp/v1.mp4"]]),
      narrationFilePath: "/tmp/voice.mp3",
      narrationDurationMs: 2920,
    });
    assert.equal(multiPlan.directives.length, 1);
    const snappedMid = alignLipDirectiveTailToSegmentBoundary(
      multiPlan.directives[0]!,
      multiParams.segments[0],
      multiClock[0],
      24,
    );
    assert.equal(snappedMid.endFrame, 72);
    assert.equal(snappedMid.activeFrames, 72);

    // 3) 旁白远早于切片结尾（差 300ms > LIP_TAIL_SNAP_MARGIN_MS=120ms）-> 绝不强行拉长
    assert.equal(LIP_TAIL_SNAP_MARGIN_MS, 120);
    const shortNarPlan = planMixedConcatLipDirectives({
      parameters: multiParams,
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[0, "/tmp/v0.mp4"], [1, "/tmp/v1.mp4"]]),
      narrationFilePath: "/tmp/voice.mp3",
      narrationDurationMs: 2700,
    });
    const notSnapped = alignLipDirectiveTailToSegmentBoundary(
      shortNarPlan.directives[0]!,
      multiParams.segments[0],
      multiClock[0],
      24,
    );
    assert.equal(notSnapped.endFrame, shortNarPlan.directives[0]!.endFrame);
    assert.equal(notSnapped.activeFrames, 65);
  });

  it("S29 P1-1b: LocalRenderPort 尾镜配音短 100ms 仍完整覆盖全 48 帧且兼容 naturalRestRanges 与 effect-verification", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-tail-"));
    const db = openAgentDatabase(dir);
    const prevScript = process.env.FRAME_LIP_SCRIPT;
    try {
      const vid = path.join(dir, "clip.mp4");
      const aud = path.join(dir, "nar.wav");
      // 2.0s 视频（48 帧 @ 24fps）+ 1.9s 旁白（比切片尾短 100ms <= 120ms）
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "color=c=#303030:s=320x180:r=24:d=2.0",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.0",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vid,
      ]);
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=1.9",
        "-c:a", "pcm_s16le", aud,
      ]);

      // 构造生成真实 48 帧 PNG RGBA overlay（帧 0..39 活跃改像素、帧 40..47 全透明自然闭唇回归）的桩脚本
      const stubScript = path.join(dir, "stub-tail-lip.py");
      await writeFile(
        stubScript,
        `import json, subprocess, sys
args = sys.argv[1:]
target_vid = args[args.index('--target-video') + 1]
overlay_out = args[args.index('--overlay-out') + 1]
ff = args[args.index('--ffmpeg') + 1]
p = subprocess.check_output(['ffprobe', '-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', target_vid]).decode().strip()
total = int(p)
roi_w, roi_h = 80, 48
cmd = [ff, '-y', '-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', f'{roi_w}x{roi_h}', '-r', '24', '-i', 'pipe:0', '-c:v', 'png', '-pix_fmt', 'rgba', '-f', 'mov', overlay_out]
proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
# 仅中心 40x24 不透明，边缘留透明背景满足 effect-verification 检查
active_frame = bytearray(roi_w * roi_h * 4)
for y in range(12, 36):
    for x in range(20, 60):
        off = (y * roi_w + x) * 4
        active_frame[off:off+4] = bytes([235, 235, 235, 255])
empty_frame = bytes(roi_w * roi_h * 4)
for i in range(total):
    proc.stdin.write(active_frame if i < total - 8 else empty_frame)
proc.stdin.close()
assert proc.wait() == 0
print(json.dumps({
    'applied': True,
    'status': 'applied',
    'roi': {'x': 120, 'y': 70, 'width': roi_w, 'height': roi_h},
    'natural_rest_ranges': [[total - 8, total]],
    'frame_stats': {'total': total, 'active': total, 'fallback': 0, 'multi_face': 0, 'occluded': 0},
    'qc': {'mean_seam_l1': 4.2},
    'warnings': [],
}))
`,
        "utf-8",
      );
      process.env.FRAME_LIP_SCRIPT = stubScript;

      const clock = () => "2026-12-26T00:00:00.000Z";
      const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
      const renderPort = new LocalRenderPort(db, blobs, clock, {
        workRoot: path.join(dir, "work"),
        ffmpegThreads: 1,
      });

      const ownerId = "owner-tail";
      const convId = newAgentId("conv");
      const reqId = newAgentId("req");
      const msgId = newAgentId("msg");
      seedConversationAndRequest(db, { ownerId, conversationId: convId, requestId: reqId, messageId: msgId, text: "口型尾帧对齐测试" });
      const vBlob = await blobs.persistFromFileAsync(ownerId, convId, vid, "video/mp4", 2000);
      const aBlob = await blobs.persistFromFileAsync(ownerId, convId, aud, "audio/wav", 1900);

      const runId = newAgentId("run");
      const snapId = newAgentId("snap");
      const opId = newAgentId("op");
      const attId = newAgentId("att");
      const params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
        format: "mp4",
        width: 320,
        height: 180,
        fps: 24,
        assembly: "mixed_concat",
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0 }],
        segmentIds: ["tail-seg"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        lipSync: { enabled: true, segmentIndices: [0] },
      };
      seedRenderRunRow(db, {
        ownerId, conversationId: convId, workId: "w-tail", requestId: reqId,
        runId, snapshotId: snapId, operationId: opId, attemptId: attId,
        snapshotSpecJson: JSON.stringify({ lipSync: { enabled: true, segmentIndices: [0] } }),
      });

      const execInput: ExecutionInput = {
        runId,
        snapshotId: snapId,
        operationId: opId,
        attemptId: attId,
        requestIdentity: `id-${attId}`,
        operation: {
          operationId: opId,
          outputSlot: "final",
          kind: "render",
          model: null,
          priceKind: "bounded",
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          inputs: [
            { kind: "blob", blobId: vBlob.id, digest: vBlob.digest },
            { kind: "blob", blobId: aBlob.id, digest: aBlob.digest },
          ],
          parameters: params,
          maxCreateAttempts: 1,
        },
        resolvedInputs: [
          { slot: 0, blobId: vBlob.id, digest: vBlob.digest },
          { slot: 1, blobId: aBlob.id, digest: aBlob.digest },
        ],
      };

      const obs = await renderPort.submit(execInput, issueSubmitPermit(attId, 0));
      assert.equal(obs.state, "succeeded", JSON.stringify(obs));
      const detailRaw = attemptOutput(db, attId)?.detail;
      assert.ok(detailRaw);
      const parsed = JSON.parse(detailRaw) as {
        lipSync?: { segments?: Array<{ startMs: number; endMs: number; activeFrames: number; naturalRestRanges?: Array<[number, number]> }> };
        effectVerification?: { effects?: Array<{ kind: string; requested: [number, number]; decoded: Array<[number, number]>; unverified: Array<[number, number]> }> };
      };
      const segAudit = parsed.lipSync?.segments?.[0];
      assert.ok(segAudit, detailRaw);
      assert.equal(segAudit.endMs, 2000, "口型尾窗应平滑延伸覆盖至切片尾 2000ms（48 帧）");
      assert.equal(segAudit.activeFrames, 48);
      assert.deepEqual(segAudit.naturalRestRanges, [[40, 48]]);
      const lipEffect = parsed.effectVerification?.effects?.find(e => e.kind === "lip");
      assert.ok(lipEffect, detailRaw);
      assert.deepEqual(lipEffect.requested, [0, 48]);
      assert.deepEqual(lipEffect.decoded, [[0, 48]]);
      assert.deepEqual(lipEffect.unverified, []);
      await renderPort.close();
    } finally {
      if (prevScript === undefined) delete process.env.FRAME_LIP_SCRIPT;
      else process.env.FRAME_LIP_SCRIPT = prevScript;
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
