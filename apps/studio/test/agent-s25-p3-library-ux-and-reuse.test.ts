import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
} from "../src/server/agent/flow-browser-media.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import {
  buildReadableMediaFileName,
  sanitizeDownloadBaseName,
} from "../src/server/agent/library-assets.js";
import type { QuoteCatalog } from "../src/server/agent/artifact-store.js";
import type {
  LibraryAssetPage,
  LibrarySelection,
  MessageInput,
  ModelEntry,
} from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sha256Of = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

const ORIGIN = "http://127.0.0.1:4398";
const HEADERS = {
  origin: ORIGIN,
  "x-video-factory-request": "studio",
  "x-frame-draft-send": "1",
};
const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
const flowModel = flowVideoBinding(flowProfile, "test-flow-p3a");
const FLOW_SHOT_SECONDS = flowProfile.video.durationSecondsMax;

let seq = 0;
const cmd = () => `cmd-p3a-${++seq}`;
const asJsonArgs = <T,>(v: T): Record<string, never> => JSON.parse(JSON.stringify(v)) as Record<string, never>;

async function makeClip(outFile: string, durationSec: number, hueDeg: number, freq: number): Promise<string> {
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=1280x720:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${durationSec}`,
    "-vf", `hue=h=${hueDeg}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    outFile,
  ]);
  return outFile;
}

