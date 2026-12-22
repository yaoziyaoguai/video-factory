import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { readWorkDirectorMemoryRow } from "../src/server/agent/director/work-memory.js";
import { probeImageFile, probeVideoFile } from "../src/server/agent/media-probe.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import type { AgentRuntimeOptions } from "../src/server/agent/assembly.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import type { MediaOutboundPolicy } from "../src/shared/agent/generated/contracts.js";

// G3-1 真实媒体输入：read_artifact 给模型的是真实媒体而不是"我看到了"的口头声明——
// 图片回真实图像块；视频未给时间点时回头/中/尾三个代表帧并写明已看范围；
// 给了 frameTimesMs 只抽对应时间画面。音频不装听感，只回可证实事实。
// 验证看模型实际输入（toolResult 内容块），媒体用真实 ffmpeg 产物。
// 断言一律在回合结束后针对捕获的内容块进行：Faux response 回调里抛错会被运行时
// 吞掉、只把回合变成 failed，看不到具体差异。

const run = promisify(execFile);
let sequence = 0;
const cmd = () => `g31-${++sequence}`;
const clock = () => "2026-11-08T00:00:00.000Z";

const FAUX_TEXT_ENTRY = { binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline-fixture", configurationRevisionId: "g31-read-media" },
  name: "Faux 文本模型", kind: "text" as const, features: ["chat", "tools"], availability: "configured" as const,
  verificationNote: "离线 Faux 文本", isDefault: true };

async function setup(): Promise<{ runtime: AgentRuntime; conversationId: string; blobs: ProductionBlobs; directory: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-g31-"));
  const runtime = await createAgentRuntime({
    dataDir: directory, skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY], defaultModelId: FAUX_TEXT_MODEL, clock, catalog: () => ({}),
  } satisfies AgentRuntimeOptions);
  const conversationId = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "读媒体" }).conversation.id;
  return { runtime, conversationId, blobs: runtime.production!.blobs, directory };
}

interface Ref { artifactId: string; revisionId: string; digest: string; filePath: string; durationMs: number | null }

async function mediaRevision(
  blobs: ProductionBlobs, runtime: AgentRuntime, conversationId: string, file: string,
  mimeType: "image/png" | "video/mp4" | "audio/mpeg", durationMs: number | null,
  originKind: "delivered" | "library_import" | "production_output" | "user_upload" = "delivered",
): Promise<Ref> {
  const bytes = await readFile(file);
  const blob = blobs.persist("local-owner", conversationId, bytes, mimeType, durationMs);
  const content = { format: "media", blobId: blob.id, mimeType, durationMs };
  const artifactId = newAgentId("art"), revisionId = newAgentId("rev"), now = clock();
  const db = runtime.database;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)")
    .run(artifactId, conversationId, "local-owner", "媒体片段",
      mimeType === "image/png" ? "image" : mimeType === "video/mp4" ? "video" : "audio", revisionId,
      (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM artifacts WHERE conversation_id=?").get(conversationId) as { n: number }).n, now, now);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,origin_kind,created_at) VALUES(?,?,1,NULL,?,?,?,?)")
    .run(revisionId, artifactId, digestOf(content), canonicalJson(content), originKind, now);
  db.prepare("UPDATE artifacts SET head_revision_id=? WHERE id=?").run(revisionId, artifactId);
  return { artifactId, revisionId, digest: blob.digest, filePath: blobs.filePath(blob.digest), durationMs };
}

