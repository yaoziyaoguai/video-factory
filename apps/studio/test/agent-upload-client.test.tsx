import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentApi,
  AgentApiError,
  chooseUploadChunkPlan,
  computeUploadTimeouts,
  resetUploadNetworkProfile,
  type UploadProgressMetrics,
  type UploadProgressStage,
} from "../src/client/agent/api.js";
import { hashBlobSha256, Sha256 } from "../src/client/agent/sha256.js";
import {
  createUploadRecoveryManager,
  IN_FLIGHT_RECEIPT_RECONCILE_BACKOFF_MS,
  reconcileCompletedUploadReceipt,
  RECEIPT_RECOVERY_BACKOFF_MS,
  type UploadRecoveryStatus,
} from "../src/client/agent/upload-recovery.js";
import { UploadChips } from "../src/client/agent/UploadChips.js";
import { validateClientUploadFile } from "../src/client/agent/AgentWorkbench.js";
import { useComposerUploads, type PendingUpload } from "../src/client/agent/useComposerUploads.js";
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
    resetUploadNetworkProfile();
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
      "POST /api/agent/v1/conversations/conv-chunk/upload-sessions",
      `POST /api/agent/v1/conversations/conv-chunk/upload-sessions/${"a".repeat(32)}/complete`,
    ]);
    const expectedZeroDigest = await referenceSha256Hex(new Uint8Array(fileSize));
    expect((fetchCalls[0]!.body as { chunkSize?: number }).chunkSize).toBe(1024 * 1024);
    expect(fetchCalls[1]!.body).toEqual({ ...(fetchCalls[0]!.body as Record<string, unknown>), chunkSize });
    expect((fetchCalls[0]!.body as { digest?: string }).digest).toBe(expectedZeroDigest);
    expect((fetchCalls[2]!.body as { digest?: string }).digest).toBe(expectedZeroDigest);
    expect(fetchCalls[2]!.body).toMatchObject({ commandId: "cmd-chunk-1", expectedRevision: 1 });
  });

  it("U1 热修：零 progress 的 onerror 发生时（如服务端已 200 落盘但连接被 abort），先单次核对且已落盘分片 0 重复 PUT", async () => {
    vi.useFakeTimers();
    const totalBytes = 10 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const uploadId = "9".repeat(32);
    const file = new File([new Uint8Array(totalBytes)], "zero-progress-stored.mp4", { type: "video/mp4" });
    const storedOnServer = new Set<number>();
    const putAttempts: Record<number, number> = {};
    let totalPutBytes = 0;
    const fetchLog: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      fetchLog.push({ method, url, body });
      if (url.endsWith("/upload-sessions") && method === "POST") {
        return Response.json({ uploadId, chunkSize, totalChunks: 3, uploadedChunks: [...storedOnServer] }, { status: 201 });
      }
      if (url.endsWith("/complete") && method === "POST") {
        expect([...storedOnServer].sort()).toEqual([0, 1, 2]);
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    class ZeroProgressStoredXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private index = -1;
      open(method: string, url: string) { expect(method).toBe("PUT"); this.index = Number(url.split("/").at(-1)); }
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        putAttempts[this.index] = (putAttempts[this.index] ?? 0) + 1;
        totalPutBytes += body.size;
        queueMicrotask(() => {
          // 精准复现 Playwright route.fetch()->200 后 route.abort('failed')：
          // 服务端已收下并落盘 chunk 0，但客户端 XHR 没收到任何 upload.onprogress / upload.onload 就触发 onerror。
          if (this.index === 0 && putAttempts[0] === 1) {
            storedOnServer.add(0);
            this.onerror?.();
            this.onloadend?.();
            return;
          }
          storedOnServer.add(this.index);
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.status = 200;
          this.response = { uploadId, chunkIndex: this.index, sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = ZeroProgressStoredXhr as unknown as typeof XMLHttpRequest;

    const stages: UploadProgressStage[] = [];
    const task = agentApi.uploadFile(
      "conv-zero-stored",
      { commandId: "cmd-zero-stored", expectedRevision: 1, rights: "owned_or_licensed", file },
      new AbortController().signal,
      (_fraction, metrics) => { if (metrics?.stage) stages.push(metrics.stage); },
    );

    await vi.advanceTimersByTimeAsync(5_000);
    expect(await task).toEqual(receiptFixture);
    const sessionCalls = fetchLog.filter(item => item.method === "POST" && item.url.endsWith("/upload-sessions"));
    expect(sessionCalls).toHaveLength(2);
    expect(sessionCalls[0]!.body?.chunkSize).toBe(1024 * 1024);
    expect(sessionCalls[1]!.body).toEqual({ ...sessionCalls[0]!.body, chunkSize });
    expect(putAttempts).toEqual({ 0: 1, 1: 1, 2: 1 });
    expect(totalPutBytes).toBe(totalBytes);
    expect(stages).toContain("reconciling");
  });

  it("U1 热修：零 progress 的 onerror 发生时若服务端未落盘（含同时失败），合并单次核对并只补传缺失分片", async () => {
    vi.useFakeTimers();
    const totalBytes = 14 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const uploadId = "8".repeat(32);
    const file = new File([new Uint8Array(totalBytes)], "zero-progress-missing.mp4", { type: "video/mp4" });
    const storedOnServer = new Set<number>();
    const putAttempts: Record<number, number> = {};
    let sessionCalls = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/upload-sessions") && method === "POST") {
        sessionCalls += 1;
        return Response.json({ uploadId, chunkSize, totalChunks: 4, uploadedChunks: [...storedOnServer] }, { status: 201 });
      }
      if (url.endsWith("/complete") && method === "POST") {
        expect([...storedOnServer].sort()).toEqual([0, 1, 2, 3]);
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    class ZeroProgressMissingXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private index = -1;
      open(method: string, url: string) { expect(method).toBe("PUT"); this.index = Number(url.split("/").at(-1)); }
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        const count = (putAttempts[this.index] ?? 0) + 1;
        putAttempts[this.index] = count;
        // 第 0 片快速 200 确认实测高速吞吐，放量并发至 2 后，chunk 1 与 chunk 2 同时触发零 progress onerror。
        setTimeout(() => {
          if (this.index === 1 && count === 1) {
            storedOnServer.add(1);
            this.onerror?.();
            this.onloadend?.();
            return;
          }
          if (this.index === 2 && count === 1) {
            this.onerror?.();
            this.onloadend?.();
            return;
          }
          storedOnServer.add(this.index);
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.status = 200;
          this.response = { uploadId, chunkIndex: this.index, sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        }, 20);
      }
    }
    globalThis.XMLHttpRequest = ZeroProgressMissingXhr as unknown as typeof XMLHttpRequest;

    const task = agentApi.uploadFile(
      "conv-zero-missing",
      { commandId: "cmd-zero-missing", expectedRevision: 1, rights: "owned_or_licensed", file },
      new AbortController().signal,
      () => {},
    );

    await vi.advanceTimersByTimeAsync(5_000);
    expect(await task).toEqual(receiptFixture);
    // 1 次 init + 1 次合并核对：chunk 1 已落盘零重复，仅补传缺失的 chunk 2。
    expect(sessionCalls).toBe(2);
    expect(putAttempts).toEqual({ 0: 1, 1: 1, 2: 2, 3: 1 });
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
    const fileSize = 16 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const uploadId = "b".repeat(32);
    const bigFile = new File([new Uint8Array(fileSize)], "multi-err.mp4", { type: "video/mp4" });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        return new Response(JSON.stringify({
          uploadId,
          chunkSize,
          totalChunks: 4,
          uploadedChunks: [],
        }), { status: 201, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    const concurrentXhrs: FakeConcurrentXhr[] = [];
    let abortedSiblings = 0;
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
      abort() { abortedSiblings += 1; this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        if (this.url.endsWith("/chunks/0")) {
          // 首片 20ms 快速确认以验证高速放量到并发 >= 2，随后让后续兄弟分片同时在途。
          setTimeout(() => {
            this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
            this.upload.onload?.();
            this.status = 200;
            this.response = { uploadId, chunkIndex: 0, sizeBytes: body.size };
            this.onload?.();
            this.onloadend?.();
          }, 20);
          return;
        }
        concurrentXhrs.push(this);
        if (concurrentXhrs.length === 2) {
          // 两片并发在途时，前一片返回不可重试 403；兄弟分片被 batchController.abort() 同步中止且不得覆盖 403。
          const first = concurrentXhrs[0]!;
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
    expect(abortedSiblings).toBeGreaterThanOrEqual(1);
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

  it("U1.1 & U1.4: 分片已落盘但 200 回执丢失时单次核对、0 重复字节且确认进度单调不回退", async () => {
    vi.useFakeTimers();
    const totalBytes = Math.round(12.92 * 1024 * 1024);
    const chunkSize = 4 * 1024 * 1024;
    const uploadId = "f".repeat(32);
    const file = new File([new Uint8Array(totalBytes)], "lost-receipt.mp4", { type: "video/mp4" });
    const received = new Set<number>();
    const puts: Array<{ index: number; bytes: number; duplicate: boolean }> = [];
    const fetchLog: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      fetchLog.push({ method, url, body });
      if (url.endsWith("/upload-sessions") && method === "POST") {
        return Response.json({ uploadId, chunkSize, totalChunks: 4, uploadedChunks: [...received] }, { status: 201 });
      }
      if (url.endsWith("/complete") && method === "POST") {
        expect(received.size).toBe(4);
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    class LostReceiptXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private index = -1;
      open(method: string, url: string) { expect(method).toBe("PUT"); this.index = Number(url.split("/").at(-1)); }
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        const lost = this.index === 0 && !received.has(0);
        puts.push({ index: this.index, bytes: body.size, duplicate: received.has(this.index) });
        received.add(this.index);
        queueMicrotask(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          if (lost) return;
          this.status = 200;
          this.response = { uploadId, chunkIndex: this.index, sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = LostReceiptXhr as unknown as typeof XMLHttpRequest;

    const events: Array<{ fraction: number; confirmedBytes: number | undefined; stage: UploadProgressStage | undefined }> = [];
    const task = agentApi.uploadFile(
      "conv-lost",
      { commandId: "cmd-lost-200", expectedRevision: 3, rights: "owned_or_licensed", file },
      new AbortController().signal,
      (fraction, metrics) => events.push({
        fraction,
        confirmedBytes: metrics?.confirmedBytes,
        stage: metrics?.stage,
      }),
    );

    await vi.advanceTimersByTimeAsync(90_000);
    const receipt = await task;
    expect(receipt).toEqual(receiptFixture);
    // 绝不重复上传已存分片，且绝不误用 GET /uploads/{commandId} 查询部分分片。
    expect(puts.filter(item => item.duplicate)).toEqual([]);
    expect(puts).toHaveLength(4);
    expect(fetchLog.some(item => item.method === "GET" && item.url.includes("/uploads/"))).toBe(false);
    const sessionCalls = fetchLog.filter(item => item.url.endsWith("/upload-sessions") && item.method === "POST");
    expect(sessionCalls).toHaveLength(2);
    expect(sessionCalls[0]!.body?.chunkSize).toBe(1024 * 1024);
    expect(sessionCalls[1]!.body).toEqual({ ...sessionCalls[0]!.body, chunkSize });
    // 确认进度单调不回退，并清晰区分已发待确认、核对中、服务器检查。
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.fraction).toBeGreaterThanOrEqual(events[i - 1]!.fraction);
    }
    expect(events.some(e => e.stage === "awaiting_receipt")).toBe(true);
    expect(events.some(e => e.stage === "reconciling")).toBe(true);
    expect(events.at(-1)?.stage).toBe("verifying");
    expect(events.at(-1)?.fraction).toBe(1);
  });

  it("U1.4: 两片同时等待确认超时合并为单次核对，只补传明确缺失的分片", async () => {
    vi.useFakeTimers();
    const totalBytes = 18 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const uploadId = "1".repeat(32);
    const file = new File([new Uint8Array(totalBytes)], "dual-timeout.mp4", { type: "video/mp4" });
    const storedOnServer = new Set<number>();
    const putCounts: Record<number, number> = {};
    let sessionProbes = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        sessionProbes += 1;
        return Response.json({ uploadId, chunkSize, totalChunks: 5, uploadedChunks: [...storedOnServer] }, { status: 201 });
      }
      if (url.endsWith("/complete") && init?.method === "POST") {
        expect(storedOnServer.size).toBe(5);
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    class DualTimeoutXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private index = -1;
      open(_method: string, url: string) { this.index = Number(url.split("/").at(-1)); }
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        const attempt = (putCounts[this.index] ?? 0) + 1;
        putCounts[this.index] = attempt;
        setTimeout(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          // 第 0 片快速 200 放量并发至 2；随后第 1 片已落盘但丢回执、第 2 片未落盘且丢回执，两者同时超时。
          if (this.index === 1 && attempt === 1) {
            storedOnServer.add(1);
            return;
          }
          if (this.index === 2 && attempt === 1) {
            return;
          }
          storedOnServer.add(this.index);
          this.status = 200;
          this.response = { uploadId, chunkIndex: this.index, sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        }, 20);
      }
    }
    globalThis.XMLHttpRequest = DualTimeoutXhr as unknown as typeof XMLHttpRequest;

    const retryingEvents: Array<{ chunk: number | undefined; total: number | undefined }> = [];
    const task = agentApi.uploadFile(
      "conv-dual",
      { commandId: "cmd-dual-timeout", expectedRevision: 1, rights: "owned_or_licensed", file },
      new AbortController().signal,
      (_fraction, metrics) => {
        if (metrics?.stage === "retrying") {
          retryingEvents.push({ chunk: metrics.retryingChunk, total: metrics.totalChunks });
        }
      },
    );

    await vi.advanceTimersByTimeAsync(40_000);
    await task;
    // 1 次 init + 1 次合并核对（两片同时超时不得发出两次核对）。
    expect(sessionProbes).toBe(2);
    // 第 1 片已存不重发；仅补传真正缺失的第 2 片；其余分片各发一次。
    expect(putCounts).toEqual({ 0: 1, 1: 1, 2: 2, 3: 1, 4: 1 });
    expect(retryingEvents.some(e => e.chunk === 3 && e.total === 5)).toBe(true);
  });

  it("U1.4: 未知结果核对命中 completedReceipt 时立即结束整批，不再发 PUT 或 complete", async () => {
    vi.useFakeTimers();
    const totalBytes = 14 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const uploadId = "2".repeat(32);
    const file = new File([new Uint8Array(totalBytes)], "reconcile-done.mp4", { type: "video/mp4" });
    let initCalls = 0;
    let completeCalls = 0;
    let abortedSiblings = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        initCalls += 1;
        if (initCalls === 1) {
          return Response.json({ uploadId, chunkSize, totalChunks: 4, uploadedChunks: [] }, { status: 201 });
        }
        return Response.json({
          uploadId, chunkSize, totalChunks: 4, uploadedChunks: [0, 1, 2, 3], completedReceipt: receiptFixture,
        }, { status: 201 });
      }
      if (url.endsWith("/complete")) {
        completeCalls += 1;
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    const putUrls: string[] = [];
    class ReconcileCompletedXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private url = "";
      open(_method: string, url: string) { this.url = url; }
      setRequestHeader() {}
      abort() {
        if (this.url.endsWith("/chunks/2")) abortedSiblings += 1;
        this.onabort?.();
        this.onloadend?.();
      }
      send(body: Blob) {
        putUrls.push(this.url);
        if (this.url.endsWith("/chunks/0")) {
          setTimeout(() => {
            this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
            this.upload.onload?.();
            this.status = 200;
            this.response = { uploadId, chunkIndex: 0, sizeBytes: body.size };
            this.onload?.();
            this.onloadend?.();
          }, 20);
          return;
        }
        if (this.url.endsWith("/chunks/1")) {
          setTimeout(() => {
            this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
            this.upload.onload?.();
            // 丢 200 回执触发核对。
          }, 20);
        }
        // 第 2 片保持在途；核对命中 completedReceipt 时应立即终止。
      }
    }
    globalThis.XMLHttpRequest = ReconcileCompletedXhr as unknown as typeof XMLHttpRequest;

    const task = agentApi.uploadFile(
      "conv-shortcut",
      { commandId: "cmd-shortcut", expectedRevision: 1, rights: "owned_or_licensed", file },
      new AbortController().signal,
      () => {},
    );
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await task).toEqual(receiptFixture);
    expect(initCalls).toBe(2);
    expect(completeCalls).toBe(0);
    expect(putUrls).toHaveLength(3);
    expect(abortedSiblings).toBeGreaterThanOrEqual(1);
  });

  it("U1.3: 发送无进展与等待确认两阶段物理有界计时，且 401/403/400/409 绝不自动重发", async () => {
    const unknown1m = computeUploadTimeouts(1 * 1024 * 1024, { recentBps: null, activeConcurrency: 1 });
    const unknown4m1 = computeUploadTimeouts(4 * 1024 * 1024, { recentBps: null, activeConcurrency: 1 });
    const unknown4m3 = computeUploadTimeouts(4 * 1024 * 1024, { recentBps: null, activeConcurrency: 3 });
    const fast = computeUploadTimeouts(4 * 1024 * 1024, { recentBps: 5 * 1024 * 1024, activeConcurrency: 3, receiptWaitSamplesMs: [120, 180, 220] });
    const slow = computeUploadTimeouts(4 * 1024 * 1024, { recentBps: 100 * 1024, activeConcurrency: 1, receiptWaitSamplesMs: [40_000, 41_500] });

    // 未知网络与弱网物理覆盖：1 MiB × 1 覆盖 100 KiB/s（10.2s），既有 4 MiB 会话覆盖 41s / 123s，且全部严格有界 <= 180s。
    expect(unknown1m.receiptTimeoutMs).toBeGreaterThanOrEqual(30_000);
    expect(unknown4m1.receiptTimeoutMs).toBeGreaterThanOrEqual(75_000);
    expect(unknown4m1.receiptTimeoutMs).toBeLessThanOrEqual(180_000);
    expect(unknown4m3.receiptTimeoutMs).toBeGreaterThanOrEqual(140_000);
    expect(unknown4m3.receiptTimeoutMs).toBeLessThanOrEqual(180_000);

    expect(fast.sendStallTimeoutMs).toBeGreaterThanOrEqual(20_000);
    expect(fast.sendStallTimeoutMs).toBeLessThanOrEqual(60_000);
    expect(slow.sendStallTimeoutMs).toBeGreaterThan(fast.sendStallTimeoutMs);
    expect(slow.sendStallTimeoutMs).toBeLessThanOrEqual(60_000);
    expect(fast.receiptTimeoutMs).toBeGreaterThanOrEqual(15_000);
    expect(fast.receiptTimeoutMs).toBeLessThan(30_000);
    expect(slow.receiptTimeoutMs).toBeGreaterThan(fast.receiptTimeoutMs);
    expect(slow.receiptTimeoutMs).toBeLessThanOrEqual(180_000);

    // 401、403、400、409 均不得触发自动重试或二次核对。
    const file = new File([new Uint8Array(5 * 1024 * 1024)], "non-retry.mp4", { type: "video/mp4" });
    for (const [status, code] of [[401, "UNAUTHENTICATED"], [403, "FORBIDDEN"], [400, "INVALID_INPUT"], [409, "IDEMPOTENCY_CONFLICT"]] as const) {
      let initCalls = 0;
      let putCalls = 0;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/upload-sessions")) {
          initCalls += 1;
          return Response.json({ uploadId: "3".repeat(32), chunkSize: 4 * 1024 * 1024, totalChunks: 2, uploadedChunks: [] }, { status: 201 });
        }
        throw new Error(`unexpected fetch: ${String(input)}`);
      }) as typeof fetch;

      class RejectXhr {
        status = 0;
        response: unknown = null;
        responseType = "";
        upload = {};
        onload?: () => void;
        onabort?: () => void;
        onloadend?: () => void;
        open() {}
        setRequestHeader() {}
        abort() { this.onabort?.(); this.onloadend?.(); }
        send() {
          putCalls += 1;
          queueMicrotask(() => {
            this.status = status;
            this.response = { code, message: `reject-${status}`, requestId: `r-${status}`, retryAction: "none", currentRevisionId: null };
            this.onload?.();
            this.onloadend?.();
          });
        }
      }
      globalThis.XMLHttpRequest = RejectXhr as unknown as typeof XMLHttpRequest;

      await expect(agentApi.uploadFile(
        "conv-nonretry",
        { commandId: `cmd-nr-${status}`, expectedRevision: 1, rights: "owned_or_licensed", file },
        new AbortController().signal,
        () => {},
      )).rejects.toThrow(`reject-${status}`);
      expect(initCalls).toBe(1);
      expect(putCalls).toBeLessThanOrEqual(2);
    }
  });

  it("U1.3 & U1.4: 处理 429 Retry-After、畸形 200 异常响应及断连重连恢复", async () => {
    vi.useFakeTimers();
    const file = new File([new Uint8Array(9 * 1024 * 1024)], "faults.mp4", { type: "video/mp4" });
    const uploadId = "4".repeat(32);
    const stored = new Set<number>();
    let initCalls = 0;
    let disconnectReconcileOnce = true;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        initCalls += 1;
        // 第 2 片断连后的首次核对也遭遇短暂离线，重连后恢复。
        if (initCalls === 3 && disconnectReconcileOnce) {
          disconnectReconcileOnce = false;
          throw new TypeError("offline");
        }
        return Response.json({ uploadId, chunkSize: 4 * 1024 * 1024, totalChunks: 3, uploadedChunks: [...stored] }, { status: 201 });
      }
      if (url.endsWith("/complete") && init?.method === "POST") {
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    const attempts: Record<number, number> = {};
    let activeNow = 0;
    let maxAfter429 = 0;
    let saw429 = false;
    class FaultXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private index = -1;
      private retryAfter: string | null = null;
      open(_method: string, url: string) { this.index = Number(url.split("/").at(-1)); }
      setRequestHeader() {}
      getResponseHeader(name: string) { return name.toLowerCase() === "retry-after" ? this.retryAfter : null; }
      abort() { activeNow = Math.max(0, activeNow - 1); this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        const count = (attempts[this.index] ?? 0) + 1;
        attempts[this.index] = count;
        activeNow += 1;
        if (saw429) maxAfter429 = Math.max(maxAfter429, activeNow);
        queueMicrotask(() => {
          activeNow = Math.max(0, activeNow - 1);
          // 第 0 片首轮返回 429 + Retry-After: 1。
          if (this.index === 0 && count === 1) {
            saw429 = true;
            this.status = 429;
            this.retryAfter = "1";
            this.response = { code: "QUEUE_FULL", message: "请求过多", requestId: "r-429", retryAction: "wait", currentRevisionId: null };
            this.onload?.();
            this.onloadend?.();
            return;
          }
          // 第 1 片首轮已落盘但代理返回畸形 200（null body）-> 核对发现已存在，不得重发！
          if (this.index === 1 && count === 1) {
            stored.add(1);
            this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
            this.upload.onload?.();
            this.status = 200;
            this.response = null;
            this.onload?.();
            this.onloadend?.();
            return;
          }
          // 第 2 片首轮传了一半后断连 -> 核对（首次离线，online 重连后恢复）发现未落盘，补传第 2 片。
          if (this.index === 2 && count === 1) {
            this.upload.onprogress?.({ lengthComputable: true, loaded: 1024, total: body.size });
            this.onerror?.();
            this.onloadend?.();
            return;
          }
          stored.add(this.index);
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.status = 200;
          this.response = { uploadId, chunkIndex: this.index, sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = FaultXhr as unknown as typeof XMLHttpRequest;

    const task = agentApi.uploadFile(
      "conv-faults",
      { commandId: "cmd-faults", expectedRevision: 1, rights: "owned_or_licensed", file },
      new AbortController().signal,
      () => {},
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await task).toEqual(receiptFixture);
    expect(attempts[0]).toBe(2); // 429 后重试成功
    expect(attempts[1]).toBe(1); // 畸形 200 核对确认服务端已落盘 -> 0 重复
    expect(attempts[2]).toBe(2); // 断连后核对确认未落盘 -> 仅补缺片
    expect(maxAfter429).toBe(1); // 429 后降并发为 1
  });

  it("U1.4 & U1.5: 取消立即中止退避与核对且旧响应不复活；上传中切页降并发并保持旧会话分片几何", async () => {
    vi.useFakeTimers();
    // 1. 新会话基准对照（未知网络保守 1 MiB × 1，实测后按 4 MiB × 3 / 2 MiB × 2 / 1 MiB × 1 自适应）
    expect(chooseUploadChunkPlan(20 * 1024 * 1024, { recentBps: null, effectiveType: "4g", backgrounded: false }))
      .toEqual({ chunkSize: 1 * 1024 * 1024, initialConcurrency: 1 });
    expect(chooseUploadChunkPlan(20 * 1024 * 1024, { recentBps: 4 * 1024 * 1024, backgrounded: false }))
      .toEqual({ chunkSize: 4 * 1024 * 1024, initialConcurrency: 3 });
    expect(chooseUploadChunkPlan(20 * 1024 * 1024, { recentBps: 250 * 1024, backgrounded: false }))
      .toEqual({ chunkSize: 2 * 1024 * 1024, initialConcurrency: 2 });
    expect(chooseUploadChunkPlan(20 * 1024 * 1024, { recentBps: 100 * 1024, backgrounded: false }))
      .toEqual({ chunkSize: 1 * 1024 * 1024, initialConcurrency: 1 });
    expect(chooseUploadChunkPlan(20 * 1024 * 1024, { recentBps: 4 * 1024 * 1024, backgrounded: true }))
      .toEqual({ chunkSize: 4 * 1024 * 1024, initialConcurrency: 1 });

    // 2. 退避/核对中取消立即中止并发送 DELETE，绝不重新 init 或复活任务。
    const fileCancel = new File([new Uint8Array(6 * 1024 * 1024)], "cancel-reconcile.mp4", { type: "video/mp4" });
    const uploadId = "5".repeat(32);
    let reconcileResolve!: (res: Response) => void;
    let initCount = 0;
    const deleted: string[] = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE") {
        deleted.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        initCount += 1;
        if (initCount === 1) {
          return Promise.resolve(Response.json({ uploadId, chunkSize: 4 * 1024 * 1024, totalChunks: 2, uploadedChunks: [] }, { status: 201 }));
        }
        return new Promise<Response>((resolve, reject) => {
          reconcileResolve = resolve;
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    let putsSent = 0;
    class CancelDuringReconcileXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      open() {}
      setRequestHeader() {}
      abort() { this.onabort?.(); this.onloadend?.(); }
      send(body: Blob) {
        putsSent += 1;
        queueMicrotask(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.onerror?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = CancelDuringReconcileXhr as unknown as typeof XMLHttpRequest;

    const controller = new AbortController();
    const cancelTask = agentApi.uploadFile(
      "conv-c",
      { commandId: "cmd-cancel-rec", expectedRevision: 1, rights: "owned_or_licensed", file: fileCancel },
      controller.signal,
      () => {},
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(initCount).toBe(2);
    controller.abort();
    // 即便旧响应晚到，也绝不可复活任务或补发新 PUT。
    reconcileResolve?.(Response.json({ uploadId, chunkSize: 4 * 1024 * 1024, totalChunks: 2, uploadedChunks: [] }, { status: 201 }));
    await expect(cancelTask).rejects.toThrow("已取消上传");
    expect(deleted).toEqual([`/api/agent/v1/conversations/conv-c/upload-sessions/${uploadId}`]);
    const putsBeforeWait = putsSent;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putsSent).toBe(putsBeforeWait);

    // 3. 上传中切换到设置页（.agent-chat-workspace[hidden]）主动降并发为 1，切回后恢复放量，同时保持服务端 1 MiB 旧分片几何。
    vi.useRealTimers();
    const workspace = document.createElement("div");
    workspace.className = "agent-chat-workspace";
    workspace.hidden = true;
    document.body.appendChild(workspace);
    try {
      const legacyFile = new File([new Uint8Array(6 * 1024 * 1024)], "legacy-geom.mp4", { type: "video/mp4" });
      const legacyId = "6".repeat(32);
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/upload-sessions") && init?.method === "POST") {
          return Response.json({ uploadId: legacyId, chunkSize: 1024 * 1024, totalChunks: 6, uploadedChunks: [] }, { status: 201 });
        }
        if (url.endsWith("/complete") && init?.method === "POST") {
          return Response.json(receiptFixture, { status: 201 });
        }
        throw new Error(`unexpected fetch: ${init?.method} ${url}`);
      }) as typeof fetch;

      const chunkSizesSeen: number[] = [];
      let inFlightNow = 0;
      let maxInFlightHidden = 0;
      let maxInFlightVisible = 0;
      let completedChunks = 0;
      class ConcurrencyXhr {
        status = 0;
        response: unknown = null;
        responseType = "";
        upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
        onload?: () => void;
        onabort?: () => void;
        onloadend?: () => void;
        private index = -1;
        open(_method: string, url: string) { this.index = Number(url.split("/").at(-1)); }
        setRequestHeader() {}
        abort() { this.onabort?.(); this.onloadend?.(); }
        send(body: Blob) {
          chunkSizesSeen.push(body.size);
          inFlightNow += 1;
          if (workspace.hidden) maxInFlightHidden = Math.max(maxInFlightHidden, inFlightNow);
          else maxInFlightVisible = Math.max(maxInFlightVisible, inFlightNow);
          setTimeout(() => {
            inFlightNow -= 1;
            completedChunks += 1;
            // 完成第 1 片后切回对话页，允许并发逐步放量。
            if (completedChunks === 1) workspace.hidden = false;
            this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
            this.upload.onload?.();
            this.status = 200;
            this.response = { uploadId: legacyId, chunkIndex: this.index, sizeBytes: body.size };
            this.onload?.();
            this.onloadend?.();
          }, 15);
        }
      }
      globalThis.XMLHttpRequest = ConcurrencyXhr as unknown as typeof XMLHttpRequest;

      await agentApi.uploadFile(
        "conv-nav",
        { commandId: "cmd-nav", expectedRevision: 1, rights: "owned_or_licensed", file: legacyFile },
        new AbortController().signal,
        () => {},
      );
      expect(chunkSizesSeen).toEqual(Array(6).fill(1024 * 1024));
      expect(maxInFlightHidden).toBe(1);
      expect(maxInFlightVisible).toBeGreaterThan(1);
    } finally {
      workspace.remove();
    }
  });

  it("U1.5: UploadChips 清晰区分准备、发送（已确认/在途暂估）、已发待确认、核对中、重试第几片、服务器检查与已入库", () => {
    const sampleFile = new File([new Uint8Array(10 * 1024 * 1024)], "clip.mp4", { type: "video/mp4" });
    const makeJob = (id: string, patch: Partial<PendingUpload>): PendingUpload => ({
      id,
      owner: "conv-ui",
      file: sampleFile,
      phase: "uploading",
      progress: 0.4,
      totalBytes: 10 * 1024 * 1024,
      controller: new AbortController(),
      confirmedAt: 1,
      ...patch,
    });
    const pending: PendingUpload[] = [
      makeJob("p1", { phase: "queued", stage: "preparing", progress: null }),
      makeJob("p2", { stage: "sending", progress: 0.4, confirmedBytes: 4 * 1024 * 1024, inFlightBytes: 2 * 1024 * 1024, bytesPerSecond: 512 * 1024 }),
      makeJob("p3", { stage: "awaiting_receipt", progress: 0.4, confirmedBytes: 4 * 1024 * 1024 }),
      makeJob("p4", { stage: "reconciling", progress: 0.4, confirmedBytes: 4 * 1024 * 1024 }),
      makeJob("p5", { stage: "retrying", progress: 0.4, confirmedBytes: 4 * 1024 * 1024, retryingChunk: 2, totalChunks: 3 }),
      makeJob("p6", { stage: "verifying", progress: 1, confirmedBytes: 10 * 1024 * 1024 }),
    ];

    render(
      <UploadChips
        attachments={[receiptFixture.attachment]}
        pending={pending}
        onCancel={() => {}}
        onConfirm={() => {}}
        onRemove={() => {}}
      />,
    );

    expect(screen.getByText(/准备上传 · 正在校验文件/)).toBeVisible();
    expect(screen.getByText(/正在发送 40%.*已确认 4 MiB \/ 10 MiB.*在途暂估 2 MiB/)).toBeVisible();
    expect(screen.getByText(/已发待确认.*已确认 4 MiB \/ 10 MiB/)).toBeVisible();
    expect(screen.getByText(/核对已存分片中.*已确认 4 MiB \/ 10 MiB/)).toBeVisible();
    expect(screen.getByText(/正在重试第 2\/3 片.*已确认 4 MiB \/ 10 MiB/)).toBeVisible();
    expect(screen.getByText("已传输，正在检查素材")).toBeVisible();
    expect(screen.getByText(/1280×720.*已入库/)).toBeVisible();
  });

  it("U1 弱网物理保护：未知网络保守 1 MiB×1 起步、本地 XHR 瞬时满进度不误导计时，健康 100 KiB/s 弱网 13.1 MiB 零误重试零重复字节", async () => {
    vi.useFakeTimers();
    const totalBytes = 13_736_345; // 13.1 MiB（与 S2.mp4 同尺寸）
    const weakLinkBps = 100 * 1024; // 100 KiB/s
    const file = new File([new Uint8Array(totalBytes)], "S2.mp4", { type: "video/mp4" });
    const uploadId = "7".repeat(32);

    // 场景 A：新会话未知网络 -> 申请 1 MiB × 1，即使本地代理让 XHR progress 在 5ms 内写满，健康 100 KiB/s 仍零超时零重复完成。
    const initBodies: Array<{ chunkSize: number }> = [];
    let activeNow = 0;
    let maxInFlight = 0;
    let totalPutCount = 0;
    let totalPutBytes = 0;
    const putSizes: number[] = [];
    const observedBps: number[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { chunkSize: number };
        initBodies.push(body);
        const totalChunks = Math.ceil(totalBytes / body.chunkSize);
        return Response.json({ uploadId, chunkSize: body.chunkSize, totalChunks, uploadedChunks: [] }, { status: 201 });
      }
      if (url.endsWith("/complete") && init?.method === "POST") {
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    class HealthyWeakProxyXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private index = -1;
      private timer?: number;
      open(_method: string, url: string) { this.index = Number(url.split("/").at(-1)); }
      setRequestHeader() {}
      abort() {
        if (this.timer !== undefined) window.clearTimeout(this.timer);
        activeNow = Math.max(0, activeNow - 1);
        this.onabort?.();
        this.onloadend?.();
      }
      send(body: Blob) {
        totalPutCount += 1;
        totalPutBytes += body.size;
        putSizes.push(body.size);
        activeNow += 1;
        maxInFlight = Math.max(maxInFlight, activeNow);
        // 模拟本机代理/OS TCP 缓冲区：5ms 内瞬时汇报 100% 上传进度（>200 MiB/s 虚高速率）。
        window.setTimeout(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
        }, 5);
        // 真实 100 KiB/s 共享上行 + 150ms RTT 耗时后才返回 HTTP 200。
        const wireMs = Math.round((body.size * activeNow / weakLinkBps) * 1000) + 150;
        this.timer = window.setTimeout(() => {
          activeNow = Math.max(0, activeNow - 1);
          this.status = 200;
          this.response = { uploadId, chunkIndex: this.index, sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        }, wireMs);
      }
    }
    globalThis.XMLHttpRequest = HealthyWeakProxyXhr as unknown as typeof XMLHttpRequest;

    const task = agentApi.uploadFile(
      "conv-weak",
      { commandId: "cmd-weak-s2", expectedRevision: 1, rights: "owned_or_licensed", file },
      new AbortController().signal,
      (_fraction, metrics) => {
        if (metrics?.bytesPerSecond !== null && metrics?.bytesPerSecond !== undefined) {
          observedBps.push(metrics.bytesPerSecond);
        }
      },
    );

    await vi.advanceTimersByTimeAsync(160_000);
    expect(await task).toEqual(receiptFixture);
    expect(initBodies).toHaveLength(1); // 0 次过早超时核对！
    expect(initBodies[0]!.chunkSize).toBe(1024 * 1024); // 未知网络保守 1 MiB 起步
    expect(maxInFlight).toBe(1); // 测得 100 KiB/s 后始终维持并发 1，不压爆缓冲
    expect(totalPutCount).toBe(14);
    expect(totalPutBytes).toBe(totalBytes); // 0 重复字节、0 盲目重试
    expect(observedBps.length).toBeGreaterThan(0);
    expect(Math.max(...observedBps)).toBeLessThan(150 * 1024); // 汇报真实端到端吞吐而非虚高 XHR 缓冲速率

    // 场景 B：既有 4 MiB 服务端会话在 100 KiB/s 健康弱网上（每片真实 41s）也保持原分片几何、零超时零重复完成。
    resetUploadNetworkProfile();
    let legacyInitCalls = 0;
    let legacyPutCount = 0;
    let legacyPutBytes = 0;
    const legacyFile = new File([new Uint8Array(9 * 1024 * 1024)], "legacy-4m-weak.mp4", { type: "video/mp4" });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/upload-sessions") && init?.method === "POST") {
        legacyInitCalls += 1;
        return Response.json({ uploadId, chunkSize: 4 * 1024 * 1024, totalChunks: 3, uploadedChunks: [] }, { status: 201 });
      }
      if (url.endsWith("/complete") && init?.method === "POST") {
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    class LegacyWeakXhr extends HealthyWeakProxyXhr {
      override send(body: Blob) {
        legacyPutCount += 1;
        legacyPutBytes += body.size;
        super.send(body);
      }
    }
    globalThis.XMLHttpRequest = LegacyWeakXhr as unknown as typeof XMLHttpRequest;

    const legacyTask = agentApi.uploadFile(
      "conv-weak-legacy",
      { commandId: "cmd-weak-legacy", expectedRevision: 1, rights: "owned_or_licensed", file: legacyFile },
      new AbortController().signal,
      () => {},
    );
    await vi.advanceTimersByTimeAsync(110_000);
    expect(await legacyTask).toEqual(receiptFixture);
    expect(legacyInitCalls).toBe(1);
    expect(legacyPutCount).toBe(3);
    expect(legacyPutBytes).toBe(legacyFile.size);
  });

  it("#50-U1: 卸载/暂停与 resume 替换控制器不发 DELETE 保留服务端断点，仅显式用户取消才发一次 DELETE", async () => {
    const totalBytes = 6 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const uploadId = "a".repeat(32);
    const file = new File([new Uint8Array(totalBytes)], "resume-checkpoint.mp4", { type: "video/mp4" });
    const conv: Conversation = { id: "conv-50", title: "断点保护", revision: 1, updatedAt: "2026-12-13T00:00:00.000Z" };
    const storedOnServer = new Set<number>();
    const deleteCalls: string[] = [];
    let abortedXhrs = 0;
    let holdChunk1 = true;
    let markChunk1InFlight!: () => void;
    let chunk1InFlight = new Promise<void>(resolve => { markChunk1InFlight = resolve; });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "DELETE") {
        deleteCalls.push(url);
        storedOnServer.clear();
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/upload-sessions") && method === "POST") {
        return Response.json({ uploadId, chunkSize, totalChunks: 2, uploadedChunks: [...storedOnServer] }, { status: 201 });
      }
      if (url.endsWith("/complete") && method === "POST") {
        expect([...storedOnServer].sort()).toEqual([0, 1]);
        return Response.json(receiptFixture, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    class CheckpointXhr {
      status = 0;
      response: unknown = null;
      responseType = "";
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      private index = -1;
      private aborted = false;
      open(_method: string, url: string) { this.index = Number(url.split("/").at(-1)); }
      setRequestHeader() {}
      abort() {
        this.aborted = true;
        abortedXhrs += 1;
        this.onabort?.();
        this.onloadend?.();
      }
      send(body: Blob) {
        if (this.index === 1 && holdChunk1) {
          markChunk1InFlight();
          return;
        }
        queueMicrotask(() => {
          if (this.aborted) return;
          storedOnServer.add(this.index);
          this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
          this.upload.onload?.();
          this.status = 200;
          this.response = { uploadId, chunkIndex: this.index, sizeBytes: body.size };
          this.onload?.();
          this.onloadend?.();
        });
      }
    }
    globalThis.XMLHttpRequest = CheckpointXhr as unknown as typeof XMLHttpRequest;

    // 1. 组件卸载（刷新/离开工作台）：立即中止在途 XHR，但绝不发 DELETE，服务端 chunk 0 断点完整保留。
    const firstHook = renderHook(() => useComposerUploads());
    act(() => { firstHook.result.current.stage("conv-50", [file]); });
    const commandId = firstHook.result.current.entries[0]!.id;
    let firstUploadPromise!: Promise<void>;
    act(() => {
      firstUploadPromise = firstHook.result.current.upload("conv-50", async () => conv, () => {});
    });
    await chunk1InFlight;
    expect([...storedOnServer]).toEqual([0]);
    firstHook.unmount();
    await firstUploadPromise;
    expect(abortedXhrs).toBe(1);
    expect(deleteCalls).toEqual([]);
    expect([...storedOnServer]).toEqual([0]);

    // 2. resume 替换在途旧控制器：中止旧 XHR 但绝不发 DELETE，新尝试顺利从 chunk 0 断点续传并完成入库。
    chunk1InFlight = new Promise<void>(resolve => { markChunk1InFlight = resolve; });
    const secondHook = renderHook(() => useComposerUploads());
    act(() => { secondHook.result.current.stage("conv-50", [file]); });
    const resumeId = secondHook.result.current.entries[0]!.id;
    let oldAttempt!: Promise<void>;
    act(() => {
      oldAttempt = secondHook.result.current.upload("conv-50", async () => conv, () => {});
    });
    await chunk1InFlight;
    holdChunk1 = false;
    const receipts: UploadReceipt[] = [];
    await act(async () => {
      await secondHook.result.current.resume(
        "conv-50",
        { commandId: resumeId, fileName: file.name, mimeType: file.type, sizeBytes: file.size, rights: "owned_or_licensed", createdAt: Date.now(), expectedRevision: 1, uploadId },
        file,
        async () => conv,
        r => receipts.push(r),
        () => true,
      );
    });
    await oldAttempt;
    expect(deleteCalls).toEqual([]);
    expect(abortedXhrs).toBe(2);
    expect(receipts).toEqual([receiptFixture]);
    secondHook.unmount();

    // 3. 显式用户取消（remove）：立即中止在途 XHR 且精确发送一次 DELETE 清理服务端分片目录。
    storedOnServer.clear();
    holdChunk1 = true;
    chunk1InFlight = new Promise<void>(resolve => { markChunk1InFlight = resolve; });
    const thirdHook = renderHook(() => useComposerUploads());
    act(() => { thirdHook.result.current.stage("conv-50", [file]); });
    const cancelId = thirdHook.result.current.entries[0]!.id;
    let cancelledAttempt!: Promise<void>;
    act(() => {
      cancelledAttempt = thirdHook.result.current.upload("conv-50", async () => conv, () => {});
    });
    await chunk1InFlight;
    act(() => { thirdHook.result.current.remove(cancelId); });
    await cancelledAttempt;
    expect(deleteCalls).toEqual([`/api/agent/v1/conversations/conv-50/upload-sessions/${uploadId}`]);
    expect(storedOnServer.size).toBe(0);
    expect(commandId).not.toBe("");
    thirdHook.unmount();
  });

  it("hashBlobSha256 保持 <= 1 MiB 切片、超过单帧预算时协作让出主线程并支持进度与中途取消", async () => {
    const totalBytes = 2 * 1024 * 1024 + 512 * 1024;
    const raw = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i += 4096) raw[i] = (i >>> 12) & 0xff;
    const blob = new Blob([raw], { type: "video/mp4" });
    const sliceSizes: number[] = [];
    const origSlice = Blob.prototype.slice;
    vi.spyOn(Blob.prototype, "slice").mockImplementation(function (this: Blob, start?: number, end?: number, contentType?: string) {
      if (this === blob) sliceSizes.push((end ?? this.size) - (start ?? 0));
      return origSlice.call(this, start, end, contentType);
    });
    let fakeNow = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      fakeNow += 10;
      return fakeNow;
    });
    const progressPoints: number[] = [];
    let interleavedTimerRanBeforeEnd = false;
    let hashDone = false;
    setTimeout(() => {
      if (!hashDone) interleavedTimerRanBeforeEnd = true;
    }, 0);

    const hex = await hashBlobSha256(blob, undefined, undefined, (hashed, total) => {
      expect(total).toBe(totalBytes);
      progressPoints.push(hashed);
    });
    hashDone = true;

    expect(hex).toBe(await referenceSha256Hex(raw));
    expect(sliceSizes).toEqual([1024 * 1024, 1024 * 1024, 512 * 1024]);
    expect(progressPoints.length).toBeGreaterThanOrEqual(10);
    expect(progressPoints.at(-1)).toBe(totalBytes);
    expect(interleavedTimerRanBeforeEnd).toBe(true);

    const abort = new AbortController();
    let abortedAtBytes = 0;
    await expect(hashBlobSha256(blob, abort.signal, undefined, hashed => {
      abortedAtBytes = hashed;
      if (hashed >= 512 * 1024) abort.abort();
    })).rejects.toThrow();
    expect(abortedAtBytes).toBe(512 * 1024);
  });

  it("createUploadRecoveryManager 区分未传完分片与完成结果不明：零 404 轮询风暴、有界退避、切后台暂停与终态停止", async () => {
    vi.useFakeTimers();
    const convId = "conv-recover";
    const size100MiB = 100 * 1024 * 1024;
    const uploadId = "9".repeat(32);

    // 1. 已知仍有未传分片（100 MiB 中断后刷新）：单次查现有 session 显示服务端已确认字节，0 次 404 回执轮询。
    const statusesA: Record<string, UploadRecoveryStatus>[] = [];
    const updatedIntentsA: unknown[] = [];
    const readReceiptA = vi.fn();
    const querySessionA = vi.fn(async () => ({
      uploadId,
      chunkSize: 4 * 1024 * 1024,
      totalChunks: 25,
      uploadedChunks: [0, 1, 2, 3, 4],
    }));
    const mgrA = createUploadRecoveryManager({
      conversationId: convId,
      isSkipped: () => false,
      onReceipt: () => {},
      onUpdateIntent: intent => updatedIntentsA.push(intent),
      onError: () => {},
      onStatusChange: s => statusesA.push(s),
      readReceipt: readReceiptA,
      querySession: querySessionA,
    });
    mgrA.sync([{
      commandId: "cmd-100m",
      fileName: "clip-100m.mp4",
      mimeType: "video/mp4",
      sizeBytes: size100MiB,
      digest: "d".repeat(64),
      rights: "owned_or_licensed",
      createdAt: 1,
      expectedRevision: 1,
      uploadId,
      uploadStage: "uploading",
      confirmedBytes: 8 * 1024 * 1024,
      confirmedChunks: 2,
      totalChunks: 25,
    }]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(querySessionA).toHaveBeenCalledTimes(1);
    expect(readReceiptA).not.toHaveBeenCalled();
    expect(statusesA.at(-1)?.["cmd-100m"]).toEqual({
      kind: "incomplete",
      confirmedBytes: 20 * 1024 * 1024,
      confirmedChunks: 5,
      totalChunks: 25,
      serverVerified: true,
    });
    expect(updatedIntentsA.at(-1)).toMatchObject({
      uploadStage: "uploading",
      confirmedBytes: 20 * 1024 * 1024,
      confirmedChunks: 5,
      totalChunks: 25,
    });
    mgrA.dispose();

    // 2. 旧草稿（缺 uploadStage）首次 404 后自动查一次 session 发现仍有缺失分片 -> 立刻停询。
    const readReceiptLegacy = vi.fn(async () => {
      throw new AgentApiError({ status: 404, code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null });
    });
    const querySessionLegacy = vi.fn(async () => ({
      uploadId,
      chunkSize: 4 * 1024 * 1024,
      totalChunks: 25,
      uploadedChunks: [0, 1],
    }));
    const legacyStatuses: Record<string, UploadRecoveryStatus>[] = [];
    const mgrLegacy = createUploadRecoveryManager({
      conversationId: convId,
      isSkipped: () => false,
      onReceipt: () => {},
      onUpdateIntent: () => {},
      onError: () => {},
      onStatusChange: s => legacyStatuses.push(s),
      readReceipt: readReceiptLegacy,
      querySession: querySessionLegacy,
    });
    mgrLegacy.sync([{
      commandId: "cmd-legacy-chunk",
      fileName: "legacy-100m.mp4",
      mimeType: "video/mp4",
      sizeBytes: size100MiB,
      digest: "e".repeat(64),
      rights: "owned_or_licensed",
      createdAt: 1,
      expectedRevision: 1,
      uploadId,
    }]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(readReceiptLegacy).toHaveBeenCalledTimes(1);
    expect(querySessionLegacy).toHaveBeenCalledTimes(1);
    expect(legacyStatuses.at(-1)?.["cmd-legacy-chunk"]).toMatchObject({
      kind: "incomplete",
      confirmedBytes: 8 * 1024 * 1024,
      confirmedChunks: 2,
      totalChunks: 25,
      serverVerified: true,
    });
    mgrLegacy.dispose();

    // 3. 完成结果不明（单文件或全分片已发）：有界退避 [4s, 8s, 15s, 30s] 共 5 次后停止；隐藏页暂停；409 立即停止并报错。
    const readReceiptBackoff = vi.fn(async () => {
      throw new AgentApiError({ status: 404, code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null });
    });
    const backoffStatuses: Record<string, UploadRecoveryStatus>[] = [];
    const mgrBackoff = createUploadRecoveryManager({
      conversationId: convId,
      isSkipped: () => false,
      onReceipt: () => {},
      onUpdateIntent: () => {},
      onError: () => {},
      onStatusChange: s => backoffStatuses.push(s),
      readReceipt: readReceiptBackoff,
    });
    mgrBackoff.sync([{
      commandId: "cmd-completing",
      fileName: "small.mp4",
      mimeType: "video/mp4",
      sizeBytes: 2 * 1024 * 1024,
      digest: "f".repeat(64),
      rights: "owned_or_licensed",
      createdAt: 1,
      uploadStage: "completing",
    }]);
    // 首次立即查 + 退避 4s/8s/15s/30s 后停止，不再继续请求。
    const totalBackoffMs = RECEIPT_RECOVERY_BACKOFF_MS.reduce((a, b) => a + b, 0);
    await vi.advanceTimersByTimeAsync(totalBackoffMs + 120_000);
    expect(readReceiptBackoff).toHaveBeenCalledTimes(1 + RECEIPT_RECOVERY_BACKOFF_MS.length);
    expect(backoffStatuses.at(-1)?.["cmd-completing"]).toMatchObject({ kind: "stopped", reason: "exhausted" });
    mgrBackoff.dispose();

    // 4. 页面不可见时暂停退避计时，恢复可见后再核对一次并立即收齐回执。
    const visSpy = vi.spyOn(document, "visibilityState", "get");
    visSpy.mockReturnValue("visible");
    let visCalls = 0;
    const recoveredReceipts: UploadReceipt[] = [];
    const readReceiptVis = vi.fn(async () => {
      visCalls += 1;
      if (visCalls === 1) {
        throw new AgentApiError({ status: 404, code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null });
      }
      return receiptFixture;
    });
    const mgrVis = createUploadRecoveryManager({
      conversationId: convId,
      isSkipped: () => false,
      onReceipt: r => recoveredReceipts.push(r),
      onUpdateIntent: () => {},
      onError: () => {},
      onStatusChange: () => {},
      readReceipt: readReceiptVis,
    });
    mgrVis.sync([{
      commandId: "cmd-vis",
      fileName: "vis.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024 * 1024,
      digest: "a".repeat(64),
      rights: "owned_or_licensed",
      createdAt: 1,
      uploadStage: "completing",
    }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(readReceiptVis).toHaveBeenCalledTimes(1);
    visSpy.mockReturnValue("hidden");
    mgrVis.handleVisibilityChange();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readReceiptVis).toHaveBeenCalledTimes(1);
    visSpy.mockReturnValue("visible");
    mgrVis.handleVisibilityChange();
    await Promise.resolve();
    await Promise.resolve();
    expect(readReceiptVis).toHaveBeenCalledTimes(2);
    expect(recoveredReceipts).toEqual([receiptFixture]);
    mgrVis.dispose();

    // 5. 409 冲突立即停止并上报错误。
    const conflictErrors: string[] = [];
    const readReceipt409 = vi.fn(async () => {
      throw new AgentApiError({ status: 409, code: "IDEMPOTENCY_CONFLICT", message: "命令冲突", requestId: "r-409", retryAction: "none", currentRevisionId: null });
    });
    const mgr409 = createUploadRecoveryManager({
      conversationId: convId,
      isSkipped: () => false,
      onReceipt: () => {},
      onUpdateIntent: () => {},
      onError: (_intent, msg) => conflictErrors.push(msg),
      onStatusChange: () => {},
      readReceipt: readReceipt409,
    });
    mgr409.sync([{
      commandId: "cmd-409",
      fileName: "conflict.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024 * 1024,
      digest: "b".repeat(64),
      rights: "owned_or_licensed",
      createdAt: 1,
      uploadStage: "completing",
    }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readReceipt409).toHaveBeenCalledTimes(1);
    expect(conflictErrors).toEqual(["命令冲突"]);
    mgr409.dispose();
  });

  it("UploadChips 展示分片哈希校验进度、恢复中已确认分片与停止核对状态", () => {
    const file = new File([new Uint8Array(1024)], "big.mp4", { type: "video/mp4" });
    const hashingJob: PendingUpload = {
      id: "hash-1",
      owner: "conv-1",
      file,
      phase: "queued",
      stage: "preparing",
      progress: 0.4,
      loadedBytes: 40 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      confirmedAt: Date.now(),
      controller: new AbortController(),
    };
    render(<UploadChips
      pending={[hashingJob]}
      recovering={[
        {
          commandId: "rec-incomplete",
          fileName: "interrupted.mp4",
          mimeType: "video/mp4",
          sizeBytes: 100 * 1024 * 1024,
          digest: "1".repeat(64),
          rights: "owned_or_licensed",
          createdAt: 1,
          uploadStage: "uploading",
          confirmedBytes: 20 * 1024 * 1024,
          confirmedChunks: 5,
          totalChunks: 25,
        },
        {
          commandId: "rec-stopped",
          fileName: "unknown.mp4",
          mimeType: "video/mp4",
          sizeBytes: 2 * 1024 * 1024,
          digest: "2".repeat(64),
          rights: "owned_or_licensed",
          createdAt: 1,
          uploadStage: "completing",
        },
        {
          commandId: "rec-verifying",
          fileName: "verify.mp4",
          mimeType: "video/mp4",
          sizeBytes: 50 * 1024 * 1024,
          digest: "3".repeat(64),
          rights: "owned_or_licensed",
          createdAt: 1,
        },
      ]}
      recoveryStatuses={{
        "rec-incomplete": { kind: "incomplete", confirmedBytes: 20 * 1024 * 1024, confirmedChunks: 5, totalChunks: 25, serverVerified: true },
        "rec-stopped": { kind: "stopped", reason: "exhausted" },
      }}
      verifyingRecovery={{ commandId: "rec-verifying", loadedBytes: 25 * 1024 * 1024, totalBytes: 50 * 1024 * 1024 }}
      onCancel={() => {}}
      onResumeRecovering={() => {}}
      onRemoveRecovering={() => {}}
    />);
    expect(screen.getByText(/正在校验文件 40% · 40 MiB \/ 100 MiB/)).toBeVisible();
    expect(screen.getByText(/已确认 20 MiB \/ 100 MiB（5\/25 片） · 仍有未传分片，选择原文件继续/)).toBeVisible();
    expect(screen.getByText(/2 MiB · 尚未查到上次上传回执，选择原文件继续或移除/)).toBeVisible();
    expect(screen.getByText(/正在校验原文件 50% · 25 MiB \/ 50 MiB/)).toBeVisible();
    expect(screen.getByRole("button", { name: "校验中…" })).toBeDisabled();
  });

  it("UploadChips 对预计剩余时间统一取整一次再进位，不出现 60 秒且保留合法零值", () => {
    const file = new File([new Uint8Array(1024)], "clip.mp4", { type: "video/mp4" });
    const totalBytes = 64 * 1024 * 1024;
    const speed = 1000;
    const renderDetail = (overrides: Partial<PendingUpload>) => {
      const view = render(<UploadChips
        pending={[{
          id: "eta-1",
          owner: "conv-1",
          file,
          phase: "uploading",
          stage: "sending",
          progress: 0.25,
          totalBytes,
          confirmedBytes: 0,
          inFlightBytes: 0,
          bytesPerSecond: speed,
          confirmedAt: Date.now(),
          controller: new AbortController(),
          ...overrides,
        }]}
        onCancel={() => {}}
      />);
      const text = view.container.querySelector(".agent-upload-caption small")?.textContent ?? "";
      view.unmount();
      return text;
    };

    const cases: ReadonlyArray<readonly [number, string]> = [
      [400, "约 1 秒"],
      [45_000, "约 45 秒"],
      [59_600, "约 1 分"],
      [119_600, "约 2 分"],
      [125_000, "约 2 分 5 秒"],
      [359_600, "约 6 分"],
      [3_599_600, "约 1.0 小时"],
      [5_400_000, "约 1.5 小时"],
    ];
    for (const [remainingBytes, expectedEta] of cases) {
      const detail = renderDetail({ confirmedBytes: totalBytes - remainingBytes, inFlightBytes: 0 });
      expect(detail.split(" · ").at(-1)).toBe(expectedEta);
      expect(detail).not.toContain("60 秒");
    }

    // 保留合法零值：confirmedBytes=0 正常展示 0% 与进位 ETA；remaining=0 或 0/负数/非有限速率不显示 ETA
    const zeroConfirmed = renderDetail({ totalBytes: 359_600, confirmedBytes: 0, inFlightBytes: 0 });
    expect(zeroConfirmed).toContain("正在发送 0%");
    expect(zeroConfirmed.split(" · ").at(-1)).toBe("约 6 分");
    expect(renderDetail({ totalBytes: 1_000_000, confirmedBytes: 600_000, inFlightBytes: 400_000 })).not.toContain("约 ");
    for (const badSpeed of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(renderDetail({ totalBytes: 1_000_000, confirmedBytes: 0, bytesPerSecond: badSpeed })).not.toContain("约 ");
    }

    // 非分片 loadedBytes 路径共用同一进位规则
    const loadedDetail = renderDetail({ confirmedBytes: undefined, inFlightBytes: undefined, totalBytes: 359_600, loadedBytes: 0 });
    expect(loadedDetail.split(" · ").at(-1)).toBe("约 6 分");
  });

  it("reconcileCompletedUploadReceipt：慢提交 404→200、断网 online 唤醒恢复、401/409 立即止损、有界耗尽不重传与取消中止", async () => {
    vi.useFakeTimers();
    const intent = {
      commandId: "cmd-reconcile-live",
      fileName: "last-64m.mp4",
      mimeType: "video/mp4",
      sizeBytes: 64 * 1024 * 1024,
      digest: "c".repeat(64),
      rights: "owned_or_licensed" as const,
      createdAt: 1,
      expectedRevision: 19,
      uploadStage: "completing" as const,
    };

    // 1. 慢 /complete 尚未入库（前 2 次 404），第 3 次入库后 200 恢复。
    let slowCalls = 0;
    const readSlow = vi.fn(async () => {
      slowCalls += 1;
      if (slowCalls <= 2) {
        throw new AgentApiError({ status: 404, code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null });
      }
      return receiptFixture;
    });
    const slowPromise = reconcileCompletedUploadReceipt("conv-1", intent, new AbortController().signal, { readReceipt: readSlow });
    await vi.advanceTimersByTimeAsync(1_000 + 4_000 + 50);
    expect(await slowPromise).toEqual(receiptFixture);
    expect(readSlow).toHaveBeenCalledTimes(3);

    // 2. 瞬断后 online 事件立即唤醒，不必苦等退避窗口。
    let blipCalls = 0;
    const readBlip = vi.fn(async () => {
      blipCalls += 1;
      if (blipCalls === 1) throw new Error("连接暂不可用，请检查服务后重试。");
      return receiptFixture;
    });
    const blipPromise = reconcileCompletedUploadReceipt("conv-1", intent, new AbortController().signal, { readReceipt: readBlip });
    await Promise.resolve();
    await Promise.resolve();
    expect(readBlip).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("online"));
    expect(await blipPromise).toEqual(receiptFixture);
    expect(readBlip).toHaveBeenCalledTimes(2);

    // 3. 401 / 409 终态拒绝：单次即停并向上抛错，绝不重试。
    for (const [status, code] of [[401, "UNAUTHENTICATED"], [409, "IDEMPOTENCY_CONFLICT"]] as const) {
      const readTerminal = vi.fn(async () => {
        throw new AgentApiError({ status, code, message: `terminal-${status}`, requestId: `r-${status}`, retryAction: "none", currentRevisionId: null });
      });
      await expect(
        reconcileCompletedUploadReceipt("conv-1", intent, new AbortController().signal, { readReceipt: readTerminal }),
      ).rejects.toThrow(`terminal-${status}`);
      expect(readTerminal).toHaveBeenCalledTimes(1);
    }

    // 4. 服务端确实未入库（持续 404）：严格有界退避后返回 null 交由上层报可恢复失败。
    const readMissing = vi.fn(async () => {
      throw new AgentApiError({ status: 404, code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null });
    });
    const missingPromise = reconcileCompletedUploadReceipt("conv-1", intent, new AbortController().signal, { readReceipt: readMissing });
    const totalWait = IN_FLIGHT_RECEIPT_RECONCILE_BACKOFF_MS.reduce((a, b) => a + b, 0);
    await vi.advanceTimersByTimeAsync(totalWait + 10_000);
    expect(await missingPromise).toBeNull();
    expect(readMissing).toHaveBeenCalledTimes(1 + IN_FLIGHT_RECEIPT_RECONCILE_BACKOFF_MS.length);

    // 5. 用户取消（AbortSignal）立即终止退避并返回 null。
    const abortCtrl = new AbortController();
    const readAbort = vi.fn(async () => {
      throw new Error("连接暂不可用");
    });
    const abortPromise = reconcileCompletedUploadReceipt("conv-1", intent, abortCtrl.signal, { readReceipt: readAbort });
    await Promise.resolve();
    await Promise.resolve();
    abortCtrl.abort();
    expect(await abortPromise).toBeNull();
    expect(readAbort).toHaveBeenCalledTimes(1);
  });

  it("validateClientUploadFile 在提交前拦截空文件、超限图片/音频/视频与不支持扩展名", () => {
    const fakeFile = (name: string, size: number, type = "application/octet-stream") => {
      const file = new File(["x"], name, { type });
      Object.defineProperty(file, "size", { value: size });
      return file;
    };
    expect(validateClientUploadFile(fakeFile("empty.mp4", 0, "video/mp4"))).toContain("0 字节");
    expect(validateClientUploadFile(fakeFile("big.png", 30 * 1024 * 1024 + 1, "image/png"))).toContain("30 MiB");
    expect(validateClientUploadFile(fakeFile("big.mp3", 100 * 1024 * 1024 + 1, "audio/mpeg"))).toContain("100 MiB");
    expect(validateClientUploadFile(fakeFile("huge.mp4", 1024 * 1024 * 1024 + 1, "video/mp4"))).toContain("1024 MiB");
    expect(validateClientUploadFile(fakeFile("clip.mkv", 1024, "video/x-matroska"))).toContain("JPG、PNG、WebP、MP4、MOV、WebM、MP3 或 WAV");
    expect(validateClientUploadFile(fakeFile("ok.png", 30 * 1024 * 1024, "image/png"))).toBeNull();
    expect(validateClientUploadFile(fakeFile("ok.wav", 100 * 1024 * 1024, "audio/wav"))).toBeNull();
    expect(validateClientUploadFile(fakeFile("ok.mov", 1024 * 1024 * 1024, "video/quicktime"))).toBeNull();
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
