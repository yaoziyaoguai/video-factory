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
import { assessMediaReadGate } from "../src/server/agent/pi-tools.js";
import { probeImageFile, probeVideoFile } from "../src/server/agent/media-probe.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import type { AgentRuntimeOptions } from "../src/server/agent/assembly.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";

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
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)")
    .run(revisionId, artifactId, digestOf(content), canonicalJson(content), now);
  db.prepare("UPDATE artifacts SET head_revision_id=? WHERE id=?").run(revisionId, artifactId);
  return { artifactId, revisionId, digest: blob.digest, filePath: blobs.filePath(blob.digest), durationMs };
}

async function send(
  runtime: AgentRuntime, conversationId: string,
  steps: (ReturnType<typeof fauxAssistantMessage> | ((context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>))[],
  text = "请查看",
) {
  runtime.host.faux!.setResponses(steps);
  const sent = await runtime.service.sendMessage("local-owner", conversationId, {
    commandId: cmd(), text, target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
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
  ]);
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
    for (const [text, times] of [["仅做本地粗剪，不要外发", [500]], ["请查看 1 秒画面", [1000, 2000]], ["普通聊天", []], ["请查看分镜脚本，聊聊文案", []],
      ["看看文案，先不剪辑", []], ["别看视频，只核对文字", []], ["只要本地剪辑，看看能否收停顿", []]] as const) {
      let blocked = false;
      let historicFrames = -1;
      await send(runtime, conversationId, [
        ctx => {
          historicFrames = ctx.messages.filter(m => m.role === "toolResult").flatMap(m => m.content).filter(c => c.type === "image").length;
          return fauxAssistantMessage([fauxToolCall("read_artifact", { ...ref, ...(times.length ? {frameTimesMs: [...times]} : {}) })]);
        },
        ctx => {
          const result = partsOf(ctx);
          blocked = result.isError && !imagesOf(result.parts).length;
          return fauxAssistantMessage("未读取画面。");
        },
      ], text);
      assert.equal(blocked, true, text);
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

it("read_artifact 读帧门：区分时长/画幅比例与精确采样时刻，严守禁读与歧义保守边界", async () => {
  const { runtime, conversationId, blobs, directory } = await setup();
  try {
    const file = path.join(directory, "gate.mp4");
    await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=3:size=160x90:rate=10",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
    const video = await mediaRevision(blobs, runtime, conversationId, file, "video/mp4", 3000);
    const ref = { artifactId: video.artifactId, revisionId: video.revisionId };

    // 同步建一条字幕修订，验证“视频的字幕”与视频读帧互相隔离。
    const subArtId = newAgentId("art"), subRevId = newAgentId("rev"), now = clock();
    const subContent = { format: "subtitles" as const, source: ref, alignment: "asr_word" as const, stylePreset: "clean_bottom" as const,
      cues: [{ startMs: 0, endMs: 1000, text: "测试字幕" }] };
    runtime.database.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)")
      .run(subArtId, conversationId, "local-owner", "测试字幕", "script", subRevId, 99, now, now);
    runtime.database.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)")
      .run(subRevId, subArtId, digestOf(subContent), canonicalJson(subContent), now);

    const callWithText = async (
      text: string,
      target: { artifactId: string; revisionId: string },
      frameTimesMs?: number[],
    ): Promise<CapturedParts> => {
      let captured: CapturedParts | undefined;
      await send(runtime, conversationId, [
        fauxAssistantMessage([fauxToolCall("read_artifact", { ...target, ...(frameTimesMs ? { frameTimesMs } : {}) })]),
        context => {
          captured = partsOf(context);
          return fauxAssistantMessage("完成。");
        },
      ], text);
      return captured!;
    };

    // 1) 时长与画幅比例不误当采样时刻：允许默认头/中/尾代表帧。
    for (const text of [
      "看看这条90秒视频",
      "检查15秒样片",
      "看看这条16:9的90秒视频",
      "检查15秒样片，16:9",
      "检查 9:16 竖屏 15 秒样片",
      "看看这条时长 90 秒、比例 16:9 的成片",
    ]) {
      const res = await callWithText(text, ref);
      assert.equal(res.isError, false, `${text}: ${describeParts(res)}`);
      assert.equal(imagesOf(res.parts).length, 3, `${text} 应返回 3 个代表帧`);
    }

    // 2) 明确第 X 秒 / 列表秒 / 时间码（含与时长、比例同句）：仅允许所指定时刻，禁止缺省代表帧或越界时刻。
    for (const [text, okTimes, badTimes] of [
      ["看看这条90秒视频的第1秒", [1000], [1000, 2000]],
      ["请查看视频的第0.5、1、2秒", [500, 1000, 2000], [500, 1500]],
      ["看看这条16:9视频 00:01 和 00:02 的画面", [1000, 2000], [1000, 1500]],
      ["检查 0:01.5 画面", [1500], [2000]],
      ["检查 00:00:02 的帧", [2000], [1000]],
      ["看看第 0 秒画面", [0], [1000]],
    ] as const) {
      const ok = await callWithText(text, ref, [...okTimes]);
      assert.equal(ok.isError, false, `${text} 合法时刻应通过: ${describeParts(ok)}`);
      assert.equal(imagesOf(ok.parts).length, okTimes.length, text);

      const omitted = await callWithText(text, ref);
      assert.equal(omitted.isError, true, `${text} 省略 frameTimesMs 必须拒绝`);
      assert.equal(imagesOf(omitted.parts).length, 0);

      const extra = await callWithText(text, ref, [...badTimes]);
      assert.equal(extra.isError, true, `${text} 越界时刻 ${badTimes.join(",")} 必须拒绝`);
      assert.equal(imagesOf(extra.parts).length, 0);
    }

    // 3) 禁读/不外发、只看字幕/不要看画面、中文序数、区间/模糊时刻、畸形冒号与未授权聊天：全部保守拒绝且零图外发。
    for (const [text, times] of [
      ["不要外发，看看这条90秒视频", undefined],
      ["我不想把视频发给模型，请在本地看看画面", undefined],
      ["不希望把视频传给云端，看看15秒样片", undefined],
      ["只看字幕，不要看画面", undefined],
      ["禁止读取，检查第1秒画面", [1000]],
      ["请勿抽帧，看看15秒样片", undefined],
      ["仅本地粗剪，检查16:9样片", undefined],
      ["看看这条视频的第十秒", undefined],
      ["看看第三秒和第五秒画面", [1000]],
      ["请查看视频的第1秒、2", [1000]],
      ["看看镜头 1、2 秒画面", [2000]],
      ["看看第 2 帧画面", undefined],
      ["看看 2 到 1 秒的画面", [1000]],
      ["看看前2秒视频", undefined],
      ["检查最后1秒样片", undefined],
      ["看看第1秒左右画面", [1000]],
      ["看看 1:5 画面", [1000]],
      ["看看 00:65 画面", [1000]],
      ["看看这条视频，检查 9:16", undefined],
      ["聊聊这条16:9的90秒视频", undefined],
      ["看看文案，15秒样片待会儿再说", undefined],
      ["看看这条90秒视频的字幕", undefined],
      ["看看第1秒和第2秒的字幕", [1000]],
    ] as const) {
      const blocked = await callWithText(text, ref, times ? [...times] : undefined);
      assert.equal(blocked.isError, true, `${text} 应被读帧门拒绝`);
      assert.equal(imagesOf(blocked.parts).length, 0, `${text} 拒绝后不得外发图像`);
    }

    // 3b) 明确合法时间区间（由 P0 审片按范围自动抽帧需求取代旧区间禁止）：区间内指定帧与自动按范围抽帧允许，越界时刻仍拒绝。
    for (const [text, okTimes, badTimes] of [
      ["看看 1 到 2 秒的画面", [1000, 2000], [500, 2500]],
      ["看看 00:01-00:02 画面", [1000, 2000], [500]],
    ] as const) {
      const explicitOk = await callWithText(text, ref, [...okTimes]);
      assert.equal(explicitOk.isError, false, `${text} 区间内显式时刻应通过: ${describeParts(explicitOk)}`);
      assert.equal(imagesOf(explicitOk.parts).length, okTimes.length, text);

      const autoRangeOk = await callWithText(text, ref);
      assert.equal(autoRangeOk.isError, false, `${text} 省略 frameTimesMs 应按授权区间自动抽代表帧: ${describeParts(autoRangeOk)}`);
      assert.ok(imagesOf(autoRangeOk.parts).length >= 1 && imagesOf(autoRangeOk.parts).length <= 8, text);

      const outOfRange = await callWithText(text, ref, [...badTimes]);
      assert.equal(outOfRange.isError, true, `${text} 区间外越界时刻必须拒绝`);
      assert.equal(imagesOf(outOfRange.parts).length, 0, `${text} 越界拒绝不得外发图像`);
    }

    // 4) 字幕边界：时长与比例及“只看字幕不要看画面”允许读字幕；全局不外发或带精确采样时刻的字幕请求仍保守拒绝。
    const subOk = await callWithText("看看这条90秒视频的字幕，16:9", { artifactId: subArtId, revisionId: subRevId });
    assert.equal(subOk.isError, false, describeParts(subOk));
    const subOnlyOk = await callWithText("只看字幕，不要看画面", { artifactId: subArtId, revisionId: subRevId });
    assert.equal(subOnlyOk.isError, false, describeParts(subOnlyOk));
    const subNoUpload = await callWithText("不要外发，只看字幕", { artifactId: subArtId, revisionId: subRevId });
    assert.equal(subNoUpload.isError, true, "全局禁止外发必须同时拦截字幕读取");
    const subTimed = await callWithText("看看第1秒的字幕", { artifactId: subArtId, revisionId: subRevId });
    assert.equal(subTimed.isError, true, "指定时刻读取字幕仍保守拒绝");

    // 5) 纯函数快速核对常见长视频时间码、列表秒数、中文序数与隐私边界。
    assert.deepEqual(assessMediaReadGate("看看这条16:9的90秒视频，看 01:15 和第 3.5 秒", "video"), {
      restricted: false, requested: true, allowedTimesMs: [75_000, 3_500], ambiguousTime: false,
    });
    assert.deepEqual(assessMediaReadGate("请查看视频的第3、5、7秒", "video"), {
      restricted: false, requested: true, allowedTimesMs: [3_000, 5_000, 7_000], ambiguousTime: false,
    });
    assert.deepEqual(assessMediaReadGate("看看这条视频的第十秒", "video"), {
      restricted: false, requested: true, allowedTimesMs: [], ambiguousTime: true,
    });
    assert.equal(assessMediaReadGate("我不想把视频发给模型，请在本地看看画面", "video").restricted, true);
    assert.equal(assessMediaReadGate("只看字幕，不要看画面", "video").restricted, true);
    assert.equal(assessMediaReadGate("只看字幕，不要看画面", "subtitles").restricted, false);
    assert.equal(assessMediaReadGate("不要外发，只看字幕", "subtitles").restricted, true);
    assert.deepEqual(assessMediaReadGate("检查 9:16 竖屏 15 秒样片", "video"), {
      restricted: false, requested: true, allowedTimesMs: [], ambiguousTime: false,
    });
    assert.equal(assessMediaReadGate("看看这条视频，检查 9:16", "video").allowedTimesMs[0], 556_000);
    const rangeGate = assessMediaReadGate("看看 01:05-01:10 画面", "video");
    assert.equal(rangeGate.ambiguousTime, false);
    assert.deepEqual(rangeGate.allowedRangesMs, [{ startMs: 65_000, endMs: 70_000 }]);
    assert.equal(assessMediaReadGate("看看 01:10-01:05 画面", "video").ambiguousTime, true);

    // 6) 回指/处置同一短句强绑定目标时长剥离（有无 1080p/横屏规格均通用，不枚举体裁名词，严守前后禁区、裸量词与仅看画拦截）。
    for (const text of [
      "把原来那条约90秒的1080p导览片做完，注意人物一致、说话口型、工牌穿帮、配乐音量和字幕。允许用本次素材必要的缩略图和对白片段给当前模型核对",
      "把原来那条约90秒的导览片做完，允许用本次素材必要的缩略图和对白片段给当前模型核对",
      "把那一条约90秒的导览片做完，允许用本次素材必要的缩略图给当前模型核对",
      "把上一支约45秒的1080p访谈样稿完成，允许使用必要缩略图给当前模型核对",
      "把上支约45秒的访谈样稿完成，允许使用必要缩略图给当前模型核对",
      "把这一支约45秒的访谈样稿完成，允许使用必要缩略图给当前模型核对",
      "把这条2分钟的横屏演示做完，检查画面",
      "把这条2分钟的演示做完，核对画面",
      "将上回那条约60秒的宣传稿交付，检查画面",
      "把原来那条约90秒的16:9导览片做完，看看画面",
    ]) {
      const res = await callWithText(text, ref);
      assert.equal(res.isError, false, `${text}: ${describeParts(res)}`);
      assert.equal(imagesOf(res.parts).length, 3, `${text} 仅剥离成片时长，应返回 3 个代表帧`);
    }

    // “把这条2分钟的横屏演示做完，检查素材配图”只剥时长、不把 2 分钟误当 120s 时刻，同时保持原 requested 合同不放宽。
    const demoGate = assessMediaReadGate("把这条2分钟的横屏演示做完，检查素材配图", "video");
    assert.equal(demoGate.restricted, false);
    assert.equal(demoGate.ambiguousTime, false);
    assert.deepEqual(demoGate.allowedTimesMs, []);
    assert.equal(demoGate.allowedRangesMs, undefined);

    // 同句独立指定精确时刻或区间：剥离目标时长后仍严格保留精确限制（含 read_artifact 真实越界拒绝）。
    const pointOk = await callWithText("把原来那条约90秒的导览片做完，请看第 1 秒画面", ref, [1000]);
    assert.equal(pointOk.isError, false, describeParts(pointOk));
    assert.equal(imagesOf(pointOk.parts).length, 1);
    assert.equal((await callWithText("把原来那条约90秒的导览片做完，请看第 1 秒画面", ref)).isError, true, "同句指定第 1 秒时省略 frameTimesMs 仍须拒绝");
    assert.equal((await callWithText("把原来那条约90秒的导览片做完，请看第 1 秒画面", ref, [2000])).isError, true, "同句指定第 1 秒时越界时刻仍须拒绝");

    assert.deepEqual(assessMediaReadGate("把原来那条约90秒的导览片做完，请看第 5 秒画面", "video").allowedTimesMs, [5_000]);
    assert.deepEqual(assessMediaReadGate("把上支约45秒的访谈样稿完成，请看 3–7秒 的画面", "video").allowedRangesMs, [{ startMs: 3_000, endMs: 7_000 }]);
    const mixedGate = assessMediaReadGate("把这条2分钟的演示做完，检查第 5 秒和 3–7秒 的画面", "video");
    assert.equal(mixedGate.ambiguousTime, false);
    assert.deepEqual(mixedGate.allowedTimesMs, [5_000]);
    assert.deepEqual(mixedGate.allowedRangesMs, [{ startMs: 3_000, endMs: 7_000 }]);

    // 仅看画、裸规格、裸量词与画面/帧/时间点禁区绝不扩范围或吞掉精确时刻。
    for (const [text, expectedMs] of [
      ["看上一条第12秒的画面", [12_000]],
      ["把这条12秒的画面修好", [12_000]],
      ["把这条12秒的画面做完，看看画面", [12_000]],
      ["查看第12秒的1080p画面", [12_000]],
      ["查看12秒的1080p画面", [12_000]],
      ["查看这条12秒的1080p画面", [12_000]],
      ["查看这条12秒的横屏演示", [12_000]],
      ["看看上一支12秒的1080p画面", [12_000]],
      ["把那条5秒处的演示做完，看看画面", [5_000]],
    ] as const) {
      const gate = assessMediaReadGate(text, "video");
      assert.equal(gate.ambiguousTime, false, text);
      assert.deepEqual(gate.allowedTimesMs, [...expectedMs], `${text} 必须严格保留精确时刻限制`);
    }

    // 前后/开头、倒序、歧义、仅看画回指与裸量词约数仍须保守拦截为 ambiguousTime。
    for (const text of [
      "看看一条约10秒的画面",
      "看看原来那条约90秒的导览片",
      "把一条约10秒的导览片做完，看看画面",
      "把这条前5秒的演示做完，看看画面",
      "把这条开头5秒的演示做完，看看画面",
      "把原来那条约90秒的导览片做完，看看前5秒画面",
      "把原来那条约90秒的导览片做完，看看开头3秒画面",
      "把原来那条约90秒的导览片做完，看看 7 到 3 秒画面",
      "把这条 7-3 秒的演示做完，看看画面",
      "把原来那条约90秒的导览片做完，看看第10秒左右画面",
    ]) {
      const gate = assessMediaReadGate(text, "video");
      assert.equal(gate.ambiguousTime, true, `${text} 必须判定为歧义/非法时间`);
      const blocked = await callWithText(text, ref);
      assert.equal(blocked.isError, true, `${text} 必须被读帧门拒绝`);
      assert.equal(imagesOf(blocked.parts).length, 0);
    }

    // 禁止外发与仅本地约束始终优先于时长剥离与正向缩略图允许。
    for (const text of [
      "不要外发，把原来那条约90秒的导览片做完，允许用本次素材必要的缩略图和对白片段给当前模型核对",
      "仅本地处理，把上支约45秒的访谈样稿完成，允许使用必要缩略图给当前模型核对",
    ]) {
      assert.equal(assessMediaReadGate(text, "video").restricted, true, text);
      const blocked = await callWithText(text, ref);
      assert.equal(blocked.isError, true, `${text} 禁外发必须优先拦截`);
      assert.equal(imagesOf(blocked.parts).length, 0);
    }
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
