import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { digestOf } from "../src/server/agent/util.js";
import type { ArtifactRevision, RevisionRef } from "../src/shared/agent/generated/contracts.js";

test("OPT-04 真实文件按定稿来源、当前认可或活动制作留存，回收陈旧中间稿与已终态制作的超龄草稿", async t => {
  const dir = await mkdtemp(path.join(tmpdir(),"frame-media-retention-"));
  const old="2026-09-01T10:00:00.000Z", now="2026-11-22T10:00:00.000Z";
  const app=await assembleOfflineAgent({dataDir:dir,uiOrigin:"http://127.0.0.1:4318",clock:()=>now});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const owner="local-owner", db=app.database;
  const conversation=app.service.createConversation(owner,{commandId:"gc-conversation",title:"历史重制"}).conversation.id;
  const work=createWork(db,old,{ownerId:owner,conversationId:conversation},"成片");
  const blobs=new ProductionBlobs(db,dir,()=>old);
  const retention=new MediaRetention(db,blobs,()=>now,30);
  let sequence=0;
  function media(label:string,size=2048) {
    const bytes=Buffer.alloc(size); bytes.write(label); return blobs.persist(owner,conversation,bytes,"video/mp4",1000);
  }
  const rev=(id:string,content:ArtifactRevision["content"],kind:string,time=old):RevisionRef=>{
    const a="artifact-"+id;
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)")
      .run(a,conversation,owner,id,kind,work.id,id,++sequence,time,time);
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,content_json,created_at) VALUES(?,?,1,?,?,?)")
      .run(id,a,digestOf(content),JSON.stringify(content),time);
    return {artifactId:a,revisionId:id};
  };
  const mediaRevision=(id:string,blobId:string,time=old)=>rev(id,{format:"media",blobId,mimeType:"video/mp4",durationMs:1000},"video",time);
  const final=media("final"),input=media("source"),projectFile=media("source-file"),draft=media("current"),approved=media("approved");
  const current=mediaRevision("current",draft.id), accept=mediaRevision("approved",approved.id);
  const adopted=mediaRevision("source",input.id);
  const project=rev("frozen",{format:"project",files:[{relativePath:"src/main.py",blobId:projectFile.id,digest:projectFile.digest,purpose:"entry"}],
    entrypoint:{argv:["python","src/main.py"]},runtimeImage:"fixture",sourceRevisions:[adopted],timelineFiles:[],dependencyLocks:[]},"project");
  const finalized=mediaRevision("final",final.id);
  db.prepare("UPDATE artifact_revisions SET creation_binding_json=? WHERE id=?").run(JSON.stringify({inputSources:[{kind:"artifact_revision",...adopted}],
    projectRevision:project,reviewInputs:[]}),finalized.revisionId);
  db.prepare("INSERT INTO work_review_confirmations(id,owner_id,conversation_id,subject_scope,work_id,group_id,item_id,action,subject_json,source_kind,source_id,created_at) VALUES('f',?,?,'work_item',?,'group','output','finalize_video',?,'user_message','m',?)")
    .run(owner,conversation,work.id,JSON.stringify({kind:"artifact_revision",...finalized}),old);
  db.prepare("UPDATE works SET creation_state_json=? WHERE id=?").run(JSON.stringify({groups:[{id:"group",title:"审阅",items:[
    {id:"next",draft:{kind:"artifact_revision",...current},approved:{kind:"artifact_revision",...accept}}]}]}),work.id);
  const job=media("active-job"),pending=media("pending-bill");
  for (const [id,blob,state] of [["r1",job.id,"queued"],["r2",pending.id,"failed"]] as const) {
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run("snap-"+id,JSON.stringify({operations:[{inputs:[{kind:"blob",blobId:blob}]}]}),id,old);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,title,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(id,owner,conversation,work.id,"snap-"+id,"制作",state,++sequence,old,old);
    // r2 已终态但账单未结：对账只读写 SQLite，不读冻结输入文件，超龄草稿照常回收。
    if (id==="r2") {
      db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,'op','{}','failed')").run(id);
      db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billing_final) VALUES('a',?,'op',1,'provider-a','observed','failed',50,0)").run(id);
      db.prepare("INSERT INTO pending_reconciliation VALUES('a',?)").run(old);
    }
  }
  const recent=media("new-revision-old-file");mediaRevision("recent",recent.id,now);
  const discarded=Array.from({length:12},(_,i)=>media("discard-"+i,8192));
  const obsolete=mediaRevision("obsolete",discarded[0]!.id);
  const shared=media("shared");
  const other=blobs.persist("other","other",await readFile(blobs.filePath(shared.digest)),"video/mp4",1000);
  const rootIds=[final,input,projectFile,draft,approved,job,recent];
  const usage=retention.usage(owner);
  assert.equal(usage.finalBytes,final.size_bytes+input.size_bytes+projectFile.size_bytes);
  const reclaimed=discarded.concat(pending);
  assert.equal(usage.reclaimableBytes,reclaimed.reduce((sum,blob)=>sum+blob.size_bytes,0));
  assert.throws(()=>retention.sweepUnpinnedDraftBlobs(owner,{commandId:"stale",expectedRevision:999}),/清理记录已更新/);
  db.exec("CREATE TEMP TRIGGER reject_gc BEFORE INSERT ON storage_cleanups BEGIN SELECT raise(ABORT,'late transaction failure'); END");
  assert.throws(()=>retention.sweepUnpinnedDraftBlobs(owner,{commandId:"gc",expectedRevision:0}),/late transaction failure/);
  assert.ok(discarded.every(blob=>existsSync(blobs.filePath(blob.digest))));
  assert.ok(existsSync(blobs.filePath(pending.digest)));
  db.exec("DROP TRIGGER reject_gc");
  const result=retention.sweepUnpinnedDraftBlobs(owner,{commandId:"gc",expectedRevision:0});
  assert.equal(result.freedBytes,usage.reclaimableBytes);assert.equal(result.freedFiles,reclaimed.length);
  assert.equal(result.usage.reclaimableBytes,0);assert.equal(result.usage.revision,1);
  assert.deepEqual(retention.sweepUnpinnedDraftBlobs(owner,{commandId:"gc",expectedRevision:0}),result);
  assert.ok(rootIds.every(blob=>existsSync(blobs.filePath(blob.digest)) && blobs.get(owner,blob.id).id===blob.id));
  assert.ok(reclaimed.every(blob=>!existsSync(blobs.filePath(blob.digest))));
  assert.equal(blobs.get("other",other.id).digest,shared.digest);
  assert.equal(app.service.readRevision(owner,obsolete.artifactId,obsolete.revisionId).archivedAt,now);
  const archived=await app.app.inject({method:"GET",url:`/api/agent/v1/blobs/${discarded[0]!.id}/content`});
  assert.equal(archived.statusCode,410);assert.equal(archived.json().code,"MEDIA_ARCHIVED");
  const restore=Buffer.alloc(8192);restore.write("discard-0");
  const again=blobs.persist(owner,conversation,restore,"video/mp4",1000);
  assert.equal(again.id,discarded[0]!.id);assert.equal(app.service.readRevision(owner,obsolete.artifactId,obsolete.revisionId).archivedAt,undefined);
  // 模拟进程在文件改名后、事务提交前退出；下一次打开按真实登记恢复。
  const quarantined=path.join(dir,"blobs",".archiving");mkdirSync(quarantined,{recursive:true});
  renameSync(blobs.filePath(final.digest),path.join(quarantined,final.digest));
  new ProductionBlobs(db,dir,()=>now);
  assert.ok(existsSync(blobs.filePath(final.digest)));
  t.diagnostic(JSON.stringify({protected:rootIds.length,retained:rootIds.length,oldBytes:reclaimed.reduce((sum,blob)=>sum+blob.size_bytes,0),reclaimedBytes:result.freedBytes,
    otherOwnerIntact:true,replay:result.usage.revision}));
});

