import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentApi, AgentApiError, type UploadProgressMetrics } from "../src/client/agent/api.js";
import { hashBlobSha256, Sha256 } from "../src/client/agent/sha256.js";
import { useComposerUploads } from "../src/client/agent/useComposerUploads.js";
import type { Conversation, UploadReceipt } from "../src/shared/agent/generated/contracts.js";

async function referenceSha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

const receiptFixture: UploadReceipt = {
  conversation: {
    id: "conv-chunk",
    title: "分片测试",
    revision: 2,
    updatedAt: "2026-12-08T00:00:00.000Z",
  },
  attachment: {
    source: { artifactId: "art-1", revisionId: "rev-1" },
    blobId: "blob-1",
    mimeType: "video/mp4",
    durationMs: 4000,
    facts: {
      fileName: "谷歌_Antigravity___swarm.mp4",
      sizeBytes: 10 * 1024 * 1024,
      rights: "owned_or_licensed",
      width: 1280,
      height: 720,
      hasAudio: true,
    },
  },
};

describe("agentApi.uploadFile 分片上传与续传", () => {
  const originalXhr = globalThis.XMLHttpRequest;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.XMLHttpRequest = originalXhr;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("大于 4 MiB 文件走并发分片上传、跳过已传分片并自动重试瞬断分片", async () => {
    const fileSize = 10 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const bigFile = new File([new Uint8Array(fileSize)], "谷歌_Antigravity___swarm.mp4", { type: "video/mp4" });
    const fetchCalls: Array<{ method: string; url: string; body: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      fetchCalls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/upload-sessions") && method === "POST") {
        // 模拟断点续传：第 0 片已在服务端落盘，只需上传第 1、2 片。
        return new Response(JSON.stringify({
          uploadId: "a".repeat(32),
          chunkSize,
          totalChunks: 3,
          uploadedChunks: [0],
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/complete") && method === "POST") {
        return new Response(JSON.stringify(receiptFixture), { status: 201, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const putAttempts: Record<string, number> = {};
    class FakeChunkXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private method = "";
      private url = "";
      private headers: Record<string, string> = {};
      open(method: string, url: string) { this.method = method; this.url = url; }
      setRequestHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; }
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        expect(this.method).toBe("PUT");
        expect(this.headers["content-type"]).toBe("application/octet-stream");
        expect(this.headers["x-video-factory-request"]).toBe("studio");
        const count = (putAttempts[this.url] ?? 0) + 1;
        putAttempts[this.url] = count;
        queueMicrotask(() => {
          // 模拟第 1 片首次网络瞬断，验证客户端自动重试并成功完成。
          if (this.url.endsWith("/chunks/1") && count === 1) {
            this.onerror?.();
            this.onloadend?.();
            return;
          }
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.status = 200;
          this.response = { uploadId: "a".repeat(32), sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = FakeChunkXhr as unknown as typeof XMLHttpRequest;

    const progressEvents: Array<{ fraction: number; loadedBytes: number }> = [];
    const controller = new AbortController();
    const receipt = await agentApi.uploadFile(
      "conv-chunk",
      { commandId: "cmd-chunk-1", expectedRevision: 1, rights: "owned_or_licensed", file: bigFile },
      controller.signal,
      (fraction, metrics) => progressEvents.push({ fraction, loadedBytes: metrics?.loadedBytes ?? 0 }),
    );

    expect(receipt).toEqual(receiptFixture);
    expect(putAttempts["/api/agent/v1/conversations/conv-chunk/upload-sessions/" + "a".repeat(32) + "/chunks/0"]).toBeUndefined();
    expect(putAttempts["/api/agent/v1/conversations/conv-chunk/upload-sessions/" + "a".repeat(32) + "/chunks/1"]).toBe(2);
    expect(putAttempts["/api/agent/v1/conversations/conv-chunk/upload-sessions/" + "a".repeat(32) + "/chunks/2"]).toBe(1);
    expect(progressEvents[0]!.loadedBytes).toBe(chunkSize);
    expect(progressEvents.at(-1)!.fraction).toBe(1);
    expect(fetchCalls.map(c => `${c.method} ${c.url}`)).toEqual([
      "POST /api/agent/v1/conversations/conv-chunk/upload-sessions",
      `POST /api/agent/v1/conversations/conv-chunk/upload-sessions/${"a".repeat(32)}/complete`,
    ]);
    const expectedZeroDigest = await referenceSha256Hex(new Uint8Array(fileSize));
    expect((fetchCalls[0]!.body as { digest?: string }).digest).toBe(expectedZeroDigest);
    expect((fetchCalls[1]!.body as { digest?: string }).digest).toBe(expectedZeroDigest);
    expect(fetchCalls[1]!.body).toMatchObject({ commandId: "cmd-chunk-1", expectedRevision: 1 });
  });

  it("小文件单次上传长时间无进度时触发停滞看门狗并给出明确报错", async () => {
    vi.useFakeTimers();
    const smallFile = new File(["small"], "clip.mp4", { type: "video/mp4" });
    class StalledXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      open() {}
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send() {
        // 发送 28% 后永久停滞，既不推进也不报错。
        this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 5 });
      }
    }
    globalThis.XMLHttpRequest = StalledXhr as unknown as typeof XMLHttpRequest;

    const controller = new AbortController();
    const promise = agentApi.uploadFile(
      "conv-stall",
      { commandId: "cmd-stall", expectedRevision: 1, rights: "owned_or_licensed", file: smallFile },
      controller.signal,
      () => {},
    );
    const rejection = expect(promise).rejects.toThrow("上传连接长时间无进展");
    await vi.advanceTimersByTimeAsync(61_000);
    await rejection;
  });

  it("并发分片遇到致命错误时保留首个真实错误，不被兄弟 worker 的 AbortError 覆盖", async () => {
    const fileSize = 12 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const bigFile = new File([new Uint8Array(fileSize)], "multi-err.mp4", { type: "video/mp4" });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        return new Response(JSON.stringify({
          uploadId: "b".repeat(32),
          chunkSize,
          totalChunks: 3,
          uploadedChunks: [],
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    const activeXhrs: FakeConcurrentXhr[] = [];
    class FakeConcurrentXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      url = "";
      open(_method: string, url: string) { this.url = url; }
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send() {
        activeXhrs.push(this);
        if (activeXhrs.length === 3) {
          // 三个分片都在途时，第 0 片返回不可重试 403；其余两片被 batchController.abort() 同步中止。
          const first = activeXhrs[0]!;
          first.status = 403;
          first.response = { code: "FORBIDDEN", message: "会话鉴权已失效", requestId: "req-403", retryAction: "none", currentRevisionId: null };
          first.onload?.();
          first.onloadend?.();
        }
      }
    }
    globalThis.XMLHttpRequest = FakeConcurrentXhr as unknown as typeof XMLHttpRequest;

    const controller = new AbortController();
    await expect(agentApi.uploadFile(
      "conv-err",
      { commandId: "cmd-err", expectedRevision: 1, rights: "owned_or_licensed", file: bigFile },
      controller.signal,
      () => {},
    )).rejects.toThrow("会话鉴权已失效");
  });

  it("在 complete 校验阶段取消上传时立即中止 complete fetch 并发送 DELETE 清理分片会话", async () => {
    const fileSize = 5 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const bigFile = new File([new Uint8Array(fileSize)], "cancel-complete.mp4", { type: "video/mp4" });
    const completeSignals: (AbortSignal | null | undefined)[] = [];
    const deletedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/upload-sessions") && method === "POST") {
        return new Response(JSON.stringify({
          uploadId: "c".repeat(32),
          chunkSize,
          totalChunks: 2,
          uploadedChunks: [0, 1],
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/complete") && method === "POST") {
        const completeSignal = init?.signal;
        completeSignals.push(completeSignal);
        return new Promise<Response>((_resolve, reject) => {
          completeSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (method === "DELETE") {
        deletedUrls.push(url);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const controller = new AbortController();
    const pending = agentApi.uploadFile(
      "conv-cancel",
      { commandId: "cmd-cancel", expectedRevision: 1, rights: "owned_or_licensed", file: bigFile },
      controller.signal,
      (fraction) => {
        if (fraction === 1) queueMicrotask(() => controller.abort());
      },
    );

    await expect(pending).rejects.toThrow("已取消上传");
    expect(completeSignals).toHaveLength(1);
    expect(completeSignals[0]?.aborted).toBe(true);
    expect(deletedUrls).toEqual([`/api/agent/v1/conversations/conv-cancel/upload-sessions/${"c".repeat(32)}`]);
  });

  it.each(["", '{"conversation":'])("complete 的 201 回执为空或被截断时只补发一次 JSON（%j）", async partial => {
    const file = new File([new Uint8Array(5 * 1024 * 1024)], "replay.mp4", { type: "video/mp4" });
    const completeBodies: (BodyInit | null | undefined)[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).endsWith("/upload-sessions")) {
        return Response.json({ uploadId: "c".repeat(32), chunkSize: 4 * 1024 * 1024, totalChunks: 2, uploadedChunks: [0, 1] });
      }
      completeBodies.push(init?.body);
      return new Response(completeBodies.length === 1 ? partial : JSON.stringify(receiptFixture), {
        status: 201, headers: { "content-type": "application/json" },
      });
    });
    expect(await agentApi.uploadFile("conv-chunk", {
      commandId: "retry-response", expectedRevision: 1, rights: "owned_or_licensed", file,
    }, new AbortController().signal, () => {})).toEqual(receiptFixture);
    expect(completeBodies).toHaveLength(2);
    expect(completeBodies[0]).toBe(completeBodies[1]);
  });

  it("流式 Sha256 与 hashBlobSha256 在标准测试向量、块填充边界及 >4 MiB 切片上与原生 SHA-256 逐字节一致", async () => {
    const asciiBytes = (text: string): Uint8Array<ArrayBuffer> => {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
      return out;
    };
    const vectors: Array<[Uint8Array<ArrayBuffer>, string]> = [
      [
        new Uint8Array(0),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      ],
      [
        asciiBytes("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      ],
      [
        asciiBytes("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
      ],
    ];
    for (const [bytes, expected] of vectors) {
      expect(new Sha256().update(bytes).digestHex()).toBe(expected);
      expect(await hashBlobSha256(new Blob([bytes]))).toBe(expected);
    }

    // 覆盖 55/56/64/65/128 字节 SHA-256 padding 跨块边界与任意碎块流式拼接。
    for (const len of [1, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1025]) {
      const sample = new Uint8Array(len);
      for (let i = 0; i < len; i++) sample[i] = (i * 131 + 17) & 0xff;
      const refHex = await referenceSha256Hex(sample);
      const streaming = new Sha256();
      for (let pos = 0; pos < len; ) {
        const step = ((pos * 7) % 13) + 1;
        streaming.update(sample.subarray(pos, Math.min(len, pos + step)));
        pos += step;
      }
      expect(streaming.digestHex()).toBe(refHex);
    }

    // >4 MiB (4,608,044 字节) 缓冲区按 1 MiB 切片读取，验证切片尺寸上限与 AbortSignal 中止。
    const wavBytes = buildWavBytes(4_608_044, 1);
    const expectedLargeHex = await referenceSha256Hex(wavBytes);
    const blob = new Blob([wavBytes], { type: "audio/wav" });
    const sliceSizes: number[] = [];
    const origSlice = blob.slice.bind(blob);
    vi.spyOn(blob, "slice").mockImplementation((start?: number, end?: number, contentType?: string) => {
      const s = start ?? 0;
      const e = end ?? blob.size;
      sliceSizes.push(e - s);
      return origSlice(s, e, contentType);
    });
    expect(await hashBlobSha256(blob)).toBe(expectedLargeHex);
    expect(sliceSizes).toEqual([1048576, 1048576, 1048576, 1048576, 413740]);
    expect(Math.max(...sliceSizes)).toBeLessThanOrEqual(1024 * 1024);

    const abortAfterTwo = new AbortController();
    let readSlices = 0;
    const abortableBlob = new Blob([wavBytes], { type: "audio/wav" });
    const origAbortSlice = abortableBlob.slice.bind(abortableBlob);
    vi.spyOn(abortableBlob, "slice").mockImplementation((start?: number, end?: number, contentType?: string) => {
      readSlices += 1;
      if (readSlices === 2) abortAfterTwo.abort();
      return origAbortSlice(start, end, contentType);
    });
    await expect(hashBlobSha256(abortableBlob, abortAfterTwo.signal)).rejects.toThrow();
    expect(readSlices).toBe(2);
  });

  it("T3-1: 4,608,044 字节 WAV 5 分片入库后丢 /complete 响应重试，第 2 次 0 分片 0 正文字节恢复且不发多余 DELETE", async () => {
    const totalBytes = 4_608_044;
    const chunkSize = 1024 * 1024;
    const wavBytes = buildWavBytes(totalBytes, 11);
    const wavDigest = await referenceSha256Hex(wavBytes);
    const wavFile = new File([wavBytes], "voice.wav", { type: "audio/wav" });
    const slices = vi.spyOn(wavFile, "slice");
    const wavReceipt: UploadReceipt = {
      conversation: {
        id: "conv-wav",
        title: "配音上传",
        revision: 2,
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
      attachment: {
        source: { artifactId: "art-wav-1", revisionId: "rev-wav-1" },
        blobId: "blob-wav-1",
        mimeType: "audio/wav",
        durationMs: 24_000,
        facts: {
          fileName: "voice.wav",
          sizeBytes: totalBytes,
          rights: "owned_or_licensed",
          sampleRate: 48_000,
          channels: 2,
        },
      },
    };

    let attemptRound = 0;
    let committed = false;
    const roundStats = [
      { initCalls: 0, putChunks: 0, putBodyBytes: 0, completeCalls: 0, deleteCalls: 0 },
      { initCalls: 0, putChunks: 0, putBodyBytes: 0, completeCalls: 0, deleteCalls: 0 },
    ];
    const initBodies: Array<Record<string, unknown>> = [];
    const completeBodies: unknown[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const stats = roundStats[attemptRound]!;
      if (url.endsWith("/upload-sessions") && method === "POST") {
        stats.initCalls += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        initBodies.push(body);
        expect(body.digest).toBe(wavDigest);
        if (committed) {
          return new Response(JSON.stringify({
            uploadId: "d".repeat(32),
            chunkSize,
            totalChunks: 5,
            uploadedChunks: [0, 1, 2, 3, 4],
            completedReceipt: wavReceipt,
          }), { status: 201, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          uploadId: "d".repeat(32),
          chunkSize,
          totalChunks: 5,
          uploadedChunks: [],
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/complete") && method === "POST") {
        stats.completeCalls += 1;
        completeBodies.push(JSON.parse(String(init?.body)));
        // 两次应答都丢失，随后由用户手动重试。
        committed = true;
        throw new TypeError("Failed to fetch");
      }
      if (method === "DELETE") {
        stats.deleteCalls += 1;
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    class CountingChunkXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      open() {}
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        const stats = roundStats[attemptRound]!;
        stats.putChunks += 1;
        stats.putBodyBytes += body.size;
        queueMicrotask(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.status = 200;
          this.response = { uploadId: "d".repeat(32), sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = CountingChunkXhr as unknown as typeof XMLHttpRequest;

    const { result, unmount } = renderHook(() => useComposerUploads());
    act(() => {
      result.current.stage("conv-wav", [wavFile]);
    });
    expect(result.current.entries).toHaveLength(1);
    const commandId = result.current.entries[0]!.id;

    const receivedReceipts: UploadReceipt[] = [];
    const convAtRound1: Conversation = {
      id: "conv-wav",
      title: "配音上传",
      revision: 1,
      updatedAt: "2026-12-10T00:00:00.000Z",
    };

    // 5 片全部送达；两次 complete 都未收到回执才向用户报告失败。
    attemptRound = 0;
    await act(async () => {
      await result.current.upload("conv-wav", async () => convAtRound1, r => receivedReceipts.push(r));
    });
    expect(receivedReceipts).toHaveLength(0);
    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]!.phase).toBe("failed");
    expect(result.current.entries[0]!.expectedRevision).toBe(1);
    expect(roundStats[0]).toEqual({
      initCalls: 1,
      putChunks: 5,
      putBodyBytes: 4_608_044,
      completeCalls: 2,
      deleteCalls: 0,
    });
    expect(completeBodies).toEqual(Array(2).fill({ commandId, expectedRevision: 1, digest: wavDigest }));
    expect(slices).toHaveBeenCalled();
    slices.mockClear();

    // 第 2 次重试：即便工作台会话已因 SSE 刷新到 revision=2，仍保留原 expectedRevision=1 命中回执，0 字节恢复。
    attemptRound = 1;
    const convAtRound2: Conversation = { ...convAtRound1, revision: 2 };
    await act(async () => {
      await result.current.upload("conv-wav", async () => convAtRound2, r => receivedReceipts.push(r));
    });
    expect(receivedReceipts).toEqual([wavReceipt]);
    expect(result.current.entries).toHaveLength(0);
    expect(initBodies[0]!.commandId).toBe(commandId);
    expect(initBodies[1]!.commandId).toBe(commandId);
    expect(initBodies[1]!.expectedRevision).toBe(1);
    expect(roundStats[1]).toEqual({
      initCalls: 1,
      putChunks: 0,
      putBodyBytes: 0,
      completeCalls: 0,
      deleteCalls: 0,
    });
    expect(slices).not.toHaveBeenCalled();

    // 卸载钩子后仍不触发任何无谓 DELETE。
    unmount();
    expect(roundStats[1]!.deleteCalls).toBe(0);

    // 直接校验 agentApi.uploadFile 在 completedReceipt 捷径下不向 onProgress 暴露已删除的 uploadId。
    const directProgress: Array<{ fraction: number; metrics: UploadProgressMetrics | undefined }> = [];
    const directReceipt = await agentApi.uploadFile(
      "conv-wav",
      { commandId, expectedRevision: 2, rights: "owned_or_licensed", file: wavFile },
      new AbortController().signal,
      (fraction, metrics) => directProgress.push({ fraction, metrics }),
    );
    expect(directReceipt).toEqual(wavReceipt);
    expect(directProgress).toEqual([
      {
        fraction: 1,
        metrics: {
          loadedBytes: 4_608_044,
          totalBytes: 4_608_044,
          bytesPerSecond: null,
          resumedBytes: 4_608_044,
        },
      },
    ]);
    expect(directProgress[0]!.metrics?.uploadId).toBeUndefined();
    expect(slices).not.toHaveBeenCalled();
  });

  it("T3-2 & T3-3 客户端：前 3 片中断后只补传后 2 片、STALE_REVISION 重绑版本，以及同名同大小异内容 409 零分片拦截", async () => {
    const totalBytes = 4_608_044;
    const chunkSize = 1024 * 1024;
    const wavBytesA = buildWavBytes(totalBytes, 21);
    const wavBytesB = buildWavBytes(totalBytes, 22);
    const digestA = await referenceSha256Hex(wavBytesA);
    const digestB = await referenceSha256Hex(wavBytesB);
    expect(digestA).not.toBe(digestB);

    const fileA = new File([wavBytesA], "voice.wav", { type: "audio/wav" });
    const fileB = new File([wavBytesB], "voice.wav", { type: "audio/wav" });

    // 1. T3-2: 服务端已有 [0, 1, 2] 三片，首次 /complete 命中 STALE_REVISION 后重绑 revision=3 秒级完成。
    const uploadedChunkUrls: string[] = [];
    let uploadedBodyBytes = 0;
    let completeAttempt = 0;
    const seenCompleteRevisions: number[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/upload-sessions") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { digest: string; commandId: string };
        if (body.commandId === "cmd-same-id" && body.digest !== digestA) {
          return new Response(JSON.stringify({
            code: "IDEMPOTENCY_CONFLICT",
            message: "同一命令 ID 已绑定不同请求内容。",
            requestId: "req-409",
            retryAction: "none",
            currentRevisionId: null,
          }), { status: 409, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          uploadId: "e".repeat(32),
          chunkSize,
          totalChunks: 5,
          uploadedChunks: completeAttempt === 0 ? [0, 1, 2] : [0, 1, 2, 3, 4],
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/complete") && method === "POST") {
        completeAttempt += 1;
        const body = JSON.parse(String(init?.body)) as { expectedRevision: number };
        seenCompleteRevisions.push(body.expectedRevision);
        if (completeAttempt === 1) {
          return new Response(JSON.stringify({
            code: "STALE_REVISION",
            message: "会话版本已更新，请重试上传。",
            requestId: "req-stale",
            retryAction: "reload",
            currentRevisionId: null,
          }), { status: 409, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          ...receiptFixture,
          conversation: { ...receiptFixture.conversation, revision: 4 },
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    class ResumeXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private url = "";
      open(_method: string, url: string) { this.url = url; }
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        uploadedChunkUrls.push(this.url);
        uploadedBodyBytes += body.size;
        queueMicrotask(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.status = 200;
          this.response = { uploadId: "e".repeat(32), sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = ResumeXhr as unknown as typeof XMLHttpRequest;

    const { result } = renderHook(() => useComposerUploads());
    act(() => { result.current.stage("conv-chunk", [fileA]); });

    const receipts: UploadReceipt[] = [];
    await act(async () => {
      await result.current.upload(
        "conv-chunk",
        async () => ({ id: "conv-chunk", title: "续传", revision: 1, updatedAt: "2026-12-10T00:00:00.000Z" }),
        r => receipts.push(r),
      );
    });
    // 仅补传缺失的第 3、4 片（1,048,576 + 413,740 = 1,462,316 字节），且 STALE_REVISION 清空 expectedRevision。
    expect(uploadedChunkUrls).toEqual([
      `/api/agent/v1/conversations/conv-chunk/upload-sessions/${"e".repeat(32)}/chunks/3`,
      `/api/agent/v1/conversations/conv-chunk/upload-sessions/${"e".repeat(32)}/chunks/4`,
    ]);
    expect(uploadedBodyBytes).toBe(1_462_316);
    expect(result.current.entries[0]!.phase).toBe("failed");
    expect(result.current.entries[0]!.expectedRevision).toBeUndefined();

    // 带最新会话版本 revision=3 重试：0 片重传，直接以 expectedRevision=3 完成。
    await act(async () => {
      await result.current.upload(
        "conv-chunk",
        async () => ({ id: "conv-chunk", title: "续传", revision: 3, updatedAt: "2026-12-10T00:00:00.000Z" }),
        r => receipts.push(r),
      );
    });
    expect(uploadedChunkUrls).toHaveLength(2);
    expect(seenCompleteRevisions).toEqual([1, 3]);
    expect(receipts).toHaveLength(1);

    // 2. T3-3: 复用同一 commandId 发送同名同大小但内容不同的 voice.wav，在 init 阶段即 409 拒绝且 0 分片发送。
    uploadedChunkUrls.length = 0;
    let caughtError: unknown;
    try {
      await agentApi.uploadFile(
        "conv-chunk",
        { commandId: "cmd-same-id", expectedRevision: 4, rights: "owned_or_licensed", file: fileB },
        new AbortController().signal,
        () => {},
      );
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(AgentApiError);
    expect((caughtError as AgentApiError).payload.status).toBe(409);
    expect((caughtError as AgentApiError).payload.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(uploadedChunkUrls).toHaveLength(0);
  });
});

function buildWavBytes(totalBytes: number, seed: number): Uint8Array<ArrayBuffer> {
  const dataBytes = totalBytes - 44;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const out = new Uint8Array(buf);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, 48_000, true);
  view.setUint32(28, 48_000 * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let offset = 44; offset + 1 < totalBytes; offset += 2) {
    const sampleIndex = (offset - 44) >> 1;
    const value = (((sampleIndex * (seed * 17 + 3)) + seed * 997) & 0x3fff) - 0x2000;
    view.setInt16(offset, value, true);
  }
  return out;
}