async function makeAudio(outFile: string, durationSec: number, freq: number): Promise<string> {
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=44100:duration=${durationSec}`,
    "-c:a", "libmp3lame", "-q:a", "6",
    outFile,
  ]);
  return outFile;
}

async function makePng(outFile: string, color: string): Promise<string> {
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=1`,
    "-frames:v", "1",
    outFile,
  ]);
  return outFile;
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  for (let i = 0; i < 800; i++) {
    const busy = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (busy === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function decodeRfc5987FileName(header: string): string | null {
  const m = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (!m?.[1]) return null;
  return decodeURIComponent(m[1].trim());
}

test("1. 未定稿多候选跨对话找回、L1/L2 折叠展开、可读文件名下载、未定稿工程包/字幕直出与零积分跨作品复用全闭环", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p3a-library-loop-"));
  let nowMs = Date.parse("2026-12-23T09:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const owner = "alice";

  // 准备真实媒体样本：1 批 3 条不同色相与字节的 Flow 候选 MP4 + 1 条配音 MP3 + 1 张上传 PNG + 1 张截帧 PNG + 1 条代码动画 MP4
  const cand1File = await makeClip(path.join(dir, "tea-cand-1.mp4"), FLOW_SHOT_SECONDS, 10, 440);
  const cand2File = await makeClip(path.join(dir, "tea-cand-2.mp4"), FLOW_SHOT_SECONDS, 130, 520);
  const cand3File = await makeClip(path.join(dir, "tea-cand-3.mp4"), FLOW_SHOT_SECONDS, 250, 600);
  const codeAnimFile = await makeClip(path.join(dir, "code-anim.mp4"), 3, 70, 480);
  const dubAudioFile = await makeAudio(path.join(dir, "dub-free.mp3"), 4, 460);
  const uploadPngFile = await makePng(path.join(dir, "brand-logo.png"), "crimson");
  const framePngFile = await makePng(path.join(dir, "captured-frame.png"), "teal");

  const cand1Bytes = await readFile(cand1File);
  const cand2Bytes = await readFile(cand2File);
  const cand3Bytes = await readFile(cand3File);
  const cand2Sha256 = sha256Of(cand2Bytes);
  const dubBytes = await readFile(dubAudioFile);
  const uploadBytes = await readFile(uploadPngFile);
  const frameBytes = await readFile(framePngFile);
  const codeAnimBytes = await readFile(codeAnimFile);

  let flowCreateCalls = 0;
  let flowCreditsBilled = 0;
  const flowClient: FlowBrowserClient = {
    async quote(req) {
      return {
        channel: req.channel,
        quoteId: `q-p3a-${++seq}`,
        credits: 60,
        maxCredits: 60,
        unit: "flow_video_credits",
        outputCount: req.outputCount ?? 1,
        inputDigest: flowQuoteInputDigest(req),
      };
    },
    async createTask(req) {
      flowCreateCalls += 1;
      flowCreditsBilled += 60;
      return { attemptId: req.attemptId, taskId: req.attemptId, channel: req.channel, unit: req.unit, state: "submitted" };
    },
    async getTask(attemptId) {
      return {
        attemptId,
        taskId: attemptId,
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "succeeded",
        mediaSha256: sha256Of(cand1Bytes),
        contentType: "video/mp4",
        additionalMedia: [
          { ordinal: 2, mediaIndex: 1, mediaSha256: cand2Sha256, contentType: "video/mp4" },
          { ordinal: 3, mediaIndex: 2, mediaSha256: sha256Of(cand3Bytes), contentType: "video/mp4" },
        ],
      };
    },
    async cancelTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
    },
    async downloadMedia(_attemptId, _attemptDir, _expectedSha256, mediaIndex) {
      // 单操作同批返回 3 条完整候选（outputCount = 3；mediaIndex=undefined/0 为主候选 #1，1/2 为备选 #2/#3）
      const items = [
        { finalFile: cand1File, sha256: sha256Of(cand1Bytes), contentType: "video/mp4", sizeBytes: cand1Bytes.length },
        { finalFile: cand2File, sha256: cand2Sha256, contentType: "video/mp4", sizeBytes: cand2Bytes.length },
        { finalFile: cand3File, sha256: sha256Of(cand3Bytes), contentType: "video/mp4", sizeBytes: cand3Bytes.length },
      ];
      const idx = typeof mediaIndex === "number" && mediaIndex >= 0 && mediaIndex < items.length ? mediaIndex : 0;
      return items[idx]!;
    },
  };

  const workRoot = path.join(dir, "worker");
  const catalog = (): QuoteCatalog => ({
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    "render:mixed_concat": mixedRenderCatalogEntry(),
  });
  const models = (): ModelEntry[] => [
    { binding: flowModel, kind: "video", name: "Google Flow", features: ["t2v"], availability: "configured", verificationNote: "flow", isDefault: true },
  ];
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p3a" },
      name: "Faux Text",
      kind: "text",
      features: ["chat", "tools"],
      availability: "configured",
      verificationNote: "fixture",
      isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (db, blobs) => {
        const flow = new FlowMediaPort(db, blobs, clock, {
          client: flowClient,
          workRoot,
          resolveVideo: () => ({ profile: flowProfile }),
          resolveMusic: () => null,
        });
        const localRender = new LocalRenderPort(db, blobs, clock, { workRoot });
        const port = new RealMediaGateway(localRender, {
          resolveProviderPort: () => flow,
          clock,
        });
        return { port, catalog, models, flowClient };
      },
    },
  });
  const http = buildFrameApp({
    agent: {
      service: runtime.service,
      uiOrigin: ORIGIN,
      resolveOwner: req => String(req.headers["x-test-owner"] ?? owner),
    },
  });
  t.after(async () => {
    await http.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;

  // === 步骤 1：在对话 A 产生全来源资产（3 候选视频 + 上传图 + dub_free + 截帧参考图 + code_project 工程及动画 + 同步字幕 + L2 本地剪辑草稿），不点定稿并归档对话 A ===
  const convA = runtime.service.createConversation(owner, { commandId: cmd(), title: "茶室短片试拍" }).conversation;
  const workAId = "work-tea-a";
  const ts0 = clock();
  db.prepare("INSERT INTO works(id,owner_id,conversation_id,title,revision,created_at,updated_at) VALUES(?,?,?,?,1,?,?)")
    .run(workAId, owner, convA.id, "茶室特写", ts0, ts0);

  // 1a) 真实走 FlowMediaPort + ProductionWorker 产出单操作 3 条候选（仅采用候选 #1，候选 #2/#3 自动写入 additionalOutputs）
  const flowPrompt = "阳光穿过木格窗洒在青瓷茶杯上，缓缓升起白雾。";
  const flowParams = {
    durationSeconds: FLOW_SHOT_SECONDS,
    aspectRatio: "16:9" as const,
    resolution: "720p" as const,
    audioMode: "native" as const,
    outputCount: 3,
  };
  const flowOp = {
    operationId: "shot-tea",
    outputSlot: "out",
    kind: "video" as const,
    model: flowModel,
    modelSource: "user_named" as const,
    inputs: [{ kind: "text" as const, text: flowPrompt }],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY" as const, amountMinor: 0 },
    priceKind: "bounded" as const,
    externalQuote: {
      channel: "flow_video" as const,
      quoteId: "qt-tea-p3a-3",
      credits: 60,
      maxCredits: 60,
      unit: "flow_video_credits" as const,
      outputCount: 3,
      inputDigest: flowQuoteInputDigest({
        channel: "flow_video",
        modelId: flowProfile.modelId,
        prompt: flowPrompt,
        parameters: { modelId: flowProfile.modelId, ...flowParams },
      }),
      observedBalance: 500,
      expiresAt: "2099-01-01T00:00:00.000Z",
      quotedAt: ts0,
    },
    parameters: flowParams,
  };
  const snapFlowJson = JSON.stringify({
    type: "paid_production",
    workId: workAId,
    title: "茶室特写",
    requestSource: { requestId: "req-a", messageId: "msg-a" },
    scope: "三候选原片",
    purpose: "draft",
    afterRun: "deliver_raw_only",
    inputSources: [],
    reviewInputs: [],
    operations: [flowOp],
    finalOutput: { operationId: "shot-tea", outputSlot: "out" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  });
  const tsFlow = clock();
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('snap-flow-a',?,?,?)")
    .run(snapFlowJson, "a".repeat(64), tsFlow);
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES('prop-flow-a',?,?,?,?,'accepted','60积分','2099-01-01T00:00:00.000Z',1,1,?,?)")
    .run(convA.id, owner, "b".repeat(64), snapFlowJson, tsFlow, tsFlow);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES('run-flow-a',?,?,?,'snap-flow-a','prop-flow-a','茶室特写','queued',1,1,?,?)")
    .run(owner, convA.id, workAId, tsFlow, tsFlow);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES('run-flow-a','shot-tea',?,'pending')")
    .run(JSON.stringify(flowOp));

  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  const flowRun = runtime.service.getRun(owner, "run-flow-a");
  assert.equal(flowRun.state, "succeeded", JSON.stringify(flowRun));
  assert.equal(flowCreateCalls, 1, "单批多候选应仅调用 1 次外部生成");

  // 1b) 上传素材（user_upload）
  const tsUp = clock();
  const upBlob = blobs.persist(owner, convA.id, uploadBytes, "image/png", null);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-up',?,?,'品牌徽标.png','image',?,'rev-up-1',1,10,?,?)")
    .run(convA.id, owner, workAId, tsUp, tsUp);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-up-1','art-up',1,?,?,NULL,NULL,NULL,'user_upload',?)")
    .run(JSON.stringify({ format: "media", blobId: upBlob.id, mimeType: "image/png", durationMs: null, upload: { fileName: "品牌徽标.png", sizeBytes: upBlob.size_bytes, rights: "owned_or_licensed" } }), upBlob.digest, tsUp);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-up-1',?)").run(upBlob.id);

  // 1c) 免费 Edge 配音成稿（dub_free）+ 关联未认可同步字幕草稿（draft_pending_approval）
  const tsDub = clock();
  const dubBlob = blobs.persist(owner, convA.id, dubBytes, "audio/mpeg", 4000);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-dub',?,?,'片头口播','audio',?,'rev-dub-1',1,11,?,?)")
    .run(convA.id, owner, workAId, tsDub, tsDub);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-dub-1','art-dub',1,?,?,NULL,NULL,NULL,'tool_auxiliary',?)")
    .run(JSON.stringify({ format: "media", blobId: dubBlob.id, mimeType: "audio/mpeg", durationMs: 4000, dub: { voice: "zh-CN-XiaoxiaoNeural", text: "清晨茶室第一缕阳光。" } }), dubBlob.digest, tsDub);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-dub-1',?)").run(dubBlob.id);

  const tsSub = clock();
  const subContent = {
    format: "subtitles",
    source: { artifactId: "art-dub", revisionId: "rev-dub-1" },
    stylePreset: "clean_bottom",
    cues: [
      { id: "c1", startMs: 100, endMs: 1900, text: "清晨茶室第一缕阳光" },
      { id: "c2", startMs: 2000, endMs: 3800, text: "青瓷盏里热气缓缓升起" },
    ],
  };
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-sub',?,?,'茶室同步字幕','script',?,'rev-sub-1',1,12,?,?)")
    .run(convA.id, owner, workAId, tsSub, tsSub);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-sub-1','art-sub',1,?,?,NULL,NULL,NULL,'tool_auxiliary',?)")
    .run(JSON.stringify(subContent), sha256Of(Buffer.from(JSON.stringify(subContent))), tsSub);

  // 1d) 截帧参考图（capture_video_frame）
  const tsFrame = clock();
  const frameBlob = blobs.persist(owner, convA.id, frameBytes, "image/png", null);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-frame',?,?,'茶室截帧参考','image',?,'rev-frame-1',1,13,?,?)")
    .run(convA.id, owner, workAId, tsFrame, tsFrame);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-frame-1','art-frame',1,?,?,NULL,NULL,NULL,'tool_auxiliary',?)")
    .run(JSON.stringify({
      format: "media",
      blobId: frameBlob.id,
      mimeType: "image/png",
      durationMs: null,
      sources: [{
        provider: "user_upload",
        assetId: `frame-${cand1Bytes.length}-1500ms`,
        sourceUrl: `/api/agent/v1/blobs/${flowRun.operations[0]!.media!.blobId}/content#t=1500ms`,
        creatorName: null,
        creatorUrl: null,
        licenseUrl: null,
        licenseName: "本地视频截帧（茶室特写 · 1.500s）",
        acquiredAt: tsFrame,
        title: "茶室截帧参考",
      }],
    }), frameBlob.digest, tsFrame);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-frame-1',?)").run(frameBlob.id);

  // 1e) 已封存代码动画工程（code_project，未定稿！）+ 代码动画渲染视频（L1）
  const tsProj = clock();
  const srcFileBlob = blobs.persist(owner, convA.id, Buffer.from("export const fps = 24;\nconsole.log('tea');\n"), "text/javascript", null);
  const projectContent = {
    format: "project",
    runtimeImage: "frame/remotion:local",
    entrypoint: { argv: ["node", "src/render.js"] },
    files: [{ relativePath: "src/render.js", blobId: srcFileBlob.id, digest: srcFileBlob.digest, sizeBytes: srcFileBlob.size_bytes, mimeType: "text/javascript" }],
    dependencyLocks: [],
    timelineFiles: [],
    sourceRevisions: [],
  };
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-proj',?,?,'片头代码动画工程','project',?,'rev-proj-1',1,14,?,?)")
    .run(convA.id, owner, workAId, tsProj, tsProj);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-proj-1','art-proj',1,?,?,NULL,NULL,NULL,'delivered',?)")
    .run(JSON.stringify(projectContent), sha256Of(Buffer.from(JSON.stringify(projectContent))), tsProj);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-proj-1',?)").run(srcFileBlob.id);

  const tsCodeVid = clock();
  const codeVidBlob = blobs.persist(owner, convA.id, codeAnimBytes, "video/mp4", 3000);
  const codeOp = {
    operationId: "code-op",
    outputSlot: "out",
    kind: "render",
    model: null,
    inputs: [],
    parameters: {
      assembly: "code_project",
      format: "mp4",
      width: 1280,
      height: 720,
      fps: 24,
      projectRevision: { artifactId: "art-proj", revisionId: "rev-proj-1" },
    },
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('snap-code-a',?,?,?)")
    .run(JSON.stringify({ type: "local_render", workId: workAId, title: "片头代码动画", operations: [codeOp] }), "c".repeat(64), tsCodeVid);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES('run-code-a',?,?,?,'snap-code-a',NULL,'片头代码动画','succeeded',1,2,?,?)")
    .run(owner, convA.id, workAId, tsCodeVid, tsCodeVid);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-code-vid',?,?,'片头代码动画','video',?,'rev-code-vid-1',1,15,?,?)")
    .run(convA.id, owner, workAId, tsCodeVid, tsCodeVid);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-code-vid-1','art-code-vid',1,?,?,NULL,NULL,'run-code-a','production_output',?)")
    .run(JSON.stringify({ format: "media", blobId: codeVidBlob.id, mimeType: "video/mp4", durationMs: 3000 }), codeVidBlob.digest, tsCodeVid);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-code-vid-1',?)").run(codeVidBlob.id);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES('run-code-a','code-op',?,'succeeded',?,'rev-code-vid-1')")
    .run(JSON.stringify(codeOp), codeVidBlob.id);

  // 1f) 仅采用候选 #1 做本地初剪 -> 产出 L2 纯本地 FFmpeg 剪辑过渡草稿（不点定稿！）
  const tsL2 = clock();
  const l2Blob = blobs.persist(owner, convA.id, Buffer.concat([cand1Bytes.subarray(0, 4096), Buffer.from("l2-draft-marker")]), "video/mp4", 4000);
  const cand1RevRef = flowRun.outputRevisions[0]!;
  const cand1RevRow = runtime.service.readRevision(owner, cand1RevRef.artifactId, cand1RevRef.revisionId);
  const l2Op = {
    operationId: "mix-draft-1",
    outputSlot: "out",
    kind: "render",
    model: null,
    inputs: [
      { kind: "artifact_revision", artifactId: cand1RevRef.artifactId, revisionId: cand1RevRef.revisionId, digest: cand1RevRow.digest },
      { kind: "artifact_revision", artifactId: "art-dub", revisionId: "rev-dub-1", digest: dubBlob.digest },
    ],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: 1280,
      height: 720,
      fps: 24,
      segmentIds: ["seg-1"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0.3 }],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      subtitles: { track: { artifactId: "art-sub", revisionId: "rev-sub-1" }, mode: "soft" },
    },
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('snap-l2-a',?,?,?)")
    .run(JSON.stringify({ type: "local_render", workId: workAId, title: "茶室本地初剪草稿", operations: [l2Op], finalOutput: { operationId: "mix-draft-1", outputSlot: "out" } }), "d".repeat(64), tsL2);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES('run-l2-a',?,?,?,'snap-l2-a',NULL,'茶室本地初剪草稿','succeeded',1,3,?,?)")
    .run(owner, convA.id, workAId, tsL2, tsL2);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-l2-draft',?,?,'茶室本地初剪草稿','video',?,'rev-l2-1',1,16,?,?)")
    .run(convA.id, owner, workAId, tsL2, tsL2);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-l2-1','art-l2-draft',1,?,?,NULL,NULL,'run-l2-a','production_output',?)")
    .run(JSON.stringify({ format: "media", blobId: l2Blob.id, mimeType: "video/mp4", durationMs: 4000, subtitles: { track: { artifactId: "art-sub", revisionId: "rev-sub-1" }, mode: "soft" } }), l2Blob.digest, tsL2);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-l2-1',?)").run(l2Blob.id);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES('run-l2-a','mix-draft-1',?,'succeeded',?,'rev-l2-1')")
    .run(JSON.stringify(l2Op), l2Blob.id);

  // 确认 0 条定稿，并直接归档对话 A！
  assert.equal(runtime.service.listLibraryVideos(owner, undefined, 20).items.length, 0);
  db.prepare("UPDATE conversations SET archived_at = ? WHERE id = ?").run(clock(), convA.id);

  // === 步骤 2：默认素材库视图（L1 全部可见、L2 默认折叠）与展开 L2 校验 ===
  const defaultRes = await http.inject({ method: "GET", url: "/api/agent/v1/library/assets" });
  assert.equal(defaultRes.statusCode, 200);
  const defaultPage = defaultRes.json() as LibraryAssetPage;
  assert.equal(defaultPage.localDraftCount, 1, "应准确报告 1 条折叠的 L2 本地剪辑草稿");
  assert.equal(defaultPage.items.some(a => a.id === "art:art-l2-draft"), false, "默认素材视图严禁把 L2 本地剪辑草稿刷屏展示");

  // 核实 5 类 L1 资产全部默认直出（3 候选 Flow + 上传图 + dub_free + 截帧参考图 + 代码动画）
  const flowAsset = defaultPage.items.find(a => a.sourceCategory === "flow")!;
  assert.ok(flowAsset, "Flow 多候选资产必须默认在列");
  assert.equal(flowAsset.versions.length, 3, "同批 3 条候选（含未采用 #2、#3）必须全部在列");
  const cand2Ver = flowAsset.versions.find(v => v.versionLabel.includes("候选 #2"))!;
  const cand3Ver = flowAsset.versions.find(v => v.versionLabel.includes("候选 #3"))!;
  assert.ok(cand2Ver && cand3Ver);
  assert.match(cand2Ver.downloadFileName ?? "", /茶室特写-候选2\.mp4$/);
  assert.match(cand3Ver.downloadFileName ?? "", /茶室特写-候选3\.mp4$/);

  const uploadAsset = defaultPage.items.find(a => a.id === "art:art-up")!;
  assert.ok(uploadAsset && uploadAsset.sourceCategory === "upload");
  const dubAsset = defaultPage.items.find(a => a.id === "art:art-dub")!;
  assert.ok(dubAsset && dubAsset.sourceLabel === "AI 配音");
  assert.deepEqual(dubAsset.latestVersion.subtitleRevision, { artifactId: "art-sub", revisionId: "rev-sub-1" });
  const frameAsset = defaultPage.items.find(a => a.id === "art:art-frame")!;
  assert.ok(frameAsset && frameAsset.sourceLabel === "截帧参考图");
  const codeAsset = defaultPage.items.find(a => a.id === "art:art-code-vid")!;
  assert.ok(codeAsset && codeAsset.sourceLabel === "代码动画" && codeAsset.isLocalTransitionDraft === false);
  assert.deepEqual(codeAsset.latestVersion.projectRevision, { artifactId: "art-proj", revisionId: "rev-proj-1" });

  // 开启 includeLocalDrafts=true -> L2 本地剪辑草稿完整展开
  const expandedRes = await http.inject({ method: "GET", url: "/api/agent/v1/library/assets?includeLocalDrafts=true" });
  assert.equal(expandedRes.statusCode, 200);
  const expandedPage = expandedRes.json() as LibraryAssetPage;
  assert.equal(expandedPage.localDraftCount, 1);
  const l2Asset = expandedPage.items.find(a => a.id === "art:art-l2-draft")!;
  assert.ok(l2Asset, "开启 includeLocalDrafts=true 后 L2 本地剪辑草稿必须可见");
  assert.equal(l2Asset.isLocalTransitionDraft, true);
  assert.equal(l2Asset.sourceLabel, "本地剪辑草稿");

  // 非法 includeLocalDrafts 返回 400
  const badDraftParam = await http.inject({ method: "GET", url: "/api/agent/v1/library/assets?includeLocalDrafts=yes" });
  assert.equal(badDraftParam.statusCode, 400);

  // === 步骤 3：未定稿且已归档对话的封存工程 archive.zip 与 SRT/VTT 字幕直接导出 ===
  const zipRes = await http.inject({ method: "GET", url: "/api/agent/v1/artifacts/art-proj/revisions/rev-proj-1/archive.zip" });
  assert.equal(zipRes.statusCode, 200);
  assert.equal(zipRes.headers["content-type"], "application/zip");
  assert.equal(zipRes.rawPayload.subarray(0, 4).toString("hex"), "504b0304", "archive.zip 必须是合法 ZIP 字节流");
  assert.match(String(zipRes.headers["content-disposition"]), /attachment/);

  const srtRes = await http.inject({ method: "GET", url: "/api/agent/v1/artifacts/art-sub/revisions/rev-sub-1/subtitles?format=srt" });
  assert.equal(srtRes.statusCode, 200);
  assert.match(srtRes.body, /清晨茶室第一缕阳光/);
  const vttRes = await http.inject({ method: "GET", url: "/api/agent/v1/artifacts/art-sub/revisions/rev-sub-1/subtitles?format=vtt" });
  assert.equal(vttRes.statusCode, 200);
  assert.match(vttRes.body, /^WEBVTT/);
  assert.match(vttRes.body, /青瓷盏里热气缓缓升起/);

  // 跨账号访问严格 404
  assert.equal((await http.inject({ method: "GET", url: "/api/agent/v1/artifacts/art-proj/revisions/rev-proj-1/archive.zip", headers: { "x-test-owner": "bob" } })).statusCode, 404);
  assert.equal((await http.inject({ method: "GET", url: "/api/agent/v1/artifacts/art-sub/revisions/rev-sub-1/subtitles?format=srt", headers: { "x-test-owner": "bob" } })).statusCode, 404);
  assert.equal((await http.inject({ method: "GET", url: `/api/agent/v1/blobs/${cand2Ver.blobId}/content?download=1`, headers: { "x-test-owner": "bob" } })).statusCode, 404);

  // === 步骤 4：未采用候选 #2 的 206 Range 预览 + ?download=1 可读中文/候选文件名下载与脱敏安全 ===
  const rangeRes = await http.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${cand2Ver.blobId}/content`,
    headers: { range: "bytes=0-1023" },
  });
  assert.equal(rangeRes.statusCode, 206);
  assert.equal(rangeRes.headers["content-range"], `bytes 0-1023/${cand2Bytes.length}`);
  assert.match(String(rangeRes.headers["content-disposition"]), /^inline/);
  assert.deepEqual(rangeRes.rawPayload, cand2Bytes.subarray(0, 1024));

  const dlCand2Res = await http.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${cand2Ver.blobId}/content?download=1`,
  });
  assert.equal(dlCand2Res.statusCode, 200);
  assert.equal(sha256Of(dlCand2Res.rawPayload), cand2Sha256, "下载原文件 SHA-256 必须与源候选 #2 100% 一致");
  const dispCand2 = String(dlCand2Res.headers["content-disposition"]);
  assert.match(dispCand2, /^attachment;\s*filename="[^"]+";\s*filename\*=UTF-8''/);
  const decodedCand2Name = decodeRfc5987FileName(dispCand2);
  assert.equal(decodedCand2Name, "茶室特写-候选2.mp4");

  const dlDubRes = await http.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${dubBlob.id}/content?download=1`,
  });
  assert.equal(dlDubRes.statusCode, 200);
  assert.equal(decodeRfc5987FileName(String(dlDubRes.headers["content-disposition"])), "片头口播-v1.mp3");

  // 路径穿越与响应头注入消毒验证
  const dlUnsafeRes = await http.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${cand2Ver.blobId}/content?download=1&filename=${encodeURIComponent("../../secret/茶室\r\nX-Evil:1.exe")}`,
  });
  assert.equal(dlUnsafeRes.statusCode, 200);
  const unsafeDisp = String(dlUnsafeRes.headers["content-disposition"]);
  assert.equal(/[\r\n]/.test(unsafeDisp), false);
  const decodedUnsafe = decodeRfc5987FileName(unsafeDisp)!;
  assert.equal(decodedUnsafe.includes(".."), false);
  assert.equal(decodedUnsafe.includes("/"), false);
  assert.match(decodedUnsafe, /\.mp4$/, "真实媒体扩展名不得被查询参数篡改");

  // === 步骤 5：新建对话 B -> UI librarySelections 带入未采用候选 #2 + 日常口语 Pi 调 import_library_asset 复用未采用候选 #3 混剪出新片（0 外部调用、0 积分、对话 A 100% 只读未变） ===
  const convAArtifactCountBefore = (db.prepare("SELECT COUNT(*) FROM artifacts WHERE conversation_id = ?").pluck().get(convA.id) as number);
  const convARevisionCountBefore = (db.prepare(
    "SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE a.conversation_id = ?",
  ).pluck().get(convA.id) as number);

  const convB = runtime.service.createConversation(owner, { commandId: cmd(), title: "新作品零积分二创" }).conversation;
  let workBId = "";
  let cand2ImportedRef: { artifactId: string; revisionId: string } | null = null;
  let cand3ImportedRef: { artifactId: string; revisionId: string } | null = null;
  let mixRunId = "";

  // 5a) 通过真实 HTTP POST /messages 携带 UI librarySelections 选入未采用候选 #2，并让 Pi 在同一对话中创建新作品 + 调 list_library_assets/import_library_asset 复用未采用候选 #3 + 免费本地 edit_video(direct) 混剪出片！
  let turnCallbackErr: unknown = null;
  const wrapStep = <T,>(fn: (ctx: T) => ReturnType<typeof fauxAssistantMessage>) => (ctx: T) => {
    try {
      return fn(ctx);
    } catch (error) {
      turnCallbackErr = error;
      throw error;
    }
  };
  runtime.host.faux!.setResponses([
    wrapStep(() => fauxAssistantMessage([
      fauxToolCall("start_work", asJsonArgs({ title: "二次剪辑新片" })),
      fauxToolCall("list_library_assets", asJsonArgs({ query: "茶室特写", mediaKind: "video" })),
    ])),
    wrapStep(ctx => {
      const works = db.prepare("SELECT id FROM works WHERE conversation_id = ?").pluck().all(convB.id) as string[];
      workBId = works[0]!;
      const snapB = runtime.service.snapshot(owner, convB.id);
      const importedCand2Head = snapB.artifacts.items.find(item => {
        const rev = runtime.service.readRevision(owner, item.id, item.revisionId);
        return rev.content.format === "media" && rev.content.blobId === cand2Ver.blobId;
      });
      assert.ok(importedCand2Head, "UI librarySelections 必须将未采用候选 #2 物化进对话 B");
      cand2ImportedRef = { artifactId: importedCand2Head.id, revisionId: importedCand2Head.revisionId };

      const listRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(listRes.isError, false);
      const listJson = JSON.parse((listRes.content[0] as { text: string }).text) as {
        items: Array<{ title: string; versions: Array<{ versionLabel: string; ref: LibrarySelection extends { ref: infer R } ? R : unknown }> }>;
      };
      const teaFlowItem = listJson.items.find(i => i.title === "茶室特写");
      assert.ok(teaFlowItem, `list_library_assets 必须能查到茶室特写原片组，实际返回: ${JSON.stringify(listJson.items.map(i => i.title))}`);
      const foundCand3 = teaFlowItem.versions.find(v => v.versionLabel.includes("候选 #3"))!;
      assert.ok(foundCand3, "list_library_assets 必须能查到未采用候选 #3");

      return fauxAssistantMessage([
        fauxToolCall("import_library_asset", asJsonArgs({
          workId: workBId,
          ref: foundCand3.ref,
        })),
      ]);
    }),
    wrapStep(ctx => {
      const impRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const impText = (impRes.content[0] as { text: string }).text;
      assert.equal(impRes.isError, false, `日常口语调 import_library_asset 复用候选 #3 不得被正则误拒: ${impText}`);
      const impJson = JSON.parse(impText.slice(impText.indexOf("{"))) as { artifactId: string; revisionId: string; blobId: string };
      assert.equal(impJson.blobId, cand3Ver.blobId);
      cand3ImportedRef = { artifactId: impJson.artifactId, revisionId: impJson.revisionId };
      return fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs({
          action: "direct",
          workId: workBId,
          clips: [
            { source: cand2ImportedRef!, startMs: 0, endMs: 3000 },
            { source: cand3ImportedRef, startMs: 0, endMs: 3000 },
          ],
        })),
      ]);
    }),
    wrapStep(ctx => {
      const editRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const editText = (editRes.content[0] as { text: string }).text;
      assert.equal(editRes.isError, false, `本地零积分混剪候选 #2 + #3 失败: ${editText}`);
      const parsed = JSON.parse(editText.slice(editText.indexOf("{"))) as { runId: string };
      mixRunId = parsed.runId;
      return fauxAssistantMessage("已用你之前留存的候选 2 和候选 3 零积分拼出新片。");
    }),
  ]);

  const msgBody: MessageInput = {
    commandId: cmd(),
    text: "帮我建个新作品，把刚才带过来的茶室镜头，再配上上次茶室特写里那条没用上的候选 3，直接帮我剪成一段 6 秒新片看看",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    librarySelections: [{ kind: "library_asset", ref: cand2Ver.ref }],
  };
  const sendRes = await http.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${convB.id}/messages`,
    headers: HEADERS,
    payload: msgBody,
  });
  assert.equal(sendRes.statusCode, 202);
  await waitIdle(runtime, convB.id);
  if (turnCallbackErr) throw turnCallbackErr;

  assert.ok(mixRunId, "必须成功受理本地免费混剪运行");
  // 执行本地 FFmpeg 混剪运行
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convB.id);

  const mixedRun = runtime.service.getRun(owner, mixRunId);
  assert.equal(mixedRun.state, "succeeded");
  const mixedProbe = await probeVideoFile(runtime.service.readBlob(owner, mixedRun.operations[0]!.media!.blobId).path);
  assert.equal(mixedProbe.videoDurationMs, 6000);

  // 核心经济与隔离红线校验：外部生成调用 = 0 新增、积分消耗 = 0 新增、对话 A 100% 只读未变、素材库 0 条 library_import 影子重复！
  assert.equal(flowCreateCalls, 1, "跨会话复用候选 #2 和 #3 严禁新增任何外部供应商生成调用");
  assert.equal(flowCreditsBilled, 60, "跨会话复用候选 #2 和 #3 严禁新增任何积分消耗");
  assert.equal(db.prepare("SELECT COUNT(*) FROM artifacts WHERE conversation_id = ?").pluck().get(convA.id), convAArtifactCountBefore);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE a.conversation_id = ?").pluck().get(convA.id),
    convARevisionCountBefore,
  );
  // 再次查默认素材库：仍只有原来的 5 条 L1（不因 library_import 刷屏，新生成的 L2 本地剪辑草稿也被折叠，localDraftCount 变为 2！）
  const afterReusePage = (await http.inject({ method: "GET", url: "/api/agent/v1/library/assets" })).json() as LibraryAssetPage;
  assert.equal(afterReusePage.items.length, defaultPage.items.length, "library_import 影子与新 L2 本地剪辑草稿均不得污染默认 L1 素材墙");
  assert.equal(afterReusePage.localDraftCount, 2, "新对话本地剪辑草稿应计入可展开 L2 折叠计数");
});

test("2. sanitizeDownloadBaseName 与 buildReadableMediaFileName 严格消毒密钥、路径穿越、控制符与重复扩展名", () => {
  assert.equal(sanitizeDownloadBaseName("../../etc/passwd"), "etc passwd");
  assert.equal(sanitizeDownloadBaseName("茶室特写.mp4"), "茶室特写");
  assert.equal(sanitizeDownloadBaseName("token sk-1234567890abcdef 镜头\r\n"), "token 镜头");
  assert.equal(
    buildReadableMediaFileName({ title: "茶室特写.mp4", versionTag: "候选2", mimeType: "video/mp4" }),
    "茶室特写-候选2.mp4",
  );
  assert.equal(
    buildReadableMediaFileName({ title: "片头口播", versionTag: "v1", mimeType: "audio/mpeg" }),
    "片头口播-v1.mp3",
  );
});