test("已生成外部媒体原片永久受保护（含旧记录/未选候选/部分失败/attempt_outputs），本地渲染与非原片照常回收并严守 owner 隔离", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-external-retention-"));
  const old = "2026-08-01T10:00:00.000Z", now = "2026-11-22T10:00:00.000Z";
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: "http://127.0.0.1:4319", clock: () => now });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const db = app.database;
  const blobs = new ProductionBlobs(db, dir, () => old);
  const retention = new MediaRetention(db, blobs, () => now, 30);

  const ownerA = "owner-a", ownerB = "owner-b";
  const convA = app.service.createConversation(ownerA, { commandId: "ext-conv-a", title: "外部生成 A" }).conversation.id;
  const convB = app.service.createConversation(ownerB, { commandId: "ext-conv-b", title: "外部生成 B" }).conversation.id;
  const workA = createWork(db, old, { ownerId: ownerA, conversationId: convA }, "作品 A");
  const workB = createWork(db, old, { ownerId: ownerB, conversationId: convB }, "作品 B");

  let seq = 0;
  const blobOf = (owner: string, conv: string, label: string, mime: string, size: number) => {
    const bytes = Buffer.alloc(size);
    bytes.write(label);
    return blobs.persist(owner, conv, bytes, mime, mime.startsWith("image/") ? null : 5000);
  };
  const makeProposal = (owner: string, conv: string, id: string, spec: unknown) => {
    db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','报价',?,?,?,?)")
      .run(id, conv, owner, digestOf(spec), JSON.stringify(spec), now, ++seq, old, old);
  };
  const makeRun = (
    owner: string, conv: string, workId: string, id: string, state: string, spec: unknown, proposalId: string | null = null,
  ) => {
    const snapId = `snap-${id}`;
    if (proposalId) makeProposal(owner, conv, proposalId, spec);
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, JSON.stringify(spec), digestOf({ id, spec }), old);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, owner, conv, workId, snapId, proposalId, `运行-${id}`, state, ++seq, old, old);
  };
  const makeOp = (runId: string, opId: string, spec: unknown, state: string, outputBlobId: string | null, outputRevId: string | null = null) => {
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,?,?,?)")
      .run(runId, opId, JSON.stringify(spec), state, outputBlobId, outputRevId);
  };
  const makeAttempt = (
    id: string, runId: string, opId: string, state: string,
    output?: { blobId?: string; digest?: string; exitKind?: "completed" | "failed" | "terminated" },
  ) => {
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billing_final) VALUES(?,?,?,1,?,'observed',?,10,1)")
      .run(id, runId, opId, `req-${id}`, state);
    if (output) {
      db.prepare("INSERT INTO production_attempt_outputs(attempt_id,blob_id,digest,exit_kind,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run(id, output.blobId ?? null, output.digest ?? null, output.exitKind ?? null, old, old);
    }
  };

  // —— 应永久受保护的外部生成原片（均超过 30 天、均未定稿、均非当前草稿） ——
  // 1) Flow 视频、Colab 视频、未选候选视频、Flow 音乐、外部配音、外部图片
  const flowVideo = blobOf(ownerA, convA, "flow-video-orig", "video/mp4", 4096);
  const colabUnselected = blobOf(ownerA, convA, "colab-unselected", "video/mp4", 4128);
  const flowMusic = blobOf(ownerA, convA, "flow-music-orig", "audio/wav", 2048);
  const extSpeech = blobOf(ownerA, convA, "ext-speech-orig", "audio/mpeg", 1536);
  const extImage = blobOf(ownerA, convA, "ext-image-orig", "image/png", 1024);

  const flowSpec = { operations: [
    { operationId: "op-flow-v", kind: "video", model: { providerId: "flow-browser", modelId: "omni" } },
    { operationId: "op-colab-v", kind: "video", model: { providerId: "colab", modelId: "ltx" } },
    { operationId: "op-flow-m", kind: "music", model: { providerId: "flow-browser", modelId: "lyria" } },
    { operationId: "op-speech", kind: "speech", model: { providerId: "openai", modelId: "tts" } },
    { operationId: "op-image", kind: "image", model: { providerId: "openai", modelId: "gpt-image" } },
  ] };
  makeRun(ownerA, convA, workA.id, "run-ext-all", "succeeded", flowSpec, "prop-ext-all");
  makeOp("run-ext-all", "op-flow-v", flowSpec.operations[0], "succeeded", flowVideo.id);
  makeOp("run-ext-all", "op-colab-v", flowSpec.operations[1], "succeeded", colabUnselected.id);
  makeOp("run-ext-all", "op-flow-m", flowSpec.operations[2], "succeeded", flowMusic.id);
  makeOp("run-ext-all", "op-speech", flowSpec.operations[3], "succeeded", extSpeech.id);
  makeOp("run-ext-all", "op-image", flowSpec.operations[4], "succeeded", extImage.id);

  // 2) 部分失败运行（run.state='failed'，镜头 1 成功，镜头 2 失败）：镜头 1 原片受保护
  const partialShot1 = blobOf(ownerA, convA, "partial-shot-1", "video/mp4", 3072);
  const partialSpec = { operations: [
    { operationId: "shot-1", kind: "video", model: { providerId: "wan", modelId: "wan2" } },
    { operationId: "shot-2", kind: "video", model: { providerId: "wan", modelId: "wan2" } },
  ] };
  makeRun(ownerA, convA, workA.id, "run-partial-fail", "failed", partialSpec, "prop-partial");
  makeOp("run-partial-fail", "shot-1", partialSpec.operations[0], "succeeded", partialShot1.id);
  makeOp("run-partial-fail", "shot-2", partialSpec.operations[1], "failed", null);

  // 3) attempt_outputs 落地但尚未写 output_blob_id（如发布失败转 unknown / 崩溃中断）
  const attemptOnlyBlob = blobOf(ownerA, convA, "attempt-output-only", "video/mp4", 2560);
  const attemptSpec = { operations: [{ operationId: "op-ao", kind: "video", model: { providerId: "flow-browser", modelId: "omni" } }] };
  makeRun(ownerA, convA, workA.id, "run-attempt-only", "failed", attemptSpec, "prop-ao");
  makeOp("run-attempt-only", "op-ao", attemptSpec.operations[0], "failed", null);
  makeAttempt("att-ao-1", "run-attempt-only", "op-ao", "unknown", { blobId: attemptOnlyBlob.id, digest: attemptOnlyBlob.digest });

  // 4) 旧记录：
  //    4a) pre-v24 无 output_revision_id，且 operation spec_json 缺 kind（从 snapshot 回查）
  const legacyOpBlob = blobOf(ownerA, convA, "legacy-op-only", "video/mp4", 2304);
  const legacyOpSpec = { operations: [{ operationId: "legacy-v", kind: "video", model: { providerId: "ark", modelId: "seedance" } }] };
  makeRun(ownerA, convA, workA.id, "run-legacy-op", "succeeded", legacyOpSpec, "prop-legacy-op");
  makeOp("run-legacy-op", "legacy-v", {}, "succeeded", legacyOpBlob.id, null);

  //    4b) 仅留存旧 artifact_revisions（纯外部 run、无 render 操作）
  const legacyRevBlob = blobOf(ownerA, convA, "legacy-rev-only", "image/png", 1792);
  const legacyRevSpec = { operations: [{ operationId: "legacy-img", kind: "image", model: { providerId: "ark", modelId: "seedream" } }] };
  makeRun(ownerA, convA, workA.id, "run-legacy-rev", "succeeded", legacyRevSpec, "prop-legacy-rev");
  const legacyContent = { format: "media" as const, blobId: legacyRevBlob.id, mimeType: "image/png" as const, durationMs: null };
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-legacy',?,?, '旧图','image',?,'rev-legacy',1,?,?,?)")
    .run(convA, ownerA, workA.id, ++seq, old, old);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES('rev-legacy','art-legacy',1,'run-legacy-rev',?,?,?)")
    .run(digestOf(legacyContent), JSON.stringify(legacyContent), old);

  //    4c) 仅有 ledger_observations 成功观测（旧适配未写 attempt_outputs 且发布失败）
  const legacyObsBlob = blobOf(ownerA, convA, "legacy-obs-only", "audio/mpeg", 1280);
  const legacyObsSpec = { operations: [{ operationId: "legacy-sp", kind: "speech", model: { providerId: "minimax", modelId: "speech" } }] };
  makeRun(ownerA, convA, workA.id, "run-legacy-obs", "failed", legacyObsSpec, "prop-legacy-obs");
  makeOp("run-legacy-obs", "legacy-sp", legacyObsSpec.operations[0], "failed", null);
  makeAttempt("att-legacy-obs", "run-legacy-obs", "legacy-sp", "unknown");
  db.prepare("INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES('att-legacy-obs','obs-d1',?,1)")
    .run(JSON.stringify({ state: "succeeded", blob: { id: legacyObsBlob.id, digest: legacyObsBlob.digest, mimeType: "audio/mpeg" } }));

  // 5) 混合运行（[外部 video, 本地 render]）：只保护外部原片，本地 render 临时成片照常回收！
  const mixedExtVideo = blobOf(ownerA, convA, "mixed-ext-video", "video/mp4", 3584);
  const mixedLocalRender = blobOf(ownerA, convA, "mixed-local-render", "video/mp4", 6144);
  const mixedSpec = { operations: [
    { operationId: "m-video", kind: "video", model: { providerId: "flow-browser", modelId: "omni" } },
    { operationId: "m-render", kind: "render", model: null },
  ] };
  makeRun(ownerA, convA, workA.id, "run-mixed", "succeeded", mixedSpec, "prop-mixed");
  makeOp("run-mixed", "m-video", mixedSpec.operations[0], "succeeded", mixedExtVideo.id);
  makeOp("run-mixed", "m-render", mixedSpec.operations[1], "succeeded", mixedLocalRender.id);
  makeAttempt("att-m-render", "run-mixed", "m-render", "succeeded", {
    blobId: mixedLocalRender.id, digest: mixedLocalRender.digest, exitKind: "completed",
  });

  // —— 应照常回收的非原片（超 30 天、未定稿、非当前草稿） ——
  // 6) 纯本地临时渲染（带 output_blob_id 和 completed attempt_outputs）
  const localRenderBlob = blobOf(ownerA, convA, "local-temp-render", "video/mp4", 8192);
  const localSpec = { type: "local_creation", operations: [{ operationId: "local-r", kind: "render", model: null }] };
  makeRun(ownerA, convA, workA.id, "run-local-render", "succeeded", localSpec, null);
  makeOp("run-local-render", "local-r", localSpec.operations[0], "succeeded", localRenderBlob.id);
  makeAttempt("att-local-r", "run-local-render", "local-r", "succeeded", {
    blobId: localRenderBlob.id, digest: localRenderBlob.digest, exitKind: "completed",
  });

  // 7) 失败的外部尝试（a.state='failed' / exit_kind='failed'）不得误保护
  const failedAttemptBlob = blobOf(ownerA, convA, "failed-attempt-blob", "video/mp4", 5120);
  const failSpec = { operations: [{ operationId: "fail-v", kind: "video", model: { providerId: "flow-browser", modelId: "omni" } }] };
  makeRun(ownerA, convA, workA.id, "run-failed-att", "failed", failSpec, "prop-fail-att");
  makeOp("run-failed-att", "fail-v", failSpec.operations[0], "failed", null);
  makeAttempt("att-fail-v", "run-failed-att", "fail-v", "failed", {
    blobId: failedAttemptBlob.id, digest: failedAttemptBlob.digest, exitKind: "failed",
  });

  // 8) 过期未引用素材下载 & 已手动删除（purged_at 非空）记录
  const discardedStock = blobOf(ownerA, convA, "old-stock-download", "video/mp4", 7168);
  const manuallyDeleted = blobOf(ownerA, convA, "manually-deleted-flow", "video/mp4", 3333);
  const manualSpec = { operations: [{ operationId: "man-v", kind: "video", model: { providerId: "flow-browser", modelId: "omni" } }] };
  makeRun(ownerA, convA, workA.id, "run-manual-del", "succeeded", manualSpec, "prop-manual-del");
  makeOp("run-manual-del", "man-v", manualSpec.operations[0], "succeeded", manuallyDeleted.id);
  db.prepare("UPDATE production_blobs SET purged_at=? WHERE id=?").run("2026-10-01T00:00:00.000Z", manuallyDeleted.id);

  // 9) Owner 隔离：ownerB 有自己的 Flow 原片（不受 ownerA 清理影响），且 ownerB 有同字节未保护草稿与 ownerA 的 Flow 原片共享文件
  const ownerBFlow = blobOf(ownerB, convB, "owner-b-flow-orig", "video/mp4", 9216);
  const ownerBSpec = { operations: [{ operationId: "b-v", kind: "video", model: { providerId: "flow-browser", modelId: "omni" } }] };
  makeRun(ownerB, convB, workB.id, "run-b-flow", "succeeded", ownerBSpec, "prop-b-flow");
  makeOp("run-b-flow", "b-v", ownerBSpec.operations[0], "succeeded", ownerBFlow.id);
  const ownerBDupOfA = blobs.persist(ownerB, convB, await readFile(blobs.filePath(flowVideo.digest)), "video/mp4", 5000);

  const protectedA = [
    flowVideo, colabUnselected, flowMusic, extSpeech, extImage,
    partialShot1, attemptOnlyBlob, legacyOpBlob, legacyRevBlob, legacyObsBlob, mixedExtVideo,
  ];
  const reclaimableA = [mixedLocalRender, localRenderBlob, failedAttemptBlob, discardedStock];
  const expectedProtectedBytesA = protectedA.reduce((sum, b) => sum + b.size_bytes, 0);
  const expectedReclaimableBytesA = reclaimableA.reduce((sum, b) => sum + b.size_bytes, 0);

  // 准确存储反馈：外部原片未定稿不虚报进 finalBytes，计入 draftBytes 且绝不计入 reclaimableBytes；已手动删除的不计入。
  const usageBeforeA = retention.usage(ownerA);
  assert.equal(usageBeforeA.finalBytes, 0);
  assert.equal(usageBeforeA.reclaimableBytes, expectedReclaimableBytesA);
  assert.equal(usageBeforeA.draftBytes, expectedProtectedBytesA + expectedReclaimableBytesA);

  // 执行自动/手动清理：只清非原片，原片与磁盘文件完好，手动删除的不复活。
  const sweptA = retention.sweepUnpinnedDraftBlobs(ownerA, { commandId: "cleanup-ext-a", expectedRevision: 0 });
  assert.equal(sweptA.freedBytes, expectedReclaimableBytesA);
  assert.equal(sweptA.freedFiles, reclaimableA.length);
  assert.equal(sweptA.usage.finalBytes, 0);
  assert.equal(sweptA.usage.draftBytes, expectedProtectedBytesA);
  assert.equal(sweptA.usage.reclaimableBytes, 0);
  assert.equal(sweptA.usage.revision, 1);

  for (const blob of protectedA) {
    assert.ok(existsSync(blobs.filePath(blob.digest)), `外部生成原片 ${blob.id} 物理文件应保留`);
    assert.equal(blobs.get(ownerA, blob.id).id, blob.id);
  }
  for (const blob of reclaimableA) {
    assert.equal(existsSync(blobs.filePath(blob.digest)), false, `非原片 ${blob.id} 应已回收`);
    assert.throws(() => blobs.get(ownerA, blob.id), /已归档/);
  }
  assert.throws(() => blobs.get(ownerA, manuallyDeleted.id), /已归档/, "已手动删除记录不得被误复活");

  // Owner 隔离：ownerB 清理时保留自身 Flow 原片，回收自己未受保护的重复行，但不误删 ownerA 共享的物理文件。
  const usageBeforeB = retention.usage(ownerB);
  assert.equal(usageBeforeB.finalBytes, 0);
  assert.equal(usageBeforeB.draftBytes, ownerBFlow.size_bytes + ownerBDupOfA.size_bytes);
  assert.equal(usageBeforeB.reclaimableBytes, 0, "与 ownerA 共享物理文件的草稿不可虚报可释放物理字节");
  const sweptB = retention.sweepUnpinnedDraftBlobs(ownerB);
  assert.equal(sweptB.freedBytes, 0);
  assert.equal(sweptB.freedFiles, 0);
  assert.equal(blobs.get(ownerB, ownerBFlow.id).id, ownerBFlow.id);
  assert.ok(existsSync(blobs.filePath(ownerBFlow.digest)));
  assert.throws(() => blobs.get(ownerB, ownerBDupOfA.id), /已归档/, "ownerB 未保护重复行应按自身策略归档");
  assert.ok(existsSync(blobs.filePath(flowVideo.digest)), "ownerA 的外部生成原片物理文件必须完好");
  assert.equal(blobs.get(ownerA, flowVideo.id).id, flowVideo.id);
});

