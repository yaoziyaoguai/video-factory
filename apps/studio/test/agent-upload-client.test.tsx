import { afterEach, describe, expect, it, vi } from "vitest";
import { agentApi } from "../src/client/agent/api.js";
import type { UploadReceipt } from "../src/shared/agent/generated/contracts.js";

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
    let completeSignal: AbortSignal | undefined;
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
        completeSignal = init?.signal ?? undefined;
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
    expect(completeSignal?.aborted).toBe(true);
    expect(deletedUrls).toEqual([`/api/agent/v1/conversations/conv-cancel/upload-sessions/${"c".repeat(32)}`]);
  });
});
