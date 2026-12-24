import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  findDeliveryQcContinuationForRun, readDeliveryReview, reconcileDirectorContinuations,
} from "../src/server/agent/director/continuation.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const now = "2026-10-28T00:00:00.000Z";
const ownerId = "owner";

for (const order of ["先出片", "先报错", "旧记录恢复", "受理后停手"] as const) {
  test(`后台局改已受理后模型异常，${order}，重复恢复不重做`, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-qc-recovery-"));
    const runtime = await buildLocalRuntime(dir);
    t.after(async () => {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    });
    const db = runtime.database;
    const worker = runtime.worker!;
    const conversationId = runtime.service.createConversation(ownerId, { commandId: "create", title: "交付" }).conversation.id;
    const workId = createWork(db, now, { ownerId, conversationId }, "短片").id;
    const file = path.join(dir, "raw.mp4");
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file]);
    const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, conversationId, file, "video/mp4", 4000);
    db.prepare(`INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
      VALUES('art-raw',?,?,'raw.mp4','video','rev-raw',1,1,?,?)`).run(conversationId, ownerId, now, now);
    db.prepare(`INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at)
      VALUES('rev-raw','art-raw',1,'user_upload',?,?,?)`).run(blob.digest, JSON.stringify({
      format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: 4000, width: 320, height: 180, hasAudio: false,
    }), now);
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-raw',?)").run(blob.id);
    const idle = async () => {
      const busy = db.prepare("SELECT 1 FROM requests WHERE state IN ('running','queued')");
      const until = Date.now() + 15_000;
      while (busy.get() && Date.now() < until) await sleep(20);
      assert.equal(busy.get(), undefined, "请求应结束");
    };
    const cut = () => db.prepare(`SELECT r.artifact_id AS artifactId, r.id AS revisionId, r.run_id AS runId
      FROM artifact_revisions r WHERE r.run_id IS NOT NULL ORDER BY r.revision_number DESC LIMIT 1`).get() as {
        artifactId: string; revisionId: string; runId: string;
      };
    const inspected: string[] = [];
    const readCut = () => {
      const { artifactId, revisionId } = cut();
      return fauxAssistantMessage([fauxToolCall("read_artifact", { artifactId, revisionId, frameTimesMs: [2000] })]);
    };
    const recordImages = (ctx: TranscriptContext) => {
      const last = ctx.messages.filter(m => m.role === "toolResult").at(-1);
      if (last?.toolName === "read_artifact" && !last.isError && last.content.some(block => block.type === "image")) {
        inspected.push(cut().revisionId);
      }
    };
    let stateAtFailure: unknown;
    let patchRequestId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct", workId, autoQc: true,
        clips: [{ source: { artifactId: "art-raw", revisionId: "rev-raw" }, startMs: 0, endMs: 4000 }],
      })]),
      () => fauxAssistantMessage("已提交。"),
      readCut,
      ctx => {
        recordImages(ctx);
        const { runId, revisionId } = cut();
        return fauxAssistantMessage([fauxToolCall("edit_video", {
          action: "patch", runId, baseRevisionId: revisionId, autoQc: true,
          segmentTransforms: [{ shotIndex: 1, flipHorizontal: true }],
        })]);
      },
      async ctx => {
        const last = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        const child = db.prepare("SELECT source_request_id FROM production_runs WHERE remix_of_run_id=? AND state='queued'")
          .pluck().get(cut().runId);
        if (last.toolName === "edit_video" && !last.isError && typeof child === "string") {
          patchRequestId = child;
        }
        if (order === "先出片") await worker.pollOnce();
        stateAtFailure = db.prepare("SELECT state FROM production_runs WHERE source_request_id=?").pluck().get(patchRequestId);
        if (order === "受理后停手") runtime.service.stopRequest(ownerId, patchRequestId, { commandId: "stop" });
        throw new Error("模拟局改受理后的模型异常");
      },
      readCut,
      ctx => {
        recordImages(ctx);
        return fauxAssistantMessage("已复查。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conversationId, {
      commandId: "cut", text: "剪辑和局部修复全权交给你，核对画面后直接交付完整成片。", mode: "new",
      target: null, skillId: null, proposalRef: null, steerRequestId: null, mediaOutboundPolicy: "allow_bound_model",
    });
    await idle();
    await worker.pollOnce();
    await idle();
    assert.ok(patchRequestId, "模型异常发生前服务端必须已受理局改");
    assert.equal(stateAtFailure, order === "先出片" ? "succeeded" : "queued");
    const stopped = order === "受理后停手";
    assert.equal(db.prepare("SELECT state FROM requests WHERE id=?").pluck().get(patchRequestId), stopped ? "stopped" : "failed");
    const reconcile = () => reconcileDirectorContinuations(db, () => now);
    if (order === "旧记录恢复") {
      // 用已受理的真实运行还原上版的异常快照。接续可恢复，失败的请求本身不得重放。
      db.prepare(`UPDATE production_attempt_outputs SET detail = json_set(detail,
        '$.localQcContinuation.state', 'failed', '$.localQcContinuation.cancel_reason', 'turn_failed')
        WHERE json_extract(detail, '$.localQcContinuation.continuation_request_id') = ?`).run(patchRequestId);
      assert.equal(findDeliveryQcContinuationForRun(db, cut().runId, true)?.state, "failed");
    }
    assert.deepEqual(reconcile(), []);
    if (order !== "先出片") {
      const restored = findDeliveryQcContinuationForRun(db, cut().runId, true)!;
      assert.equal(restored.state, stopped ? "cancelled" : "waiting_for_run");
      assert.deepEqual(reconcile(), []);
    }
    await worker.pollOnce();
    await idle();
    assert.deepEqual(reconcile(), []);
    await worker.pollOnce();
    assert.deepEqual(reconcile(), []);
    const revisions = db.prepare("SELECT output_revision_id FROM production_operations WHERE state='succeeded' ORDER BY rowid")
      .pluck().all() as string[];
    assert.equal(revisions.length, 2);
    assert.equal(db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 2);
    assert.equal(db.prepare("SELECT count(*) FROM production_attempts").pluck().get(), 2);
    assert.equal(findDeliveryQcContinuationForRun(db, cut().runId, true)?.state, stopped ? "cancelled" : "completed");
    assert.deepEqual(inspected, stopped ? revisions.slice(0, 1) : revisions);
    assert.equal(db.prepare("SELECT count(*) FROM requests").pluck().get(), stopped ? 2 : 3);
    if (!stopped) assert.equal(readDeliveryReview(db, cut().runId)?.status, "verified_with_frames");
  });
}