test("已归档（删除）会话的未定稿上传与近期本地草稿可立即回收，仍保护已定稿作品、外部原片与活跃会话共享摘要", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-archived-conv-retention-"));
  const now = "2026-12-20T10:00:00.000Z";
  const recentTime = "2026-12-19T10:00:00.000Z";
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: "http://127.0.0.1:4321", clock: () => now });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const owner = "local-owner", db = app.database;
  const blobs = new ProductionBlobs(db, dir, () => recentTime);
  const retention = new MediaRetention(db, blobs, () => now, 30);

  const liveConv = app.service.createConversation(owner, { commandId: "arch-live-conv", title: "活跃会话" }).conversation.id;
  const deadConv = app.service.createConversation(owner, { commandId: "arch-dead-conv", title: "待删除会话" }).conversation.id;
  const deadWork = createWork(db, recentTime, { ownerId: owner, conversationId: deadConv }, "已删会话作品");

  let seq = 0;
  const makeBlob = (convId: string, label: string, size: number) => {
    const buf = Buffer.alloc(size);
    buf.write(label);
    return blobs.persist(owner, convId, buf, "video/mp4", 3000);
  };
  const makeRev = (convId: string, workId: string | null, id: string, blobId: string, originKind = "delivered", upload?: unknown) => {
    const a = `art-${id}`;
    const content = { format: "media", blobId, mimeType: "video/mp4", durationMs: 3000, ...(upload ? { upload } : {}) };
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)")
      .run(a, convId, owner, id, "video", workId, id, ++seq, recentTime, recentTime);
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,origin_kind,content_json,created_at) VALUES(?,?,1,?,?,?,?)")
      .run(id, a, digestOf(content), originKind, JSON.stringify(content), recentTime);
    return { artifactId: a, revisionId: id };
  };

  // 1) 待删会话内的近期未定稿上传与本地剪辑稿（均 <30 天）
  const deadUpload = makeBlob(deadConv, "dead-conv-upload", 8192);
  makeRev(deadConv, null, "dead-upload-rev", deadUpload.id, "user_upload", { fileName: "raw.mp4", sizeBytes: 8192, rights: "owned_or_licensed" });
  const deadLocalDraft = makeBlob(deadConv, "dead-conv-local", 6144);
  makeRev(deadConv, deadWork.id, "dead-local-rev", deadLocalDraft.id);

  // 2) 待删会话内已定稿作品（finalize_video）与外部生成原片（Flow）仍受保护
  const deadFinal = makeBlob(deadConv, "dead-conv-final", 4096);
  const deadFinalRev = makeRev(deadConv, deadWork.id, "dead-final-rev", deadFinal.id);
  db.prepare("INSERT INTO work_review_confirmations(id,owner_id,conversation_id,subject_scope,work_id,group_id,item_id,action,subject_json,source_kind,source_id,created_at) VALUES('arch-fin',?,?,'work_item',?,'group','output','finalize_video',?,'user_message','m1',?)")
    .run(owner, deadConv, deadWork.id, JSON.stringify({ kind: "artifact_revision", ...deadFinalRev }), recentTime);

  const deadFlow = makeBlob(deadConv, "dead-conv-flow", 5120);
  const flowSpec = { operations: [{ operationId: "op-flow", kind: "video", model: { providerId: "flow-browser", modelId: "omni" } }] };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run("snap-dead-flow", JSON.stringify(flowSpec), digestOf(flowSpec), recentTime);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,title,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,'succeeded',?,?,?)")
    .run("run-dead-flow", owner, deadConv, deadWork.id, "snap-dead-flow", "Flow", ++seq, recentTime, recentTime);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES('run-dead-flow','op-flow',?,'succeeded',?)")
    .run(JSON.stringify(flowSpec.operations[0]), deadFlow.id);

  // 3) 跨会话共享同摘要：deadConv 与 liveConv 各自拥有同字节上传，删除 deadConv 绝不误删 liveConv 物理文件
  const sharedBytes = Buffer.alloc(3072);
  sharedBytes.write("shared-between-live-and-dead");
  const deadShared = blobs.persist(owner, deadConv, sharedBytes, "video/mp4", 3000);
  const liveShared = blobs.persist(owner, liveConv, sharedBytes, "video/mp4", 3000);
  makeRev(liveConv, null, "live-shared-rev", liveShared.id, "user_upload", { fileName: "keep.mp4", sizeBytes: 3072, rights: "owned_or_licensed" });

  // 归档前：<30 天全部受保护，reclaimableBytes 为 0。
  assert.equal(retention.usage(owner).reclaimableBytes, 0);

  // 用户删除（归档）deadConv 后：其独有未定稿上传与本地草稿立即可回收；已定稿、外部原片与共享文件仍受保护。
  app.service.archiveConversation(owner, deadConv);
  const usageAfterArchive = retention.usage(owner);
  assert.equal(usageAfterArchive.reclaimableBytes, deadUpload.size_bytes + deadLocalDraft.size_bytes);

  const swept = retention.sweepUnpinnedDraftBlobs(owner, { commandId: "cleanup-archived-conv", expectedRevision: 0 });
  assert.equal(swept.freedBytes, deadUpload.size_bytes + deadLocalDraft.size_bytes);
  assert.equal(swept.freedFiles, 2);
  assert.equal(existsSync(blobs.filePath(deadUpload.digest)), false);
  assert.equal(existsSync(blobs.filePath(deadLocalDraft.digest)), false);
  assert.equal(existsSync(blobs.filePath(deadFinal.digest)), true);
  assert.equal(existsSync(blobs.filePath(deadFlow.digest)), true);
  assert.equal(existsSync(blobs.filePath(liveShared.digest)), true);
  assert.equal(blobs.get(owner, liveShared.id).id, liveShared.id);
  assert.throws(() => blobs.get(owner, deadShared.id), /已归档/);
});
