import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { probeImageFile, probeVideoFile } from "../src/server/agent/media-probe.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { admitLocalIntent } from "./helpers/tool-args.js";
import { DEFAULT_ARK_VIDEO_PROFILE, arkVideoCatalogEntry, mediaBinding } from "../src/server/agent/media-config.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { parseCreationState, requireWork, writeWorkState } from "../src/server/agent/creative-work.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import type { ProductionIntent, ReviewInputInput } from "../src/shared/agent/generated/contracts.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import type { AgentRuntime } from "../src/server/agent/assembly.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import type { UploadMime, UploadReceipt } from "../src/shared/agent/generated/contracts.js";
import { newAgentId } from "../src/server/agent/util.js";
import { hashBlobSha256, Sha256 } from "../src/client/agent/sha256.js";

const run = promisify(execFile);
const origin = "http://frame-upload.test",
  owner = "local-owner";
describe("CAP-04 会话素材上传、Pi 与本地合成", () => {
  let dir: string,
    base: string,
    runtime: AgentRuntime,
    app: ReturnType<typeof buildFrameApp>,
    conversationId: string,
    revision: number;
  const binding = mediaBinding(DEFAULT_ARK_VIDEO_PROFILE, "test-images");
  const receipts = new Map<UploadMime, UploadReceipt>();
  const inputs: [string, UploadMime][] = [
    ["jpg", "image/jpeg"],
    ["png", "image/png"],
    ["webp", "image/webp"],
    ["mp4", "video/mp4"],
    ["mov", "video/quicktime"],
    ["webm", "video/webm"],
    ["mp3", "audio/mpeg"],
    ["wav", "audio/wav"],
  ];
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "frame-upload-"));
    for (const [ext, mime] of inputs) {
      if (ext === "webp") {
        // 极小的无损 WebP 原件；测试机只需要解码器。
        await writeFile(
          path.join(dir, "source.webp"),
          Buffer.from(
            "UklGRj4AAABXRUJQVlA4TDEAAAAvf8JZAA/wS+zzsD90dv5jCWoaSYFwgH+11NTfRPR/AmphzejkP/7jv7HD//zP/w9EAA==",
            "base64",
          ),
        );
        continue;
      }
      const av = mime.startsWith("audio"),
        image = mime.startsWith("image");
      const args = [
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        av ? "sine=frequency=480:duration=0.45" : "testsrc2=s=640x360:r=24:d=1.25",
      ];
      await run("ffmpeg", [
        ...args,
        ...(image ? ["-frames:v", "1"] : []),
        ...(ext === "webm" ? ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"] : []),
        path.join(dir, "source." + ext),
      ]);
    }
    runtime = await buildLocalRuntime(path.join(dir, "state"), undefined, {
      ["video:" + binding.modelId]: arkVideoCatalogEntry(DEFAULT_ARK_VIDEO_PROFILE, binding),
    });
    app = buildFrameApp({ agent: { service: runtime.service, resolveOwner: () => owner, uiOrigin: origin } });
    base = await app.listen({ host: "127.0.0.1", port: 0 });
    const cnv = runtime.service.createConversation(owner, { commandId: "init-upload", title: "素材创作" }).conversation;
    conversationId = cnv.id;
    revision = cnv.revision;
  });
  after(async () => {
    await app?.close();
    await runtime?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  function upload(
    name: string,
    file: Blob,
    commandId: string,
    expectedRevision: number,
    referer = origin,
    target = conversationId,
  ) {
    const form = new FormData();
    form.append("commandId", commandId);
    form.append("expectedRevision", String(expectedRevision));
    form.append("rights", "owned_or_licensed");
    form.append("file", file, name);
    return fetch(`${base}/api/agent/v1/conversations/${target}/uploads`, {
      method: "POST",
      headers: { origin: referer, "x-video-factory-request": "studio" },
      body: form,
    });
  }

  it("八种真实文件逐字节可读，视频首帧、授权、序号和重放有据可查", async () => {
    for (const [ext, mime] of inputs) {
      const file = path.join(dir, "source." + ext),
        bytes = await openAsBlob(file, { type: mime }),
        commandId = "send-" + ext;
      const response = await upload("素材." + ext, bytes, commandId, revision);
      const data = (await response.json()) as UploadReceipt;
      assert.equal(response.status, 201, JSON.stringify(data));
      assert.equal(data.attachment.facts.sizeBytes, (await stat(file)).size);
      assert.equal(data.attachment.mimeType, mime);
      assert.equal(data.conversation.revision, revision + 1);
      const replay = await upload("素材." + ext, bytes, commandId, revision);
      assert.equal(replay.status, 201);
      assert.deepEqual(await replay.json(), data);
      const artifact = runtime.service.readRevision(
        owner,
        data.attachment.source.artifactId,
        data.attachment.source.revisionId,
      );
      assert.ok(artifact.content.format === "media");
      assert.equal(artifact.content.sources?.[0]?.provider, "user_upload");
      assert.equal(artifact.content.sources?.[0]?.licenseUrl, null);
      const media = await fetch(`${base}/api/agent/v1/blobs/${data.attachment.blobId}/content`);
      assert.deepEqual(Buffer.from(await media.arrayBuffer()), await readFile(file));
      if (mime.startsWith("video")) {
        const frame = data.attachment.facts.firstFrame!;
        assert.equal(frame.width, 640);
        assert.equal(frame.height, 360);
        assert.equal(runtime.service.readBlob(owner, frame.blobId).digest, frame.digest);
        assert.equal(runtime.service.readBlob(owner, frame.blobId).mime_type, "image/jpeg");
      }
      receipts.set(mime, data);
      revision = data.conversation.revision;
    }
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n, 0);
  });

  it("手机 HEVC、旋转元数据、VFR、无声 MOV 的预览与原件分开；拒绝伪装及 HDR", async () => {
    const video = path.join(dir, "portrait.mov"), rotated = path.join(dir, "rotated.mov");
    await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2", "-vf", "select='if(lt(t,1),not(mod(n,2)),1)'", "-fps_mode", "vfr",
      "-c:v", "libx265", "-x265-params", "pools=1", "-preset", "ultrafast", "-tag:v", "hvc1", video]);
    await run("ffmpeg", ["-v", "error", "-display_rotation", "90", "-i", video, "-c", "copy", rotated]);
    const response = await upload("手机.MOV", await openAsBlob(rotated, { type: "application/octet-stream" }), "phone", revision);
    const receipt = await response.json() as UploadReceipt;
    assert.equal(response.status, 201, JSON.stringify(receipt));
    revision = receipt.conversation.revision;
    const { facts, blobId } = receipt.attachment;
    assert.deepEqual([facts.width, facts.height, facts.hasAudio], [360, 640, false]);
    assert.ok(facts.previewBlobId && facts.previewBlobId !== blobId);
    assert.deepEqual(await readFile(runtime.service.readBlob(owner, blobId).path), await readFile(rotated));
    const preview = await probeVideoFile(runtime.service.readBlob(owner, facts.previewBlobId).path);
    assert.deepEqual([preview.width, preview.height, preview.hasAudio, preview.h264Preview], [360, 640, false, true]);
    const fake = await upload("fake.mov", await openAsBlob(path.join(dir, "source.mp4")), "false-mov", revision);
    assert.equal(fake.status, 400);
    const hdr = path.join(dir, "hdr.mov");
    await run("ffmpeg", ["-v", "error", "-i", video, "-c:v", "libx264", "-x264-params", "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc", hdr]);
    const rejected = await upload("hdr.mov", await openAsBlob(hdr), "hdr", revision);
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /HDR/);
  });

  it("错误格式、来源、旧版本、命令冲突与消息归属，均在持久写前拒绝", async () => {
    const stats = () =>
      ["artifacts", "artifact_revisions", "production_blobs", "command_receipts", "requests", "events"].map(
        (t) => (runtime.database.prepare("SELECT COUNT(*) AS n FROM " + t).get() as { n: number }).n,
      );
    const before = stats();
    for (const text of ["ordinary text", "a broken container", "a picture header only"]) {
      const res = await upload("broken.mp4", new Blob([text], { type: "video/mp4" }), newAgentId("cmd"), revision);
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { code: string }).code, "INVALID_INPUT");
    }
    const bytes = await openAsBlob(path.join(dir, "source.png"), { type: "image/png" });
    assert.equal((await upload("x.png", bytes, "stale-upload", revision - 1)).status, 409);
    assert.equal((await upload("renamed.png", bytes, "send-png", 2)).status, 409);
    assert.equal((await upload("x.png", bytes, "other-origin", revision, "https://different.invalid")).status, 403);
    assert.equal((await upload("empty.png", new Blob([], { type: "image/png" }), "empty-file", revision)).status, 400);
    assert.deepEqual(stats(), before);
    const other = runtime.service.createConversation(owner, {
      commandId: "other-upload",
      title: "其他对话",
    }).conversation;
    const count = stats();
    assert.throws(
      () =>
        runtime.service.sendMessage(owner, other.id, {
          commandId: "wrong-room",
          text: "看附件",
          mode: "new",
          target: null,
          skillId: null,
          steerRequestId: null,
          proposalRef: null,
          uploads: [receipts.get("image/png")!.attachment.source],
        }),
      { code: "NOT_FOUND" },
    );
    assert.deepEqual(stats(), count);
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
  });

  it("图片、音频、视频实际超过各自上限一字节时，清理输入且拒绝入库", async () => {
    for (const [name, mime, megabytes] of [
      ["large.png", "image/png", 30],
      ["large.wav", "audio/wav", 100],
      ["large.mp4", "video/mp4", 512],
    ] as const) {
      const file = path.join(dir, name);
      await writeFile(file, "");
      await truncate(file, megabytes * 1024 * 1024 + 1);
      const response = await upload(name, await openAsBlob(file, { type: mime }), "limit-" + name, revision);
      const body = (await response.json()) as { code: string };
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(body.code, "INVALID_INPUT");
      assert.equal(runtime.service.snapshot(owner, conversationId).conversation.revision, revision);
      assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
      await rm(file);
    }
  });
  it("图片进入 Pi 原生视觉块，视频与音频随本条消息带入真实元数据", async () => {
    const uploads = ["image/webp", "video/mp4", "audio/wav"].map(
      (mime) => receipts.get(mime as UploadMime)!.attachment,
    );
    let captured: TranscriptContext["messages"] = [];
    runtime.host.faux!.setResponses([
      (ctx) => {
        captured = ctx.messages;
        return fauxAssistantMessage("已查看所附素材。");
      },
    ]);
    const { receipt } = await runtime.service.sendMessage(owner, conversationId, {
      commandId: "see-upload",
      text: "",
      mode: "new",
      target: null,
      skillId: null,
      steerRequestId: null,
      proposalRef: null,
      uploads: uploads.map((a) => a.source),
    });
    for (let i = 0; i < 250 && runtime.service.snapshot(owner, conversationId).activeRequestId; i++)
      await new Promise((r) => setTimeout(r, 20));
    const msg = runtime.service.snapshot(owner, conversationId).messages.items.find((m) => m.id === receipt.messageId)!;
    assert.equal(msg.state, "completed");
    assert.deepEqual(msg.uploads, uploads);
    assert.deepEqual(
      msg.references.artifacts,
      uploads.map((a) => a.source),
    );
    const visual: import("@earendil-works/pi-ai").ImageContent[] = [];
    for (const message of captured) {
      if (Array.isArray(message.content)) for (const part of message.content) if (part.type === "image") visual.push(part);
    }
    assert.equal(visual.length, 1);
    const modelImage = path.join(dir, "from-pi");
    await writeFile(modelImage, Buffer.from(visual[0]!.data, "base64"));
    const decoded = await probeImageFile(modelImage);
    assert.deepEqual([decoded.width, decoded.height], [640, 360]);
    const transcript = JSON.stringify(captured);
    assert.ok(transcript.includes(uploads[1]!.blobId));
    assert.ok(transcript.includes("sampleRate"));
    assert.ok(transcript.includes("firstFrame"));
  });
  it("上传的实拍、品牌图片和干声直接混剪，实际成片有声且来源可追溯", async () => {
    const scope = { ownerId: owner, conversationId },
      work = seedConfirmedWork(runtime.database, "2026-11-01T00:00:00.000Z", scope);
    const attachments = (["video/mp4", "image/webp", "audio/wav"] as const).map(
      (mime) => receipts.get(mime)!.attachment,
    );
    const refs = attachments.map((a) => ({
      kind: "artifact_revision" as const,
      ...a.source,
      digest: runtime.service.readRevision(owner, a.source.artifactId, a.source.revisionId).digest,
    }));
    const { run: admitted } = await admitLocalIntent(runtime, scope, {
      workId: work.workId,
      title: "实拍混剪",
      scope: "本地原件",
      purpose: "production",
      inputSources: refs,
      reviewInputs: [work.reviewInput],
      outputTarget: finalVideoTarget(),
      operations: [
        {
          kind: "render",
          model: null,
          operationId: "mix",
          outputSlot: "movie",
          maxCreateAttempts: 1,
          inputs: refs,
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 800, originalGain: 0.4 },
              { kind: "image", inputSlot: 1, durationMs: 800 },
            ],
            segmentIds: ["live", "brand"],
            narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
          },
        },
      ],
      finalOutput: { operationId: "mix", outputSlot: "movie" },
      maxSpend: { currency: "CNY", amountMinor: 0 },
    });
    for (let i = 0; i < 8 && runtime.service.getRun(owner, admitted.id).state !== "succeeded"; i++)
      await runtime.worker!.pollOnce();
    const result = runtime.service.getRun(owner, admitted.id);
    assert.equal(result.state, "succeeded", JSON.stringify(result.issue));
    const out = result.outputRevisions.at(-1)!;
    const { content } = runtime.service.readRevision(owner, out.artifactId, out.revisionId);
    assert.ok(content.format === "media");
    const facts = await probeVideoFile(runtime.service.readBlob(owner, content.blobId).path);
    assert.ok(facts.hasAudio);
    assert.ok(Math.abs(facts.durationMs - 1600) < 65);
    assert.equal(content.sources?.filter((source) => source.provider === "user_upload").length, 3);
  });
  it("两个请求并发上传时同一命令只登记一次，同版本的不同命令只有一个能提交", async () => {
    const file = await openAsBlob(path.join(dir, "source.jpg"), { type: "image/jpeg" });
    const send = (cmd: string, rev: number) => upload("新照片.jpg", file, cmd, rev);
    const start = runtime.service.snapshot(owner, conversationId).conversation.revision;
    const [a, b] = await Promise.all([send("same-new", start), send("same-new", start)]);
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.deepEqual(await a.json(), await b.json());
    const statuses = await Promise.all([send("race-1", start + 1), send("race-2", start + 1)]);
    assert.deepEqual(statuses.map((r) => r.status).sort(), [201, 409]);
    revision = start + 2;
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
  });

  it("分镜 v1 按准确认可自动绑定首帧；旧稿认可不会放行 v2，原视频首帧可直接进入提案", async () => {
    const scope = { ownerId: owner, conversationId },
      db = runtime.database,
      now = "2026-11-01T00:00:00.000Z";
    const work = seedConfirmedWork(db, now, scope);
    const picture = receipts.get("image/png")!.attachment,
      blob = runtime.service.readBlob(owner, picture.blobId);
    const id = newAgentId("art"),
      groupId = newAgentId("grp"),
      itemId = newAgentId("item");
    db.prepare(
      "INSERT INTO artifacts(id,owner_id,conversation_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'image',0,?,?,?)",
    ).run(id, owner, conversationId, "分镜 2", nextSeq(db, "artifacts", conversationId), now, now);
    function draft(base: string | null) {
      const row = insertRevision(
        db,
        now,
        getArtifactRow(db, owner, id)!,
        base,
        {
          title: "分镜 2",
          kind: "image",
          content: { format: "media", blobId: blob.id, mimeType: "image/png", durationMs: null },
        },
        null,
        "production_output",
      );
      const source = { kind: "artifact_revision" as const, artifactId: id, revisionId: row.id, digest: row.digest };
      const current = requireWork(db, owner, conversationId, work.workId),
        state = parseCreationState(current);
      const group = state.groups.find((g) => g.id === groupId);
      if (group) {
        group.items[0]!.draft = source;
        group.revision++;
      } else
        state.groups.push({
          id: groupId,
          title: "画面",
          nextIntent: null,
          revision: 1,
          items: [
            {
              id: itemId,
              label: "分镜 2",
              required: false,
              role: "storyboard",
              draft: source,
              approved: null,
              confirmationId: null,
              approvedAt: null,
            },
          ],
        });
      writeWorkState(db, now, current, state);
      return source;
    }
    const first = draft(null),
      prompt = { kind: "text" as const, text: "摄像机缓缓向前" };
    const intent: ProductionIntent = {
      workId: work.workId,
      title: "分镜镜头",
      scope: "按画稿制作",
      purpose: "draft",
      reviewInputs: [],
      inputSources: [first],
      outputTarget: finalVideoTarget(),
      operations: [
        {
          kind: "video",
          operationId: "shot",
          outputSlot: "movie",
          model: binding,
          maxCreateAttempts: 1,
          parameters: {
            aspectRatio: "16:9",
            durationSeconds: 5,
            resolution: "720p",
            audioMode: "none",
            firstFrameSlot: 1,
          },
          inputs: [prompt, first],
        },
      ],
      finalOutput: { operationId: "shot", outputSlot: "movie" },
      maxSpend: { currency: "CNY", amountMinor: 2000 },
    };
    const prepare = (spec: ProductionIntent) =>
      runtime.service.prepareProposal(owner, conversationId, { commandId: newAgentId("cmd"), spec });
    const candidate = (await prepare(intent)).proposal;
    assert.equal(candidate.acceptanceBlocker?.code, "INPUT_APPROVAL_REQUIRED");
    const before = (db.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n;
    assert.throws(
      () =>
        runtime.service.acceptProposal(owner, candidate.id, {
          commandId: "block-unapproved",
          proposalDigest: candidate.digest,
        }),
      { code: "PROPOSAL_STALE" },
    );
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n, before);
    await runtime.service.sendMessage(owner, conversationId, {
      commandId: "approve-board",
      text: "认可分镜",
      target: null,
      skillId: null,
      mode: "new",
      steerRequestId: null,
      proposalRef: null,
      reviewConfirmation: { workId: work.workId, groupId, items: [{ itemId, source: first }], action: "approve" },
    });
    const record = parseCreationState(requireWork(db, owner, conversationId, work.workId)).groups.find(
      (g) => g.id === groupId,
    )!.items[0]!;
    const approval: ReviewInputInput = { groupId, itemId, source: first, confirmationId: record.confirmationId! };
    const video = intent.operations[0];
    assert.ok(video.kind === "video");
    const { firstFrameSlot: _, ...plain } = video.parameters;
    const auto = (
      await prepare({
        ...intent,
        reviewInputs: [approval],
        inputSources: [],
        operations: [{ ...video, parameters: plain, inputs: [prompt] }],
      })
    ).proposal;
    assert.equal(auto.acceptanceBlocker, null);
    const frozen = auto.spec.operations[0];
    assert.ok(frozen.kind === "video");
    assert.equal(frozen.parameters.firstFrameSlot, 1);
    assert.deepEqual(frozen.inputs[1], first);
    const second = draft(first.revisionId);
    const blocked = (
      await prepare({ ...intent, inputSources: [second], operations: [{ ...video, inputs: [prompt, second] }] })
    ).proposal;
    assert.equal(blocked.acceptanceBlocker?.code, "INPUT_APPROVAL_REQUIRED");
    assert.equal(runtime.service.readProposal(owner, auto.id).acceptanceBlocker, null);
    const source = {
      kind: "artifact_revision" as const,
      ...picture.source,
      digest: runtime.service.readRevision(owner, picture.source.artifactId, picture.source.revisionId).digest,
    };
    const current = requireWork(db, owner, conversationId, work.workId),
      state = parseCreationState(current);
    const board = state.groups.find((g) => g.id === groupId)!.items[0]!;
    board.draft = source;
    writeWorkState(db, now, current, state);
    const { proposal: uploadedDraft } = await prepare({
      ...intent,
      inputSources: [source],
      operations: [{ ...video, inputs: [prompt, source] }],
    });
    assert.equal(uploadedDraft.acceptanceBlocker?.code, "INPUT_APPROVAL_REQUIRED");
    const raw = { kind: "blob" as const, blobId: blob.id, digest: blob.digest };
    const { proposal: sharedBlob } = await prepare({
      ...intent,
      inputSources: [],
      operations: [{ ...video, inputs: [prompt, raw] }],
    });
    assert.equal(sharedBlob.acceptanceBlocker?.code, "INPUT_APPROVAL_REQUIRED");
    const still = receipts.get("video/mp4")!.attachment.facts.firstFrame!;
    const { proposal: fromUpload } = await prepare({
      ...intent,
      inputSources: [],
      operations: [{ ...video, inputs: [prompt, { kind: "blob", blobId: still.blobId, digest: still.digest }] }],
    });
    assert.equal(fromUpload.acceptanceBlocker, null);
    await assert.rejects(
      prepare({
        ...intent,
        inputSources: [first],
        operations: [{ ...video, parameters: { ...plain, lastFrameSlot: 1 } }],
      }),
      { code: "CAPABILITY_UNAVAILABLE" },
    );
  });

  it("大视频并发分片上传支持断点续传、过期版本秒级重提交、取消清理与跨会话隔离", async () => {
    // 构造超过 512 KiB 的真实 MP4，确保按 256 KiB 分片切成至少 3 片并验证中文文件名与逐字节完整还原。
    const largeMp4 = path.join(dir, "chunk-source.mp4");
    await run("ffmpeg", [
      "-y", "-nostdin", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k",
      largeMp4,
    ]);
    const rawBytes = await readFile(largeMp4);
    assert.ok(rawBytes.length > 512 * 1024, `expected >512KiB fixture, got ${rawBytes.length}`);
    const chunkSize = 256 * 1024;
    const fileName = "谷歌_Antigravity___swarm.mp4";
    const jsonHeaders = {
      "content-type": "application/json",
      origin,
      "x-video-factory-request": "studio",
    };

    // 1. 超过 1024 MiB 上限在 init 阶段即 0 字节拦截。
    const tooLarge = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: "chunk-too-large",
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName,
        mimeType: "video/mp4",
        sizeBytes: 1024 * 1024 * 1024 + 1,
        chunkSize,
      }),
    });
    assert.equal(tooLarge.status, 400);

    // 2. 初始化分片会话，先传第 0 片再重复 init 验证断点续传返回 uploadedChunks: [0]。
    const cmdId = "chunk-resume-cmd";
    const initRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: cmdId,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName,
        mimeType: "video/mp4",
        sizeBytes: rawBytes.length,
        chunkSize,
      }),
    });
    assert.equal(initRes.status, 201);
    const session = (await initRes.json()) as {
      uploadId: string;
      chunkSize: number;
      totalChunks: number;
      uploadedChunks: number[];
    };
    assert.ok(session.totalChunks >= 3);
    assert.deepEqual(session.uploadedChunks, []);

    // 错误来源或长度不符的分片必须被拒绝。
    const badOriginChunk = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session.uploadId}/chunks/0`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          origin: "https://evil.invalid",
          "x-video-factory-request": "studio",
        },
        body: rawBytes.subarray(0, chunkSize),
      },
    );
    assert.equal(badOriginChunk.status, 403);

    const shortChunk = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session.uploadId}/chunks/0`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          origin,
          "x-video-factory-request": "studio",
        },
        body: rawBytes.subarray(0, 128),
      },
    );
    assert.equal(shortChunk.status, 400);

    // 跨会话无法操作此 uploadId。
    const otherConv = runtime.service.createConversation(owner, {
      commandId: "chunk-other-conv",
      title: "隔离会话",
    }).conversation;
    const crossConvRes = await fetch(
      `${base}/api/agent/v1/conversations/${otherConv.id}/upload-sessions/${session.uploadId}/chunks/0`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          origin,
          "x-video-factory-request": "studio",
        },
        body: rawBytes.subarray(0, chunkSize),
      },
    );
    assert.equal(crossConvRes.status, 404);

    // 正常上传第 0 片。
    const putChunk = (index: number) =>
      fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session.uploadId}/chunks/${index}`, {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          origin,
          "x-video-factory-request": "studio",
        },
        body: rawBytes.subarray(index * chunkSize, Math.min(rawBytes.length, (index + 1) * chunkSize)),
      });
    assert.equal((await putChunk(0)).status, 200);

    // 相同 commandId 再次 init 返回已上传分片 [0]；换不同文件尺寸报 409 冲突。
    const resumed = (await (
      await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          commandId: cmdId,
          expectedRevision: revision,
          rights: "owned_or_licensed",
          fileName,
          mimeType: "video/mp4",
          sizeBytes: rawBytes.length,
          chunkSize,
        }),
      })
    ).json()) as { uploadedChunks: number[] };
    assert.deepEqual(resumed.uploadedChunks, [0]);

    const conflict = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: cmdId,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "other.mp4",
        mimeType: "video/mp4",
        sizeBytes: rawBytes.length,
        chunkSize,
      }),
    });
    assert.equal(conflict.status, 409);

    // 并发上传剩余全部分片（乱序/并行）。
    const restIndices = Array.from({ length: session.totalChunks - 1 }, (_, i) => i + 1).reverse();
    const restResponses = await Promise.all(restIndices.map((idx) => putChunk(idx)));
    assert.ok(restResponses.every((res) => res.status === 200));

    // 3. 模拟会话版本过期：complete 返回 409 STALE_REVISION，且分片保留，刷新版本后无需重传直接完成。
    const staleComplete = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: Math.max(1, revision - 1) }),
      },
    );
    if (revision > 1) {
      assert.equal(staleComplete.status, 409);
      assert.equal(((await staleComplete.json()) as { code: string }).code, "STALE_REVISION");
    }

    const currentRev = runtime.service.snapshot(owner, conversationId).conversation.revision;
    const completedRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: currentRev }),
      },
    );
    const receipt = (await completedRes.json()) as UploadReceipt;
    assert.equal(completedRes.status, 201, JSON.stringify(receipt));
    assert.equal(receipt.attachment.facts.fileName, fileName);
    assert.equal(receipt.attachment.facts.sizeBytes, rawBytes.length);
    assert.equal(receipt.attachment.mimeType, "video/mp4");
    assert.equal(receipt.attachment.facts.firstFrame?.width, 1280);
    assert.equal(receipt.attachment.facts.firstFrame?.height, 720);
    const downloaded = await fetch(`${base}/api/agent/v1/blobs/${receipt.attachment.blobId}/content`);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), rawBytes);
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
    revision = receipt.conversation.revision;

    // 4. 取消分片会话立即清理 staging 目录。
    const cancelInit = (await (
      await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          commandId: "chunk-cancel-cmd",
          expectedRevision: revision,
          rights: "owned_or_licensed",
          fileName,
          mimeType: "video/mp4",
          sizeBytes: rawBytes.length,
          chunkSize,
        }),
      })
    ).json()) as { uploadId: string };
    assert.ok((await readdir(runtime.production!.blobs.stagingRoot)).includes(`chunk-${cancelInit.uploadId}`));
    const cancelRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${cancelInit.uploadId}`,
      { method: "DELETE", headers: { origin, "x-video-factory-request": "studio" } },
    );
    assert.equal(cancelRes.status, 204);
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
  });

  it("T3-1/T3-2/T3-3: 4,608,044 字节 WAV 5 分片丢回执 0 字节恢复、前 3 片断流续传与同名同大小异内容 409 冲突拦截", async () => {
    const wavTotalBytes = 4_608_044;
    const chunkSize = 1024 * 1024; // 1 MiB -> 5 分片 (4 * 1,048,576 + 413,740 = 4,608,044)
    const wavA = buildStereo48kWav(wavTotalBytes, 101);
    const wavB = buildStereo48kWav(wavTotalBytes, 202);
    assert.equal(wavA.byteLength, 4_608_044);
    assert.equal(wavB.byteLength, 4_608_044);
    const digestA = createHash("sha256").update(wavA).digest("hex");
    const digestB = createHash("sha256").update(wavB).digest("hex");
    assert.notEqual(digestA, digestB);
    // 与 Node crypto.createHash("sha256") 逐字节对拍校验客户端流式 Sha256 / hashBlobSha256。
    assert.equal(new Sha256().update(wavA).digestHex(), digestA);
    assert.equal(await hashBlobSha256(new Blob([wavA], { type: "audio/wav" })), digestA);
    assert.equal(await hashBlobSha256(new Blob([wavB], { type: "audio/wav" })), digestB);

    const jsonHeaders = {
      "content-type": "application/json",
      origin,
      "x-video-factory-request": "studio",
    };
    const countRows = (table: string) =>
      (runtime.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

    // 非法 digest 格式在 init 阶段立即 400 INVALID_INPUT。
    const badDigestRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: "wav-bad-digest",
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: "not-a-sha256",
      }),
    });
    assert.equal(badDigestRes.status, 400);
    assert.equal(((await badDigestRes.json()) as { code: string }).code, "INVALID_INPUT");

    // —— T3-1: 4,608,044 字节合法 WAV (5 分片) 入库后模拟丢 /complete 响应，同 commandId 重试 0 字节恢复 ——
    const t31Cmd = "t3-1-wav-lost-receipt";
    const revBeforeT31 = runtime.service.snapshot(owner, conversationId).conversation.revision;
    const artifactsBeforeT31 = countRows("artifacts");
    assert.equal(revBeforeT31, revision);

    const init1Res = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t31Cmd,
        expectedRevision: revBeforeT31,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestA,
      }),
    });
    assert.equal(init1Res.status, 201);
    const session1 = (await init1Res.json()) as {
      uploadId: string;
      chunkSize: number;
      totalChunks: number;
      uploadedChunks: number[];
      completedReceipt?: UploadReceipt;
    };
    assert.equal(session1.totalChunks, 5);
    assert.deepEqual(session1.uploadedChunks, []);
    assert.equal(session1.completedReceipt, undefined);
    const receiptUrl = `${base}/api/agent/v1/conversations/${conversationId}/uploads/${t31Cmd}`;
    assert.equal((await fetch(`${receiptUrl}?digest=${digestA}`)).status, 404);

    let round1Chunks = 0;
    let round1BodyBytes = 0;
    for (let idx = 0; idx < session1.totalChunks; idx++) {
      const slice = wavA.subarray(idx * chunkSize, Math.min(wavTotalBytes, (idx + 1) * chunkSize));
      const putRes = await fetch(
        `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session1.uploadId}/chunks/${idx}`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            origin,
            "x-video-factory-request": "studio",
          },
          body: slice,
        },
      );
      assert.equal(putRes.status, 200);
      round1Chunks += 1;
      round1BodyBytes += slice.byteLength;
    }
    assert.equal(round1Chunks, 5);
    assert.equal(round1BodyBytes, 4_608_044);

    const complete1Res = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session1.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: revBeforeT31, digest: digestA }),
      },
    );
    assert.equal(complete1Res.status, 201);
    const receipt1 = (await complete1Res.json()) as UploadReceipt;
    assert.equal(receipt1.attachment.facts.fileName, "voice.wav");
    assert.equal(receipt1.attachment.facts.sizeBytes, 4_608_044);
    assert.equal(receipt1.attachment.mimeType, "audio/wav");
    assert.equal(receipt1.attachment.durationMs, 24_000);
    assert.equal(receipt1.conversation.revision, revBeforeT31 + 1);
    const artifactsAfterRound1 = countRows("artifacts");
    const blobsAfterRound1 = countRows("production_blobs");
    const receiptsAfterRound1 = countRows("command_receipts");
    const eventsAfterRound1 = countRows("events");
    assert.equal(artifactsAfterRound1, artifactsBeforeT31 + 1);
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);

    const lookedUp = await fetch(`${receiptUrl}?digest=${digestA}`);
    assert.equal(lookedUp.status, 200);
    assert.equal(lookedUp.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await lookedUp.json(), receipt1);
    const wrongFile = await fetch(`${receiptUrl}?digest=${digestB}`);
    assert.equal(wrongFile.status, 409);
    assert.equal((await wrongFile.json() as { code: string }).code, "IDEMPOTENCY_CONFLICT");
    assert.equal((await fetch(`${receiptUrl}?digest=invalid`)).status, 400);
    assert.equal(countRows("artifacts"), artifactsAfterRound1);
    assert.equal(countRows("events"), eventsAfterRound1);
    assert.equal(runtime.service.snapshot(owner, conversationId).conversation.revision, receipt1.conversation.revision);

    // 模拟浏览器丢失上述 /complete 响应后，以同一 commandId、原 expectedRevision 与同一文件重试：
    let round2Chunks = 0;
    let round2BodyBytes = 0;
    const init2Res = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t31Cmd,
        expectedRevision: revBeforeT31,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestA,
      }),
    });
    assert.equal(init2Res.status, 201);
    const session2 = (await init2Res.json()) as {
      uploadId: string;
      chunkSize: number;
      totalChunks: number;
      uploadedChunks: number[];
      completedReceipt?: UploadReceipt;
    };
    assert.equal(session2.uploadId, session1.uploadId);
    assert.equal(session2.totalChunks, 5);
    assert.deepEqual(session2.uploadedChunks, [0, 1, 2, 3, 4]);
    assert.deepEqual(session2.completedReceipt, receipt1);
    // 命中 completedReceipt，客户端不再发任何 PUT /chunks，且服务端未新建任何暂存目录。
    assert.equal(round2Chunks, 0);
    assert.equal(round2BodyBytes, 0);
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
    assert.equal(countRows("artifacts"), artifactsAfterRound1);
    assert.equal(countRows("production_blobs"), blobsAfterRound1);
    assert.equal(countRows("command_receipts"), receiptsAfterRound1);
    assert.equal(countRows("events"), eventsAfterRound1);
    assert.equal(runtime.service.snapshot(owner, conversationId).conversation.revision, revBeforeT31 + 1);

    // 直接重试 POST /complete（携带 expectedRevision + digest）在暂存目录已删除时同样幂等返回原回执。
    const replayCompleteRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session1.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: revBeforeT31, digest: digestA }),
      },
    );
    assert.equal(replayCompleteRes.status, 201);
    assert.deepEqual(await replayCompleteRes.json(), receipt1);
    assert.equal(countRows("artifacts"), artifactsAfterRound1);
    assert.equal(runtime.service.snapshot(owner, conversationId).conversation.revision, revBeforeT31 + 1);

    // 直接重试 POST /complete 若携带不匹配的 digest 则返回 409 IDEMPOTENCY_CONFLICT。
    const conflictCompleteRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${session1.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: revBeforeT31, digest: digestB }),
      },
    );
    assert.equal(conflictCompleteRes.status, 409);
    assert.equal(((await conflictCompleteRes.json()) as { code: string }).code, "IDEMPOTENCY_CONFLICT");

    revision = receipt1.conversation.revision;

    // —— T3-3(a): 前一份已入库后，复用同一 commandId 发送同名同大小但内容不同的 voice.wav -> 409 ——
    const conflictAfterCommitRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          commandId: t31Cmd,
          expectedRevision: revBeforeT31,
          rights: "owned_or_licensed",
          fileName: "voice.wav",
          mimeType: "audio/wav",
          sizeBytes: wavTotalBytes,
          chunkSize,
          digest: digestB,
        }),
      },
    );
    assert.equal(conflictAfterCommitRes.status, 409);
    assert.equal(((await conflictAfterCommitRes.json()) as { code: string }).code, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
    assert.equal(countRows("artifacts"), artifactsAfterRound1);

    // 兼容未传 digest 的旧底层调用方：复用已入库 commandId 但文件名不同时立即 409。
    const legacyConflictRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          commandId: t31Cmd,
          expectedRevision: revBeforeT31,
          rights: "owned_or_licensed",
          fileName: "other-name.wav",
          mimeType: "audio/wav",
          sizeBytes: wavTotalBytes,
          chunkSize,
        }),
      },
    );
    assert.equal(legacyConflictRes.status, 409);
    assert.equal(((await legacyConflictRes.json()) as { code: string }).code, "IDEMPOTENCY_CONFLICT");

    // —— T3-2: 5 分片传完前 3 片中断，用同一 commandId 与同一文件重试，只补传缺失的 2 片并逐字节一致 ——
    const t32Cmd = "t3-2-wav-partial-resume";
    const initPartialRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t32Cmd,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestB,
      }),
    });
    assert.equal(initPartialRes.status, 201);
    const partialSession = (await initPartialRes.json()) as { uploadId: string; totalChunks: number };
    assert.equal(partialSession.totalChunks, 5);

    for (const idx of [0, 1, 2]) {
      const slice = wavB.subarray(idx * chunkSize, Math.min(wavTotalBytes, (idx + 1) * chunkSize));
      const res = await fetch(
        `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${partialSession.uploadId}/chunks/${idx}`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream", origin, "x-video-factory-request": "studio" },
          body: slice,
        },
      );
      assert.equal(res.status, 200);
    }

    const resumedInitRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t32Cmd,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestB,
      }),
    });
    assert.equal(resumedInitRes.status, 201);
    const resumedState = (await resumedInitRes.json()) as {
      uploadId: string;
      uploadedChunks: number[];
      completedReceipt?: UploadReceipt;
    };
    assert.equal(resumedState.uploadId, partialSession.uploadId);
    assert.deepEqual(resumedState.uploadedChunks, [0, 1, 2]);
    assert.equal(resumedState.completedReceipt, undefined);

    const missingIndices = [0, 1, 2, 3, 4].filter(i => !resumedState.uploadedChunks.includes(i));
    assert.deepEqual(missingIndices, [3, 4]);
    let resumedSentBytes = 0;
    for (const idx of missingIndices) {
      const slice = wavB.subarray(idx * chunkSize, Math.min(wavTotalBytes, (idx + 1) * chunkSize));
      const res = await fetch(
        `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${partialSession.uploadId}/chunks/${idx}`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream", origin, "x-video-factory-request": "studio" },
          body: slice,
        },
      );
      assert.equal(res.status, 200);
      resumedSentBytes += slice.byteLength;
    }
    assert.equal(resumedSentBytes, 1_462_316);

    const completePartialRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${partialSession.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: revision, digest: digestB }),
      },
    );
    assert.equal(completePartialRes.status, 201);
    const partialReceipt = (await completePartialRes.json()) as UploadReceipt;
    const downloadedWavB = await fetch(`${base}/api/agent/v1/blobs/${partialReceipt.attachment.blobId}/content`);
    assert.deepEqual(Buffer.from(await downloadedWavB.arrayBuffer()), wavB);
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
    revision = partialReceipt.conversation.revision;

    // —— T3-3(b): 传完前 2 片中断后复用同一 commandId 发同名同大小异内容文件 -> 409 IDEMPOTENCY_CONFLICT ——
    const t33bCmd = "t3-3-partial-swap-conflict";
    const swapInitRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t33bCmd,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestA,
      }),
    });
    assert.equal(swapInitRes.status, 201);
    const swapSession = (await swapInitRes.json()) as { uploadId: string };
    for (const idx of [0, 1]) {
      const slice = wavA.subarray(idx * chunkSize, (idx + 1) * chunkSize);
      const res = await fetch(
        `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${swapSession.uploadId}/chunks/${idx}`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream", origin, "x-video-factory-request": "studio" },
          body: slice,
        },
      );
      assert.equal(res.status, 200);
    }

    const swapConflictRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t33bCmd,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestB,
      }),
    });
    assert.equal(swapConflictRes.status, 409);
    assert.equal(((await swapConflictRes.json()) as { code: string }).code, "IDEMPOTENCY_CONFLICT");

    // 清理上述中断测试会话。
    const cleanSwapRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${swapSession.uploadId}`,
      { method: "DELETE", headers: { origin, "x-video-factory-request": "studio" } },
    );
    assert.equal(cleanSwapRes.status, 204);
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);

    // —— T3-3(c): 合并时分片被篡改导致与 meta.digest 不符 -> 返回 400 INVALID_INPUT 且立即清理损坏暂存目录 ——
    const t33cCmd = "t3-3-tampered-chunk";
    const tamperInitRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t33cCmd,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestA,
      }),
    });
    assert.equal(tamperInitRes.status, 201);
    const tamperSession = (await tamperInitRes.json()) as { uploadId: string; totalChunks: number };
    for (let idx = 0; idx < tamperSession.totalChunks; idx++) {
      // 第 2 片故意混入 wavB 的同长度分片，模拟传输篡改或混拼。
      const source = idx === 2 ? wavB : wavA;
      const slice = source.subarray(idx * chunkSize, Math.min(wavTotalBytes, (idx + 1) * chunkSize));
      const res = await fetch(
        `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${tamperSession.uploadId}/chunks/${idx}`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream", origin, "x-video-factory-request": "studio" },
          body: slice,
        },
      );
      assert.equal(res.status, 200);
    }
    assert.ok((await readdir(runtime.production!.blobs.stagingRoot)).includes(`chunk-${tamperSession.uploadId}`));

    const tamperCompleteRes = await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${tamperSession.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: revision, digest: digestA }),
      },
    );
    assert.equal(tamperCompleteRes.status, 400);
    const tamperError = (await tamperCompleteRes.json()) as { code: string; message: string };
    assert.equal(tamperError.code, "INVALID_INPUT");
    assert.ok(!tamperError.message.includes("分片"));
    assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
    assert.equal(runtime.service.snapshot(owner, conversationId).conversation.revision, revision);

    // —— T3-4: /complete 途中客户端/代理提前断连时后端继续完成入库，随后 GET /uploads/:commandId?digest=... 取回 200 回执 ——
    const wavC = buildStereo48kWav(wavTotalBytes, 91);
    const digestC = createHash("sha256").update(wavC).digest("hex");
    const t34Cmd = "t3-4-complete-disconnect-survives";
    const initCRes = await fetch(`${base}/api/agent/v1/conversations/${conversationId}/upload-sessions`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        commandId: t34Cmd,
        expectedRevision: revision,
        rights: "owned_or_licensed",
        fileName: "voice-c.wav",
        mimeType: "audio/wav",
        sizeBytes: wavTotalBytes,
        chunkSize,
        digest: digestC,
      }),
    });
    assert.equal(initCRes.status, 201);
    const sessionC = (await initCRes.json()) as { uploadId: string; totalChunks: number };
    for (let idx = 0; idx < sessionC.totalChunks; idx++) {
      const slice = wavC.subarray(idx * chunkSize, Math.min(wavTotalBytes, (idx + 1) * chunkSize));
      const res = await fetch(
        `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${sessionC.uploadId}/chunks/${idx}`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream", origin, "x-video-factory-request": "studio" },
          body: slice,
        },
      );
      assert.equal(res.status, 200);
    }
    const dropCtrl = new AbortController();
    const dropTimer = setTimeout(() => dropCtrl.abort(), 5);
    await fetch(
      `${base}/api/agent/v1/conversations/${conversationId}/upload-sessions/${sessionC.uploadId}/complete`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedRevision: revision, digest: digestC }),
        signal: dropCtrl.signal,
      },
    ).catch(() => undefined);
    clearTimeout(dropTimer);

    let recoveredReceipt: { attachment?: { blobId?: string }; conversation?: { revision?: number } } | null = null;
    for (let waitAttempt = 0; waitAttempt < 40; waitAttempt++) {
      const probeRes = await fetch(
        `${base}/api/agent/v1/conversations/${conversationId}/uploads/${encodeURIComponent(t34Cmd)}?digest=${digestC}`,
        { headers: { origin, "x-video-factory-request": "studio" } },
      );
      if (probeRes.status === 200) {
        recoveredReceipt = (await probeRes.json()) as { attachment?: { blobId?: string }; conversation?: { revision?: number } };
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(recoveredReceipt?.attachment?.blobId, "客户端断连后后端 /complete 应完成入库并通过回执查询找回");
    assert.equal(recoveredReceipt.conversation?.revision, revision + 1);
  });
});

function buildStereo48kWav(totalBytes: number, seed: number): Buffer<ArrayBuffer> {
  const dataBytes = totalBytes - 44;
  const buf = Buffer.allocUnsafe(totalBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // 2 channels
  buf.writeUInt32LE(48_000, 24);
  buf.writeUInt32LE(48_000 * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let offset = 44; offset + 1 < totalBytes; offset += 2) {
    const sampleIndex = (offset - 44) >> 1;
    const sample = (((sampleIndex * (seed * 19 + 5)) + seed * 1009) & 0x3fff) - 0x2000;
    buf.writeInt16LE(sample, offset);
  }
  return buf;
}
