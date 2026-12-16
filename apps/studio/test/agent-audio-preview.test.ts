import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { MaterialCandidate, MaterialProvider, MaterialQuery } from "../src/shared/agent/generated/contracts.js";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { persistSearchBatch } from "../src/server/agent/material-store.js";
import { insertMessage, insertQueuedRequest, emptyReferences } from "../src/server/agent/conversation-store.js";

const origin = "http://127.0.0.1:4399";
const httpHeaders = { origin, "x-video-factory-request": "studio" };

// 构造合法 MPEG-1 Layer III 128kbps 44.1kHz 帧与 ID3v2.3 标签
function mpegFrame(payloadLength = 96): Buffer {
  const buf = Buffer.alloc(4 + payloadLength, 0x55);
  buf[0] = 0xff;
  buf[1] = 0xfb;
  buf[2] = 0x90;
  buf[3] = 0x00;
  return buf;
}

function id3v2Tag(bodySize: number, fillByte = 0x41): Buffer {
  const header = Buffer.alloc(10);
  header.write("ID3", 0, "ascii");
  header[3] = 3; // ID3v2.3
  header[4] = 0;
  header[5] = 0;
  header[6] = (bodySize >>> 21) & 0x7f;
  header[7] = (bodySize >>> 14) & 0x7f;
  header[8] = (bodySize >>> 7) & 0x7f;
  header[9] = bodySize & 0x7f;
  return Buffer.concat([header, Buffer.alloc(bodySize, fillByte)]);
}

function mp4Stub(): Buffer {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(24, 0);
  buf.write("ftypisom", 4, "ascii");
  return buf;
}

function webmStub(): Buffer {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(0x1a45dfa3, 0);
  return buf;
}

function seedRequest(db: Parameters<typeof insertMessage>[0], ownerId: string, conversationId: string, requestId: string): void {
  const now = "2026-12-16T07:00:00.000Z";
  const messageId = `msg-${requestId}`;
  insertMessage(db, now, {
    id: messageId, ownerId, conversationId, requestId, role: "user", kind: "chat", state: "completed",
    text: "找背景音乐", target: null, createdSeq: 1, references: emptyReferences(),
  });
  insertQueuedRequest(db, now, {
    id: requestId, ownerId, conversationId, commandId: `cmd-${requestId}`, text: "找背景音乐",
    target: null, skillId: null, modelId: "faux-text", queueSeq: 1, messageId,
  });
}

function audioCandidate(
  candidateId: string,
  provider: MaterialProvider,
  providerAssetId: string,
  downloadUrl: string,
  previewUrl: string | null,
): { candidateId: string; downloadUrl: string; candidate: MaterialCandidate } {
  return {
    candidateId,
    downloadUrl,
    candidate: {
      candidateId,
      provider,
      providerAssetId,
      kind: "audio",
      title: `Track ${providerAssetId}`,
      sourceUrl: provider === "incompetech"
        ? `https://incompetech.com/music/royalty-free/index.html?isrc=${providerAssetId}`
        : provider === "wikimedia"
          ? `https://commons.wikimedia.org/wiki/File:${providerAssetId}.mp3`
          : `https://api.freetouse.com/v3/music/tracks/${providerAssetId}`,
      creatorName: provider === "incompetech" ? "Kevin MacLeod" : "Author",
      creatorUrl: null,
      previewUrl,
      width: null,
      height: null,
      durationMs: 187_000,
      vocalKind: "unknown",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      licenseName: "CC BY 4.0",
      attributionText: `Track ${providerAssetId}`,
    },
  };
}