async function send(
  runtime: AgentRuntime, conversationId: string,
  steps: (ReturnType<typeof fauxAssistantMessage> | ((context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>))[],
  text = "请查看",
  extra?: { mediaOutboundPolicy?: MediaOutboundPolicy },
) {
  runtime.host.faux!.setResponses(steps);
  const sent = await runtime.service.sendMessage("local-owner", conversationId, {
    commandId: cmd(), text, target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
    ...(extra?.mediaOutboundPolicy ? { mediaOutboundPolicy: extra.mediaOutboundPolicy } : {}),
  });
  for (let i = 0; i < 300 && runtime.service.snapshot("local-owner", conversationId).activeRequestId; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(runtime.service.snapshot("local-owner", conversationId).activeRequestId, null, "回合应已结束");
  const request = runtime.database.prepare("SELECT state FROM requests WHERE id=?").get(sent.receipt.requestId) as { state: string };
  const messages = runtime.database.prepare("SELECT role,state,text FROM messages WHERE request_id=? ORDER BY created_seq").all(sent.receipt.requestId) as { role: string; state: string; text: string }[];
  assert.equal(request.state, "completed", JSON.stringify(messages));
}

type ToolPart = { type: string; text?: string; data?: string; mimeType?: string };
type CapturedParts = { isError: boolean; parts: ToolPart[] };
const partsOf = (context: TranscriptContext): CapturedParts => {
  const result = context.messages.filter(message => message.role === "toolResult").at(-1)!;
  return { isError: result.isError, parts: result.content as ToolPart[] };
};
const textsOf = (parts: ToolPart[]) => parts.filter(part => part.type === "text").map(part => part.text ?? "");
const imagesOf = (parts: ToolPart[]) => parts.filter(part => part.type === "image");
const describeParts = (captured: CapturedParts) => JSON.stringify({
  isError: captured.isError,
  texts: textsOf(captured.parts),
  images: imagesOf(captured.parts).map(image => ({ mimeType: image.mimeType, bytes: Math.floor((image.data?.length ?? 0) * 3 / 4) })),
});

// 发一次 read_artifact 并返回模型实际收到的 toolResult 内容块；回合终态 completed 由 send 断言。
async function readArtifact(
  runtime: AgentRuntime, conversationId: string,
  input: { artifactId: string; revisionId: string; frameTimesMs?: number[] },
): Promise<CapturedParts> {
  let captured: CapturedParts | undefined;
  await send(runtime, conversationId, [
    fauxAssistantMessage([fauxToolCall("read_artifact", input)]),
    context => {
      captured = partsOf(context);
      return fauxAssistantMessage("看到了。");
    },
  ], "请查看", { mediaOutboundPolicy: "allow_bound_model" });
  if (!captured) throw new Error("捕获回调未执行");
  return captured;
}

it("G3-1 read_artifact：图片回真实图像，视频无时间点回三个代表帧并写明已看范围，指定时间只抽对应画面", { timeout: 180_000 }, async () => {
  const directory = (await mkdtemp(path.join(tmpdir(), "frame-g31-media-")));
  try {
    await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x2e806e:s=160x90:d=1",
      "-frames:v", "1", path.join(directory, "still.png")]);
    await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=duration=1:size=2400x1200:rate=4",
      "-frames:v", "1", path.join(directory, "large.png")]);
    await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=duration=2:size=2400x1200:rate=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(directory, "clip.mp4")]);
    await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-ar", "32000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", path.join(directory, "voice.mp3")]);

    const { runtime, conversationId, blobs, directory: runtimeDirectory } = await setup();
    try {
      const imageRef = await mediaRevision(blobs, runtime, conversationId, path.join(directory, "still.png"), "image/png", null);
      const largeImageRef = await mediaRevision(blobs, runtime, conversationId, path.join(directory, "large.png"), "image/png", null);
      const clipFacts = await probeVideoFile(path.join(directory, "clip.mp4"));
      const videoRef = await mediaRevision(blobs, runtime, conversationId, path.join(directory, "clip.mp4"), "video/mp4", clipFacts.durationMs);
      const audioRef = await mediaRevision(blobs, runtime, conversationId, path.join(directory, "voice.mp3"), "audio/mpeg", 1000);

      // 图片：模型收到的是真实图像字节，不是描述。小图在 SDK 限内直通原字节。
      const imageBase64 = (await readFile(imageRef.filePath)).toString("base64");
      const smallImage = await readArtifact(runtime, conversationId, { artifactId: imageRef.artifactId, revisionId: imageRef.revisionId });
      {
        const images = imagesOf(smallImage.parts);
        assert.equal(smallImage.isError, false, describeParts(smallImage));
        assert.equal(images.length, 1, describeParts(smallImage));
        assert.equal(images[0]!.mimeType, "image/png");
        assert.equal(images[0]!.data, imageBase64, "小图直通原图字节");
        assert.equal(textsOf(smallImage.parts).length, 0, "小图未缩放，不带尺寸映射说明");
      }

      // 大图必须经 Pi 公共缩放能力进入模型，并携带原图/显示尺寸坐标说明。
      const largeCaptured = await readArtifact(runtime, conversationId, { artifactId: largeImageRef.artifactId, revisionId: largeImageRef.revisionId });
      {
        const images = imagesOf(largeCaptured.parts);
        assert.equal(largeCaptured.isError, false, describeParts(largeCaptured));
        assert.equal(images.length, 1, describeParts(largeCaptured));
        assert.match(textsOf(largeCaptured.parts).join("\n"), /original 2400x1200, displayed at 1280x640/, describeParts(largeCaptured));
        const largeImagePath = path.join(directory, "presented-large-image");
        await writeFile(largeImagePath, Buffer.from(images[0]!.data!, "base64"));
        const largeImageFacts = await probeImageFile(largeImagePath);
        assert.deepEqual([largeImageFacts.width, largeImageFacts.height], [1280, 640], "大图实际字节是缩放后尺寸");
        assert.ok(images[0]!.data!.length <= 256 * 1024, "模型输入的单图 base64 不超过 256KiB");

        // 单独核对 hook 之前保存的真实工具输出，避免发送投影掩盖 read_artifact 的旧策略。
        const sessionRoot = path.join(runtimeDirectory, "pi-sessions", conversationId);
        const sessionFile = (await readdir(sessionRoot, { recursive: true })).find(file => file.endsWith(".jsonl"))!;
        const rawResult = SessionManager.open(path.join(sessionRoot, sessionFile)).buildSessionContext().messages
          .filter(message => message.role === "toolResult" && message.toolName === "read_artifact").at(-1)!;
        assert.equal(rawResult.role, "toolResult");
        if (rawResult.role !== "toolResult") throw new Error("缺少原始 read_artifact 结果");
        const rawImage = rawResult.content.find(block => block.type === "image")!;
        assert.ok(rawImage.data.length <= 256 * 1024, "工具原始输出也使用同一 base64 预算");
        assert.equal(rawImage.data, images[0]!.data, "发送投影保留已经合规的图片字节");
        await writeFile(largeImagePath, Buffer.from(rawImage.data, "base64"));
        const rawImageFacts = await probeImageFile(largeImagePath);
        assert.deepEqual([rawImageFacts.width, rawImageFacts.height], [1280, 640], "hook 之前工具原始输出已经是小图");
      }

      // 视频未给时间点：头/中/尾三个代表帧，写明已看范围与总时长，不声称看过完整视频。
      // 尾代表帧取视频轨最后一帧：固定 0.9×时长会落在最后一帧之后，整个读取会报错。
      const intervalMs = Math.round(1000 / clipFacts.frameRate!);
      const lastFrameMs = clipFacts.videoDurationMs - intervalMs;
      const expectedTimes = [Math.round(clipFacts.videoDurationMs * 0.1), Math.round(clipFacts.videoDurationMs * 0.5), lastFrameMs];
      const frames = await readArtifact(runtime, conversationId, { artifactId: videoRef.artifactId, revisionId: videoRef.revisionId });
      {
        const texts = textsOf(frames.parts);
        const images = imagesOf(frames.parts);
        assert.equal(frames.isError, false, describeParts(frames));
        assert.match(texts[0]!, /^已看范围：头\/中\/尾 3 个代表帧（总时长 \d+ms）；要核对具体画面时用 frameTimesMs 指定毫秒时间点。$/, describeParts(frames));
        const labels = texts.flatMap(text => {
          const match = /^t=(\d+)ms（代表帧）$/.exec(text);
          return match ? [match[1]!] : [];
        });
        assert.deepEqual(labels, expectedTimes.map(String), `代表帧时间点应为 ${expectedTimes.join("/")}ms`);
        assert.equal(texts.filter(text => /original 2400x1200, displayed at 1280x640/.test(text)).length, 3, "每帧都带视频原始画布的尺寸映射说明");
        assert.equal(images.length, 3, describeParts(frames));
        assert.ok(images.every(image => (image.mimeType === "image/png" || image.mimeType === "image/jpeg") && (image.data?.length ?? 0) > 0), describeParts(frames));
        assert.equal(new Set(images.map(image => image.data)).size, 3, "三个时间点抽出的是不同画面");
        for (const [index, image] of images.entries()) {
          const file = path.join(directory, `presented-frame-${index}`);
          await writeFile(file, Buffer.from(image.data!, "base64"));
          const facts = await probeImageFile(file);
          assert.deepEqual([facts.width, facts.height], [1280, 640], `代表帧 ${index} 在 FFmpeg 限尺寸后经 SDK 缩放`);
        }
      }

      // 指定时间点：只抽对应画面，不再带代表帧标注与已看范围说明。
      const explicit = await readArtifact(runtime, conversationId, { artifactId: videoRef.artifactId, revisionId: videoRef.revisionId, frameTimesMs: [1000] });
      {
        const texts = textsOf(explicit.parts);
        const images = imagesOf(explicit.parts);
        assert.equal(explicit.isError, false, describeParts(explicit));
        assert.deepEqual(texts.filter(text => text.startsWith("t=")), ["t=1000ms"], "只带指定时间点标注");
        assert.equal(texts.some(text => text.includes("（代表帧）") || text.startsWith("已看范围")), false, "指定帧不冒充代表帧范围");
        assert.equal(texts.filter(text => /original 2400x1200, displayed at 1280x640/.test(text)).length, 1, describeParts(explicit));
        assert.equal(images.length, 1, "只抽一帧");
        assert.ok((images[0]!.data?.length ?? 0) > 0);
      }

      // 音频：不装听感，只回可证实事实（内容为修订事实 JSON），不出现图像块。
      const audio = await readArtifact(runtime, conversationId, { artifactId: audioRef.artifactId, revisionId: audioRef.revisionId });
      {
        assert.equal(audio.isError, false, describeParts(audio));
        assert.equal(imagesOf(audio.parts).length, 0, "音频没有图像块可给");
        assert.match(textsOf(audio.parts).join(""), /audio\/mpeg/, "回的是修订事实");
      }
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("read_artifact：30fps 视频的末帧毫秒取整不使整次看帧失败", async () => {
  const { runtime, conversationId, blobs, directory } = await setup();
  try {
    const file = path.join(directory, "30fps.mp4");
    await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=3:size=160x90:rate=30",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
    const video = await mediaRevision(blobs, runtime, conversationId, file, "video/mp4", 3000);
    const ref = { artifactId: video.artifactId, revisionId: video.revisionId };
    await readArtifact(runtime, conversationId, { ...ref, frameTimesMs: [500] });
    // local_only 下严禁读帧，且后续回合不重新发送先前历史图像块
    {
      let blocked = false;
      let historicFrames = -1;
      await send(runtime, conversationId, [
        ctx => {
          historicFrames = ctx.messages.filter(m => m.role === "toolResult").flatMap(m => m.content).filter(c => c.type === "image").length;
          return fauxAssistantMessage([fauxToolCall("read_artifact", { ...ref, frameTimesMs: [500] })]);
        },
        ctx => {
          const result = partsOf(ctx);
          blocked = result.isError && !imagesOf(result.parts).length;
          return fauxAssistantMessage("未读取画面。");
        },
      ], "仅做本地粗剪", { mediaOutboundPolicy: "local_only" });
      assert.equal(blocked, true, "local_only 下必须拒绝 read_artifact 读帧");
      assert.equal(historicFrames, 0, "后续回合不重新发送先前的授权帧");
    }
    const defaults = await readArtifact(runtime, conversationId, { artifactId: video.artifactId, revisionId: video.revisionId });
    const explicit = await readArtifact(runtime, conversationId, {
      artifactId: video.artifactId, revisionId: video.revisionId, frameTimesMs: [0, 1500, 2967],
    });
    for (const result of [defaults, explicit]) {
      assert.equal(result.isError, false, describeParts(result));
      assert.equal(imagesOf(result.parts).length, 3, describeParts(result));
      assert.ok(textsOf(result.parts).some(text => text.startsWith("t=2966ms")), "末帧标签说明实际抽帧位置，不声称精确落在 2967ms");
    }
    assert.equal(imagesOf(defaults.parts).at(-1)!.data, imagesOf(explicit.parts).at(-1)!.data, "默认和指定末段时间点读到同一真实末帧");
    const beyond = await readArtifact(runtime, conversationId, {
      artifactId: video.artifactId, revisionId: video.revisionId, frameTimesMs: [3500],
    });
    assert.equal(beyond.isError, true, "超出视频时长的请求不能伪装成末帧成功");
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("read_artifact 确定性媒体出站网关：allow_bound_model 无需暗号直接读帧落收据，local_only 与未勾选跨会话 library_import 零外发", async () => {
  const { runtime, conversationId, blobs, directory } = await setup();
  try {
    const file = path.join(directory, "gate.mp4");
    await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=3:size=160x90:rate=10",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
    const video = await mediaRevision(blobs, runtime, conversationId, file, "video/mp4", 3000, "delivered");
    const libVideo = await mediaRevision(blobs, runtime, conversationId, file, "video/mp4", 3000, "library_import");
    const ref = { artifactId: video.artifactId, revisionId: video.revisionId };
    const libRef = { artifactId: libVideo.artifactId, revisionId: libVideo.revisionId };

    // 同步建一条字幕修订，验证 allow_bound_model 与 local_only 策略。
    const subArtId = newAgentId("art"), subRevId = newAgentId("rev"), now = clock();
    const subContent = { format: "subtitles" as const, source: ref, alignment: "asr_word" as const, stylePreset: "clean_bottom" as const,
      cues: [{ startMs: 0, endMs: 1000, text: "测试字幕" }] };
    runtime.database.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)")
      .run(subArtId, conversationId, "local-owner", "测试字幕", "script", subRevId, 99, now, now);
    runtime.database.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,origin_kind,created_at) VALUES(?,?,1,NULL,?,?,?,?)")
      .run(subRevId, subArtId, digestOf(subContent), canonicalJson(subContent), "delivered", now);

    const receiptWorkId = createWork(runtime.database, now, { ownerId: "local-owner", conversationId }, "读帧收据作品").id;
    runtime.database.prepare("UPDATE artifacts SET work_id = ? WHERE id IN (?, ?)").run(receiptWorkId, video.artifactId, libVideo.artifactId);
    const readReceipts = () => readWorkDirectorMemoryRow(runtime.database, "local-owner", conversationId, receiptWorkId)?.memory.evidenceReceipts ?? [];

    const callWithText = async (
      text: string,
      target: { artifactId: string; revisionId: string },
      frameTimesMs?: number[],
      mediaOutboundPolicy?: MediaOutboundPolicy,
    ): Promise<CapturedParts> => {
      let captured: CapturedParts | undefined;
      await send(runtime, conversationId, [
        fauxAssistantMessage([fauxToolCall("read_artifact", { ...target, ...(frameTimesMs ? { frameTimesMs } : {}) })]),
        context => {
          captured = partsOf(context);
          return fauxAssistantMessage("完成。");
        },
      ], text, mediaOutboundPolicy ? { mediaOutboundPolicy } : undefined);
      return captured!;
    };

    // 1) 默认 allow_bound_model：无需“允许看画面”暗号，自然口语即可直接抽代表帧或指定时间帧并持久落 SQLite 收据
    for (const text of ["帮我处理一下这条素材", "看看这条16:9的90秒视频", "剪成节奏更紧凑的版本"]) {
      const res = await callWithText(text, ref);
      assert.equal(res.isError, false, `${text}: ${describeParts(res)}`);
      assert.equal(imagesOf(res.parts).length, 3, `${text} 应返回 3 个代表帧`);
    }
    const explicitOk = await callWithText("看两个画面点", ref, [1000, 2000]);
    assert.equal(explicitOk.isError, false, describeParts(explicitOk));
    assert.equal(imagesOf(explicitOk.parts).length, 2);
    assert.equal(readReceipts().at(-1)?.visualAuthMode, "full");
    assert.ok((readReceipts().at(-1)?.sampledTimesMs ?? []).includes(1000));
    assert.ok((readReceipts().at(-1)?.sampledTimesMs ?? []).includes(2000));

    // 2) local_only 策略下严格物理零外发（视频、字幕均拒绝，0 图外发，不落新收据）
    const countBeforeLocalOnly = readReceipts().length;
    const localOnlyVideo = await callWithText("请看这段视频的画面", ref, [1000], "local_only");
    assert.equal(localOnlyVideo.isError, true, "local_only 下必须拒绝视频读帧");
    assert.equal(imagesOf(localOnlyVideo.parts).length, 0);
    const localOnlySub = await callWithText("请看字幕", { artifactId: subArtId, revisionId: subRevId }, undefined, "local_only");
    assert.equal(localOnlySub.isError, true, "local_only 下必须拒绝字幕外发");
    assert.equal(readReceipts().length, countBeforeLocalOnly, "被拒读帧绝不可落新收据");

    // 3) 未经 UI 选择器勾选的跨会话 library_import 在 allow_bound_model 下依然严禁外发画面
    const libBlocked = await callWithText("请看这个作品库素材", libRef, [1000], "allow_bound_model");
    assert.equal(libBlocked.isError, true, "未经 UI 勾选的跨会话 library_import 必须拒绝外发画面");
    assert.equal(imagesOf(libBlocked.parts).length, 0);

    // 4) allow_bound_model 下正常读取同作品字幕修订放行
    const subOk = await callWithText("核对一下字幕内容", { artifactId: subArtId, revisionId: subRevId }, undefined, "allow_bound_model");
    assert.equal(subOk.isError, false, describeParts(subOk));
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
