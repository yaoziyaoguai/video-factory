import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { inspectShotCandidates } from "../src/server/agent/director/shot-selection.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { MediaContent, MediaOutboundPolicy } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const NOW = "2026-12-21T13:17:00.000Z";
const OWNER = "owner-s23a";

async function makeSilentColorBoxMp4(
  filePath: string,
  color: string,
  boxColor: string,
  direction: "lr" | "rl",
): Promise<Buffer> {
  const xExpr = direction === "lr" ? "t*80" : "240-t*80";
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi",
    "-i", `color=c=${color}:s=320x180:d=3:r=15`,
    "-vf", `drawbox=x='${xExpr}':y=60:w=60:h=60:color=${boxColor}:t=fill`,
    "-an",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    filePath,
  ]);
  return readFile(filePath);
}

test("阶段 1 确定性上传视觉授权：默认 allow_bound_model 无需暗号直接抽帧落收据，local_only、未勾选 library_import 与跨作品严禁外发", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s23a-upload-auth-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "上传确定性授权" }).conversation.id;
  const otherConvId = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "另一会话" }).conversation.id;
  const work = createWork(db, NOW, { ownerId: OWNER, conversationId: convId }, "主作品");
  const otherWork = createWork(db, NOW, { ownerId: OWNER, conversationId: convId }, "异作品");

  const coldBytes = await makeSilentColorBoxMp4(path.join(dir, "cold.mp4"), "#1e3a8a", "#38bdf8", "lr");
  const warmBytes = await makeSilentColorBoxMp4(path.join(dir, "warm.mp4"), "#9a3412", "#facc15", "rl");
  const libBytes = await makeSilentColorBoxMp4(path.join(dir, "library.mp4"), "#4c1d95", "#e879f9", "rl");

  const seedVideo = (
    title: string,
    bytes: Buffer,
    originKind: "user_upload" | "library_import" | "production_output",
    opts?: { conversationId?: string; workId?: string | null },
  ) => {
    const cid = opts?.conversationId ?? convId;
    const wid = opts?.workId === undefined ? work.id : opts.workId;
    const blob = blobs.persist(OWNER, cid, bytes, "video/mp4", 3000);
    const artifactId = newAgentId("art");
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'video', ?, NULL, 0, ?, ?, ?)`,
    ).run(artifactId, cid, OWNER, title, wid, nextSeq(db, "artifacts", cid), NOW, NOW);
    const artifact = getArtifactRow(db, OWNER, artifactId)!;
    const content: MediaContent = { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 3000 };
    const rev = insertRevision(db, NOW, artifact, null, { title, kind: "video", content }, null, originKind);
    db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
    return {
      artifactId,
      revisionId: rev.id,
      blobId: blob.id,
      digest: rev.digest,
      ref: { kind: "artifact_revision" as const, artifactId, revisionId: rev.id, digest: rev.digest },
    };
  };

  const cold = seedVideo("冷色片段.mp4", coldBytes, "user_upload");
  const warm = seedVideo("暖色片段.mp4", warmBytes, "user_upload");
  const libClip = seedVideo("跨库备选.mp4", libBytes, "library_import");
  const otherWorkClip = seedVideo("异作品片段.mp4", coldBytes, "user_upload", { workId: otherWork.id });
  const otherConvClip = seedVideo("异会话片段.mp4", warmBytes, "user_upload", { conversationId: otherConvId, workId: null });

  const makeUploadEntry = (asset: { artifactId: string; revisionId: string; blobId: string }, name: string) => ({
    source: { artifactId: asset.artifactId, revisionId: asset.revisionId },
    blobId: asset.blobId,
    mimeType: "video/mp4",
    durationMs: 3000,
    facts: { fileName: name, sizeBytes: 100, rights: "owned_or_licensed" },
  });

  const seedTurn = (
    text: string,
    opts?: {
      policy?: MediaOutboundPolicy;
      uploads?: unknown[];
      uiSelectedLib?: { artifactId: string; revisionId: string };
    },
  ): RequestContext => {
    const messageId = newAgentId("msg");
    const requestId = newAgentId("req");
    const references = opts?.uiSelectedLib
      ? { ...emptyReferences(), artifacts: [opts.uiSelectedLib] }
      : emptyReferences();
    insertMessage(db, NOW, {
      id: messageId,
      ownerId: OWNER,
      conversationId: convId,
      requestId,
      role: "user",
      kind: "chat",
      state: "completed",
      text,
      references,
      target: null,
      createdSeq: nextSeq(db, "messages", convId),
    });
    if (opts?.uploads) {
      db.prepare("UPDATE messages SET uploads_json = ? WHERE id = ?").run(JSON.stringify(opts.uploads), messageId);
    }
    if (opts?.uiSelectedLib) {
      db.prepare("UPDATE messages SET library_selections_json = ? WHERE id = ?").run(
        JSON.stringify([{ ref: { kind: "artifact_revision", ...opts.uiSelectedLib } }]),
        messageId,
      );
    }
    insertQueuedRequest(db, NOW, {
      id: requestId,
      ownerId: OWNER,
      conversationId: convId,
      commandId: newAgentId("cmd"),
      messageId,
      text,
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, convId),
      mediaOutboundPolicy: opts?.policy ?? "allow_bound_model",
    });
    db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(requestId);
    return {
      actorId: OWNER,
      conversationId: convId,
      requestId,
      actionSourceMessageId: messageId,
      executionEpoch: 1,
      toolCallId: newAgentId("tc"),
      target: null,
    } as unknown as RequestContext;
  };

  const tools = new BusinessTools(db, () => NOW, () => ({} as never), undefined, blobs);

  // 1) 默认 allow_bound_model：无需“允许看画面”暗号，当轮上传视频直接可看帧并可经 readArtifact 读出
  const casualCtx = seedTurn("把这两段刚传的视频冷色放前面、暖色放后面拼成 6 秒。", {
    policy: "allow_bound_model",
    uploads: [makeUploadEntry(cold, "cold.mp4"), makeUploadEntry(warm, "warm.mp4")],
  });
  const inspected = await inspectShotCandidates(
    db,
    blobs,
    NOW,
    casualCtx,
    { workId: work.id, candidates: [cold.ref, warm.ref], includeDialogue: false },
    { userText: "把这两段刚传的视频冷色放前面、暖色放后面拼成 6 秒。" },
  );
  assert.ok(inspected.blocks.filter(b => b.type === "image").length >= 2, "默认 allow_bound_model 下上传视频无需暗号即可抽出关键帧");
  assert.equal((await tools.readArtifact(casualCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId })).revisionId, cold.revisionId);
  assert.equal((await tools.readArtifact(casualCtx, { artifactId: warm.artifactId, revisionId: warm.revisionId })).revisionId, warm.revisionId);

  // 2) 未经 UI 选择器勾选的跨会话 library_import 严禁外发画面（inspectShotCandidates 零图外发，readArtifact 直接拒绝）
  const libBlockedInspect = await inspectShotCandidates(
    db,
    blobs,
    NOW,
    casualCtx,
    { workId: work.id, candidates: [libClip.ref], includeDialogue: false },
    { userText: "看看素材" },
  );
  assert.equal(libBlockedInspect.blocks.filter(b => b.type === "image").length, 0, "未勾选跨会话 library_import 绝不得外发图像");
  await assert.rejects(
    () => tools.readArtifact(casualCtx, { artifactId: libClip.artifactId, revisionId: libClip.revisionId }),
    /作品库|外发|确认|勾选/,
  );

  // 3) 经当轮 UI 选择器勾选后放行 library_import 看帧
  const uiSelectedCtx = seedTurn("用我从作品库勾选的这段素材", {
    policy: "allow_bound_model",
    uiSelectedLib: { artifactId: libClip.artifactId, revisionId: libClip.revisionId },
  });
  const libInspected = await inspectShotCandidates(
    db,
    blobs,
    NOW,
    uiSelectedCtx,
    { workId: work.id, candidates: [libClip.ref], includeDialogue: false },
    { userText: "用我从作品库勾选的这段素材" },
  );
  assert.ok(libInspected.blocks.filter(b => b.type === "image").length >= 1, "经 UI 选择器勾选的 library_import 应放行抽帧");
  assert.equal((await tools.readArtifact(uiSelectedCtx, { artifactId: libClip.artifactId, revisionId: libClip.revisionId })).revisionId, libClip.revisionId);

  // 4) local_only 下上传视频 100% 物理零外发
  const localOnlyCtx = seedTurn("请看这两段上传视频的画面", {
    policy: "local_only",
    uploads: [makeUploadEntry(cold, "cold.mp4")],
  });
  const localOnlyInspect = await inspectShotCandidates(
    db,
    blobs,
    NOW,
    localOnlyCtx,
    { workId: work.id, candidates: [cold.ref], includeDialogue: true },
    { userText: "请看这两段上传视频的画面" },
  );
  assert.equal(localOnlyInspect.blocks.filter(b => b.type === "image").length, 0, "local_only 下 inspectShotCandidates 必须 0 图外发");
  assert.equal(localOnlyInspect.result.transcriptAuthorized, false, "local_only 下 inspectShotCandidates 必须禁止转写外发");
  await assert.rejects(
    () => tools.readArtifact(localOnlyCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId }),
    /本地|外发|local_only/,
  );

  // 5) 跨作品与跨会话严格隔离
  await assert.rejects(
    () => inspectShotCandidates(
      db,
      blobs,
      NOW,
      casualCtx,
      { workId: work.id, candidates: [otherWorkClip.ref], includeDialogue: false },
      { userText: "看看异作品" },
    ),
    /作品|越界|不属于/,
  );
  await assert.rejects(
    () => tools.readArtifact(casualCtx, { artifactId: otherConvClip.artifactId, revisionId: otherConvClip.revisionId }),
    /会话|越界|不属于|没有找到/,
  );
});