test("同源候选音频预览：Incompetech/Wikimedia 正常流式返回原字节、零采用写入，权限/不支持/伪造字节严格拦截", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-audio-preview-"));
  const calls: Array<{ url: string; auth: string | undefined; signal: AbortSignal | null | undefined }> = [];
  const incompetechSmall = Buffer.concat([id3v2Tag(64), Buffer.alloc(12, 0x00), mpegFrame(120)]);
  const incompetechLargeCover = Buffer.concat([id3v2Tag(72_000, 0x42), mpegFrame(120)]);
  const wikimediaRawMpeg = mpegFrame(240);
  const mp4Bytes = mp4Stub();
  const webmBytes = webmStub();

  const responses = new Map<string, () => Response>([
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/Beachfront%20Celebration.mp3",
      () => new Response(new ReadableStream({
        start(controller) {
          // 按小分片投递（含 ID3 + 零填充 + MPEG 帧），验证单次有界 concat 在小块流下无停转且原字节一致。
          for (let i = 0; i < incompetechSmall.length; i += 7) {
            controller.enqueue(new Uint8Array(incompetechSmall.subarray(i, i + 7)));
          }
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "audio/mpeg" } })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/OnlyZerosAfterId3.mp3",
      () => new Response(new Uint8Array(Buffer.concat([id3v2Tag(16), Buffer.alloc(300, 0x00)])), { status: 200 })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/LargeCover.mp3",
      () => new Response(new Uint8Array(incompetechLargeCover), { status: 200, headers: { "content-type": "audio/mpeg" } })],
    ["https://upload.wikimedia.org/wikipedia/commons/a/ab/Sample.mp3",
      () => new Response(new Uint8Array(wikimediaRawMpeg), { status: 200, headers: { "content-type": "audio/mpeg" } })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/HtmlError.mp3",
      () => new Response("<html><body>blocked</body></html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/FakeId3.mp3",
      () => new Response(new Uint8Array(Buffer.concat([id3v2Tag(0), Buffer.from("<html>not-mp3</html>")])), { status: 200 })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/TruncatedLargeId3.mp3",
      () => new Response(new Uint8Array(Buffer.concat([id3v2Tag(70_000).subarray(0, 200)])), { status: 200 })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/AacAdts.mp3",
      () => new Response(new Uint8Array(Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0x00, 0x00, 0x00, 0x00, 0x00])), { status: 200 })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/GarbageFf.mp3",
      () => new Response(new Uint8Array(Buffer.alloc(32, 0xff)), { status: 200 })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/Tiny3Bytes.mp3",
      () => new Response(new Uint8Array(Buffer.from([0xff, 0xfb, 0x90])), { status: 200 })],
    ["https://incompetech.com/music/royalty-free/mp3-royaltyfree/Upstream500.mp3",
      () => new Response("upstream error", { status: 500 })],
    ["https://videos.pexels.com/video-files/1/clip.mp4",
      () => new Response(new Uint8Array(mp4Bytes), { status: 200, headers: { "content-type": "video/mp4" } })],
    ["https://upload.wikimedia.org/wikipedia/commons/b/bc/Clip.webm",
      () => new Response(new Uint8Array(webmBytes), { status: 200, headers: { "content-type": "video/webm" } })],
  ]);

  let pendingAbortSignal: AbortSignal | undefined;
  const stockFetch: typeof fetch = (async (request, init) => {
    const url = String(request);
    const headers = init?.headers as Record<string, string> | undefined;
    calls.push({ url, auth: headers?.authorization, signal: init?.signal });
    if (url.endsWith("/SlowTrack.mp3")) {
      pendingAbortSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
    }
    const factory = responses.get(url);
    assert.ok(factory, `不应向未预期地址发起网络请求：${url}`);
    return factory();
  }) as typeof fetch;

  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, stockFetch });
  t.after(async () => { await a.close(); await rm(directory, { recursive: true, force: true }); });

  const ownerId = "local-owner";
  const conversationId = a.service.createConversation(ownerId, { commandId: "conv-1", title: "音频试听" }).conversation.id;
  seedRequest(a.database, ownerId, conversationId, "req-1");
  const scope = { ownerId, conversationId, requestId: "req-1" };
  const clock = () => "2026-12-16T07:00:01.000Z";

  const persistBatch = (provider: MaterialProvider, kind: MaterialQuery["kind"], toolCallId: string, items: Parameters<typeof persistSearchBatch>[4]) =>
    persistSearchBatch(a.database, clock, scope, { query: { provider, query: "beach", kind, limit: 10 }, toolCallId, workId: null }, items).batch.batchId;

  const incUrl = "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Beachfront%20Celebration.mp3";
  const incLargeUrl = "https://incompetech.com/music/royalty-free/mp3-royaltyfree/LargeCover.mp3";
  const incSlowUrl = "https://incompetech.com/music/royalty-free/mp3-royaltyfree/SlowTrack.mp3";
  const incBatchId = persistBatch("incompetech", "audio", "tc-inc", [
    audioCandidate("cand-inc-ok", "incompetech", "USUAN1200022", incUrl, incUrl),
    audioCandidate("cand-inc-large", "incompetech", "USUAN1200023", incLargeUrl, incLargeUrl),
    audioCandidate("cand-inc-null", "incompetech", "USUAN1200024", incUrl, null),
    audioCandidate("cand-inc-mismatch", "incompetech", "USUAN1200025", incUrl, incLargeUrl),
    audioCandidate("cand-inc-html", "incompetech", "USUAN1200026",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/HtmlError.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/HtmlError.mp3"),
    audioCandidate("cand-inc-fakeid3", "incompetech", "USUAN1200027",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/FakeId3.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/FakeId3.mp3"),
    audioCandidate("cand-inc-zeros", "incompetech", "USUAN1200034",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/OnlyZerosAfterId3.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/OnlyZerosAfterId3.mp3"),
    audioCandidate("cand-inc-trunclarge", "incompetech", "USUAN1200028",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/TruncatedLargeId3.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/TruncatedLargeId3.mp3"),
    audioCandidate("cand-inc-aac", "incompetech", "USUAN1200029",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/AacAdts.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/AacAdts.mp3"),
    audioCandidate("cand-inc-ff", "incompetech", "USUAN1200030",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/GarbageFf.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/GarbageFf.mp3"),
    audioCandidate("cand-inc-tiny", "incompetech", "USUAN1200031",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Tiny3Bytes.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Tiny3Bytes.mp3"),
    audioCandidate("cand-inc-500", "incompetech", "USUAN1200032",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Upstream500.mp3",
      "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Upstream500.mp3"),
    audioCandidate("cand-inc-slow", "incompetech", "USUAN1200033", incSlowUrl, incSlowUrl),
  ]);

  const wikiUrl = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Sample.mp3";
  const wikiBatchId = persistBatch("wikimedia", "audio", "tc-wiki", [
    audioCandidate("cand-wiki-ok", "wikimedia", "1001", wikiUrl, wikiUrl),
  ]);

  const ftuUrl = "https://eu.data.freetouse.com/tracks/demo.mp3";
  const ftuBatchId = persistBatch("freetouse", "audio", "tc-ftu", [
    audioCandidate("cand-ftu-null", "freetouse", "ftu-1", ftuUrl, null),
    audioCandidate("cand-ftu-forged-preview", "freetouse", "ftu-2", ftuUrl, ftuUrl),
  ]);

  const pexelsAudioBatchId = persistBatch("pexels", "audio", "tc-pexels-audio", [
    audioCandidate("cand-pexels-audio", "pexels", "px-9", "https://videos.pexels.com/video-files/9/a.mp3", "https://videos.pexels.com/video-files/9/a.mp3"),
  ]);

  const videoBatchId = persistBatch("pexels", "video", "tc-video", [
    {
      candidateId: "cand-mp4",
      downloadUrl: "https://videos.pexels.com/video-files/1/clip.mp4",
      candidate: {
        candidateId: "cand-mp4", provider: "pexels", providerAssetId: "v1", kind: "video", title: "Clip MP4",
        sourceUrl: "https://www.pexels.com/video/1/", creatorName: "Author", creatorUrl: null,
        previewUrl: "https://images.pexels.com/1.jpg", width: 1280, height: 720, durationMs: 5000, licenseUrl: "https://www.pexels.com/license/",
      },
    },
    {
      candidateId: "cand-webm",
      downloadUrl: "https://upload.wikimedia.org/wikipedia/commons/b/bc/Clip.webm",
      candidate: {
        candidateId: "cand-webm", provider: "wikimedia", providerAssetId: "v2", kind: "video", title: "Clip WebM",
        sourceUrl: "https://commons.wikimedia.org/wiki/File:Clip.webm", creatorName: "Author", creatorUrl: null,
        previewUrl: null, width: 1280, height: 720, durationMs: 5000, licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
      },
    },
    {
      candidateId: "cand-image",
      downloadUrl: "https://images.pexels.com/1.jpg",
      candidate: {
        candidateId: "cand-image", provider: "pexels", providerAssetId: "i1", kind: "image", title: "Photo",
        sourceUrl: "https://www.pexels.com/photo/1/", creatorName: "Author", creatorUrl: null,
        previewUrl: "https://images.pexels.com/1.jpg", width: 1280, height: 720, durationMs: null, licenseUrl: "https://www.pexels.com/license/",
      },
    },
  ]);

  const countBlobs = () => (a.database.prepare("SELECT COUNT(*) AS n FROM production_blobs").get() as { n: number }).n;
  const countSources = () => (a.database.prepare("SELECT COUNT(*) AS n FROM material_blob_sources").get() as { n: number }).n;
  const countImported = () => (a.database.prepare("SELECT COUNT(*) AS n FROM material_candidates WHERE imported_blob_id IS NOT NULL").get() as { n: number }).n;

  // 1) Incompetech（ID3v2 + 零填充 + MPEG 帧、含 >64KiB 封面 ID3v2）与 Wikimedia（纯 MPEG 帧）正常流式返回原字节
  const resInc = await a.app.inject({
    method: "GET",
    url: `/api/agent/v1/material-batches/${incBatchId}/candidates/cand-inc-ok/preview?url=https://evil.example/hijack.mp3`,
    headers: httpHeaders,
  });
  assert.equal(resInc.statusCode, 200);
  assert.equal(resInc.headers["content-type"], "audio/mpeg");
  assert.equal(resInc.headers["cache-control"], "private, no-store");
  assert.equal(resInc.headers["x-content-type-options"], "nosniff");
  assert.equal(resInc.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.deepEqual(resInc.rawPayload, incompetechSmall);
  assert.equal(calls.at(-1)?.url, incUrl, "忽略客户端查询参数，只按批次登记地址回源");
  assert.equal(calls.at(-1)?.auth, undefined);

  const resIncLarge = await a.app.inject({
    method: "GET",
    url: `/api/agent/v1/material-batches/${incBatchId}/candidates/cand-inc-large/preview`,
    headers: httpHeaders,
  });
  assert.equal(resIncLarge.statusCode, 200);
  assert.equal(resIncLarge.headers["content-type"], "audio/mpeg");
  assert.deepEqual(resIncLarge.rawPayload, incompetechLargeCover);

  const resWiki = await a.app.inject({
    method: "GET",
    url: `/api/agent/v1/material-batches/${wikiBatchId}/candidates/cand-wiki-ok/preview`,
    headers: httpHeaders,
  });
  assert.equal(resWiki.statusCode, 200);
  assert.equal(resWiki.headers["content-type"], "audio/mpeg");
  assert.deepEqual(resWiki.rawPayload, wikimediaRawMpeg);

  // 只预览零采用写入
  assert.equal(countBlobs(), 0);
  assert.equal(countSources(), 0);
  assert.equal(countImported(), 0);

  // 2) 不支持来源 / previewUrl 为 null / 批次与候选地址不符 / 非音频 / 跨批次 / 跨 owner 均拒绝且零外联请求
  const callsBeforeRejected = calls.length;
  const rejectedPaths = [
    `/api/agent/v1/material-batches/${ftuBatchId}/candidates/cand-ftu-null/preview`,
    `/api/agent/v1/material-batches/${ftuBatchId}/candidates/cand-ftu-forged-preview/preview`,
    `/api/agent/v1/material-batches/${incBatchId}/candidates/cand-inc-null/preview`,
    `/api/agent/v1/material-batches/${incBatchId}/candidates/cand-inc-mismatch/preview`,
    `/api/agent/v1/material-batches/${pexelsAudioBatchId}/candidates/cand-pexels-audio/preview`,
    `/api/agent/v1/material-batches/${videoBatchId}/candidates/cand-image/preview`,
    `/api/agent/v1/material-batches/${wikiBatchId}/candidates/cand-inc-ok/preview`,
    `/api/agent/v1/material-batches/batch-missing/candidates/cand-inc-ok/preview`,
  ];
  for (const url of rejectedPaths) {
    const res = await a.app.inject({ method: "GET", url, headers: httpHeaders });
    assert.equal(res.statusCode, 404, `应拒绝对不可预览候选的外联：${url}`);
  }
  await assert.rejects(
    async () => a.service.previewMaterialVideo("other-owner", incBatchId, "cand-inc-ok", new AbortController().signal),
    { code: "NOT_FOUND" },
  );
  assert.equal(calls.length, callsBeforeRejected, "权限不符/不支持来源/缺 previewUrl 不得发起任何上游请求");

  // 3) 明显无效字节与上游失败一律 503，不落库
  for (const cid of [
    "cand-inc-html",
    "cand-inc-fakeid3",
    "cand-inc-zeros",
    "cand-inc-trunclarge",
    "cand-inc-aac",
    "cand-inc-ff",
    "cand-inc-tiny",
    "cand-inc-500",
  ]) {
    const res = await a.app.inject({
      method: "GET",
      url: `/api/agent/v1/material-batches/${incBatchId}/candidates/${cid}/preview`,
      headers: httpHeaders,
    });
    assert.equal(res.statusCode, 503, `无效字节或上游失败应返回 503：${cid}`);
  }
  assert.equal(countBlobs(), 0);
  assert.equal(countImported(), 0);

  // 4) 客户端断开时 AbortSignal 透传中止上游请求
  const controller = new AbortController();
  const slowPending = a.service.previewMaterialVideo(ownerId, incBatchId, "cand-inc-slow", controller.signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(slowPending, { name: "AbortError" });
  assert.equal(pendingAbortSignal?.aborted, true);

  // 5) 视频预览回归（MP4 与 WebM 均保持正常）
  const resMp4 = await a.app.inject({
    method: "GET",
    url: `/api/agent/v1/material-batches/${videoBatchId}/candidates/cand-mp4/preview`,
    headers: httpHeaders,
  });
  assert.equal(resMp4.statusCode, 200);
  assert.equal(resMp4.headers["content-type"], "video/mp4");
  assert.deepEqual(resMp4.rawPayload, mp4Bytes);

  const resWebm = await a.app.inject({
    method: "GET",
    url: `/api/agent/v1/material-batches/${videoBatchId}/candidates/cand-webm/preview`,
    headers: httpHeaders,
  });
  assert.equal(resWebm.statusCode, 200);
  assert.equal(resWebm.headers["content-type"], "video/webm");
  assert.deepEqual(resWebm.rawPayload, webmBytes);
  assert.equal(countBlobs(), 0);
  assert.equal(countImported(), 0);
});
