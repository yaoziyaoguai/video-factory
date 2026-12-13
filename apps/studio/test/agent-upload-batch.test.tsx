import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { resetUploadNetworkProfile } from "../src/client/agent/api.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import type { MessageInput, UploadReceipt } from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

it.each(["成功后丢回执", "丢回执期间另一标签改名", "合并摘要错误", "取消上传", "提交后取消上传"] as const)("双文件预约按首件的实际结果处理：%s", async scenario => {
  resetUploadNetworkProfile();
  const dir = await mkdtemp(path.join(tmpdir(), "frame-upload-batch-"));
  const runtime = await buildLocalRuntime(dir);
  const origin = "http://batch.test", owner = "batch-owner";
  const app = buildFrameApp({ agent: { service: runtime.service, uiOrigin: origin, resolveOwner: () => owner } });
  const uploads: UploadReceipt[] = [];
  const messages: MessageInput[] = [];
  const initialRevisions: number[] = [];
  const chunks: { url: string; size: number }[] = [];
  const completeCalls: { url: string; expectedRevision: number }[] = [];
  const completeResults: { status: number; code?: string }[] = [];
  const deleteStatuses: number[] = [];
  const renamed = scenario === "丢回执期间另一标签改名";
  const replyLost = scenario === "成功后丢回执" || renamed;
  const cancelledBeforeCommit = scenario === "取消上传";
  const cancelled = cancelledBeforeCommit || scenario === "提交后取消上传";
  const firstCommitted = replyLost || scenario === "提交后取消上传";
  let markFirstReady!: () => void;
  const firstReady = new Promise<void>(resolve => { markFirstReady = resolve; });
  let drop!: () => void;
  const dropFirstReply = new Promise<void>(resolve => { drop = resolve; });
  try {
    const conversation = runtime.service.createConversation(owner, { commandId: "create", title: "原上传预约" }).conversation;
    const conversationUrl = `/api/agent/v1/conversations/${conversation.id}`;
    const finalTitle = renamed ? "另一标签的新名称" : conversation.title;
    runtime.host.faux!.setResponses([fauxAssistantMessage("收到了两段配音。")]);
    // 浏览器通过进程内 HTTP 传输访问正式路由，可以精确控制第一次 complete 应答到达的时刻。
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET") as "GET" | "POST" | "DELETE";
      const payload = typeof init?.body === "string" ? init.body : undefined;
      if (url.endsWith("/messages") && method === "POST") messages.push(JSON.parse(payload!));
      const completing = url.endsWith("/complete");
      const firstComplete = completing && completeCalls.length === 0;
      if (completing) completeCalls.push({ url, expectedRevision: JSON.parse(payload!).expectedRevision });
      if (firstComplete && cancelledBeforeCommit) {
        markFirstReady();
        await dropFirstReply;
        init!.signal!.throwIfAborted();
      }
      const res = await app.inject({ method, url, headers: { ...Object.fromEntries(new Headers(init?.headers)), origin },
        ...(payload === undefined ? {} : { payload }) });
      if (url.endsWith("/upload-sessions") && method === "POST") initialRevisions.push(JSON.parse(payload!).expectedRevision);
      if (completing) {
        if (res.statusCode === 201) {
          completeResults.push({ status: 201 });
          uploads.push(res.json<UploadReceipt>());
        } else {
          completeResults.push({ status: res.statusCode, code: res.json().code });
        }
        if (firstComplete) {
          markFirstReady();
          await dropFirstReply;
          init!.signal!.throwIfAborted();
          if (replyLost) throw new TypeError("complete response lost");
        }
      }
      if (method === "DELETE") deleteStatuses.push(res.statusCode);
      return new Response(res.statusCode === 204 ? null : res.body, { status: res.statusCode, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("XMLHttpRequest", class {
      upload = {};
      status = 0;
      response: unknown;
      onload!: () => void;
      onloadend!: () => void;
      url = "";
      headers: Record<string, string> = { origin };
      open(_method: string, url: string) { this.url = url; }
      setRequestHeader(key: string, value: string) { this.headers[key] = value; }
      async send(blob: Blob) {
        chunks.push({ url: this.url, size: blob.size });
        const bytes = Buffer.from(await blob.arrayBuffer());
        if (scenario === "合并摘要错误" && initialRevisions.length === 1 && this.url.endsWith("/chunks/0")) {
          bytes[1024] = bytes[1024]! ^ 1;
        }
        const res = await app.inject({ method: "PUT", url: this.url, headers: this.headers, payload: bytes });
        this.status = res.statusCode;
        this.response = res.json();
        this.onload();
        this.onloadend();
      }
    });
    vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
    const file = path.join(dir, "audio.wav");
    await promisify(execFile)("ffmpeg", ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
      "sine=frequency=480:duration=24", "-ar", "48000", "-ac", "2", "-bitexact", file]);
    const first = new Uint8Array(await readFile(file));
    expect(first.length).toBe(4_608_044);
    const second = first.slice();
    second[1024] = second[1024]! ^ 1;
    const files = [new File([first], "first.wav", { type: "audio/wav" }), new File([second], "second.wav", { type: "audio/wav" })];
    render(<MemoryRouter initialEntries={[`/agent/${conversation.id}`]}><Routes>
      <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
    </Routes></MemoryRouter>);
    await screen.findByRole("heading", { name: conversation.title });
    const composer = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(composer, "使用这两段配音");
    fireEvent.drop(composer, { dataTransfer: { files } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await userEvent.click(await screen.findByRole("button", { name: "上传完成后自动发送" }));
    // 等首个真实 complete 请求到达闸门，不用 DOM 的默认轮询时限约束媒体处理。
    await firstReady;
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
    expect(messages).toHaveLength(0);
    const revisionAfterFirst = conversation.revision + Number(firstCommitted);
    expect(runtime.service.readConversation(owner, conversation.id).revision).toBe(revisionAfterFirst);
    const secondExpectedRevision = revisionAfterFirst + Number(renamed);
    if (renamed) {
      const result = await app.inject({ method: "PATCH", url: conversationUrl,
        headers: { origin, "content-type": "application/json", "x-video-factory-request": "studio" },
        payload: { commandId: "rename-in-other-tab", expectedRevision: revisionAfterFirst, title: finalTitle },
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({ revision: secondExpectedRevision, title: finalTitle });
    }
    if (cancelled) await userEvent.click(screen.getByRole("button", { name: "取消上传 first.wav" }));
    drop();
    const completed = { status: 201 };
    const expectedResults = replyLost ? [completed, completed, completed]
      : cancelledBeforeCommit ? [completed]
      : firstCommitted ? [completed, completed] : [{ status: 400, code: "INVALID_INPUT" }, completed];
    await waitFor(() => expect(completeResults).toHaveLength(expectedResults.length), { timeout: 4000 });
    expect(completeResults).toEqual(expectedResults);
    expect(initialRevisions).toEqual([conversation.revision, secondExpectedRevision]);
    expect(completeCalls.map(call => call.expectedRevision)).toEqual(replyLost
      ? [conversation.revision, conversation.revision, secondExpectedRevision]
      : [conversation.revision, secondExpectedRevision]);

    const sessions = new Set(completeCalls.map(call => call.url.slice(0, -"/complete".length)));
    expect(sessions.size).toBe(2);
    const [firstSessionUrl] = [...sessions];
    const firstSessionChunks = chunks.filter(chunk => chunk.url.startsWith(`${firstSessionUrl}/chunks/`));
    // 未知网络首件保守 1 MiB 起步（5 片），零重复分片且逐片字节之和精确等于原文件大小。
    expect(firstSessionChunks).toHaveLength(5);
    for (const url of sessions) {
      const sessionChunks = chunks.filter(chunk => chunk.url.startsWith(`${url}/chunks/`));
      expect(new Set(sessionChunks.map(c => c.url)).size).toBe(sessionChunks.length);
      expect(sessionChunks.reduce((sum, c) => sum + c.size, 0)).toBe(4_608_044);
    }

    if (replyLost) {
      await waitFor(() => expect(messages).toHaveLength(1), { timeout: 4000 });
      expect(completeCalls[1]).toEqual(completeCalls[0]);
      expect(uploads[1]).toEqual(uploads[0]);
      expect(uploads[1]!.conversation).toMatchObject({ revision: revisionAfterFirst, title: conversation.title });
      const attachments = [uploads[1]!.attachment, uploads[2]!.attachment];
      expect(messages[0]).toMatchObject({ text: "使用这两段配音", uploads: attachments.map(item => item.source) });
      await waitFor(() => expect(runtime.service.snapshot(owner, conversation.id).messages.items.filter(item => item.role === "user"))
        .toEqual([expect.objectContaining({ state: "completed", uploads: attachments })]));
      expect(messages).toHaveLength(1);
    } else {
      await screen.findByRole("button", { name: "移除 second.wav" });
      if (cancelled) expect(screen.queryByRole("button", { name: "移除 first.wav" })).toBeNull();
      else expect(screen.getByText(/合并后的文件摘要与声明不符/)).toBeVisible();
      expect(screen.queryByText("已预约：素材上传完成后自动发送本条消息。")).toBeNull();
      expect(messages).toHaveLength(0);
      expect(runtime.service.snapshot(owner, conversation.id).messages.items.filter(item => item.role === "user")).toEqual([]);
    }
    expect(uploads.at(-1)).toMatchObject({
      conversation: { revision: secondExpectedRevision + 1, title: finalTitle },
      attachment: { facts: { fileName: "second.wav" } },
    });
    expect(await screen.findByRole("heading", { name: finalTitle })).toBeVisible();
    expect(runtime.service.readConversation(owner, conversation.id)).toMatchObject({ revision: secondExpectedRevision + 1, title: finalTitle });
    const storedUploads = firstCommitted ? 2 : 1;
    const db = runtime.database;
    expect(db.prepare("SELECT COUNT(*) FROM command_receipts WHERE operation='uploadConversationMedia'").pluck().get()).toBe(storedUploads);
    expect(db.prepare("SELECT COUNT(*) FROM artifact_revisions WHERE origin_kind='user_upload'").pluck().get()).toBe(storedUploads);
    expect(await readdir(runtime.production!.blobs.stagingRoot)).toEqual([]);
    expect(deleteStatuses).toEqual(cancelled ? [204] : []);
  } finally {
    drop();
    cleanup();
    resetUploadNetworkProfile();
    vi.unstubAllGlobals();
    await app.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

it("U1.1 端到端: 真实路由丢 200 回执 0 重复完成，且流式取消后立即重选不丢草稿和已绑定附件", async () => {
  resetUploadNetworkProfile();
  const dir = await mkdtemp(path.join(tmpdir(), "frame-upload-u1-e2e-"));
  const runtime = await buildLocalRuntime(dir);
  const origin = "http://batch.test", owner = "batch-owner";
  const app = buildFrameApp({ agent: { service: runtime.service, uiOrigin: origin, resolveOwner: () => owner } });
  const putHistory: Array<{ url: string; size: number }> = [];
  const initUrls: string[] = [];
  const deleteStatuses: number[] = [];
  let droppedChunk0Once = false;
  let holdSecondFileChunk0 = true;
  let releaseHold!: () => void;
  const heldChunk = new Promise<void>(resolve => { releaseHold = resolve; });
  let markChunk0Held!: () => void;
  const chunk0Held = new Promise<void>(resolve => { markChunk0Held = resolve; });
  const realSetTimeout = window.setTimeout.bind(window);
  const timeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
    const compressed = typeof ms === "number" && ms >= 10_000 ? 450 : ms;
    return realSetTimeout(fn, compressed, ...rest);
  }) as typeof window.setTimeout);

  try {
    const conversation = runtime.service.createConversation(owner, { commandId: "create", title: "U1 端到端验证" }).conversation;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET") as "GET" | "POST" | "DELETE";
      const payload = typeof init?.body === "string" ? init.body : undefined;
      if (url.endsWith("/upload-sessions") && method === "POST") initUrls.push(url);
      const res = await app.inject({
        method,
        url,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), origin },
        ...(payload === undefined ? {} : { payload }),
      });
      if (method === "DELETE") deleteStatuses.push(res.statusCode);
      return new Response(res.statusCode === 204 ? null : res.body, {
        status: res.statusCode,
        headers: { "content-type": "application/json" },
      });
    });

    let completedFirstFile = false;
    vi.stubGlobal("XMLHttpRequest", class {
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      status = 0;
      response: unknown;
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      onloadend?: () => void;
      url = "";
      aborted = false;
      headers: Record<string, string> = { origin };
      open(_method: string, url: string) { this.url = url; }
      setRequestHeader(key: string, value: string) { this.headers[key] = value; }
      abort() {
        this.aborted = true;
        this.onabort?.();
        this.onloadend?.();
      }
      async send(blob: Blob) {
        putHistory.push({ url: this.url, size: blob.size });
        const bytes = Buffer.from(await blob.arrayBuffer());
        // 第二份文件首片卡在上传中，验证主动取消时不丢已绑定首件与草稿，且无残留目录。
        if (completedFirstFile && holdSecondFileChunk0 && this.url.endsWith("/chunks/0")) {
          holdSecondFileChunk0 = false;
          this.upload.onprogress?.({ lengthComputable: true, loaded: Math.min(8192, blob.size), total: blob.size });
          markChunk0Held();
          await heldChunk;
          if (this.aborted) return;
        }
        const res = await app.inject({ method: "PUT", url: this.url, headers: this.headers, payload: bytes });
        if (this.aborted) return;
        this.upload.onprogress?.({ lengthComputable: true, loaded: blob.size, total: blob.size });
        this.upload.onload?.();
        // 第一份文件第 0 片已在真实服务端落盘，但模拟 200 回执丢失。
        if (!completedFirstFile && !droppedChunk0Once && this.url.endsWith("/chunks/0")) {
          droppedChunk0Once = true;
          return;
        }
        this.status = res.statusCode;
        this.response = res.json();
        this.onload?.();
        this.onloadend?.();
      }
    });
    vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });

    const wavPath = path.join(dir, "sample.wav");
    await promisify(execFile)("ffmpeg", ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:duration=24", "-ar", "48000", "-ac", "2", "-bitexact", wavPath]);
    const bytes1 = new Uint8Array(await readFile(wavPath));
    const bytes2 = bytes1.slice();
    bytes2[1024] = bytes2[1024]! ^ 1;
    const file1 = new File([bytes1], "first-lost-200.wav", { type: "audio/wav" });
    const file2 = new File([bytes2], "second-cancel-reselect.wav", { type: "audio/wav" });

    render(<MemoryRouter initialEntries={[`/agent/${conversation.id}`]}><Routes>
      <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
    </Routes></MemoryRouter>);
    await screen.findByRole("heading", { name: conversation.title });
    const composer = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(composer, "保留草稿并完成两份音频");

    // 1. 第一份文件：第 0 片真实落盘后丢 200 回执 -> 核对后 0 重复完成并已入库绑定。
    fireEvent.drop(composer, { dataTransfer: { files: [file1] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await screen.findByRole("button", { name: "移除 first-lost-200.wav" }, { timeout: 6000 });
    completedFirstFile = true;
    expect(putHistory).toHaveLength(5); // 未知网络保守 1 MiB 起步（5 片），丢 200 回执核对后 0 重复 PUT！
    expect(new Set(putHistory.map(p => p.url)).size).toBe(5);
    expect(putHistory.reduce((sum, p) => sum + p.size, 0)).toBe(bytes1.length);
    expect(initUrls.length).toBe(2); // 1 次 init + 1 次核对

    // 2. 第二份文件：分片在途时主动取消 -> 首件附件与草稿完整保留，服务端无残留目录。
    fireEvent.drop(composer, { dataTransfer: { files: [file2] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await chunk0Held;
    await userEvent.click(screen.getByRole("button", { name: "取消上传 second-cancel-reselect.wav" }));
    releaseHold();
    await waitFor(() => expect(deleteStatuses).toEqual([204]), { timeout: 4000 });
    expect(screen.getByRole("button", { name: "移除 first-lost-200.wav" })).toBeVisible();
    expect(composer).toHaveValue("保留草稿并完成两份音频");
    expect(await readdir(runtime.production!.blobs.stagingRoot)).toEqual([]);

    // 3. 取消后立即重选同一文件 -> 以新命令与当前会话版本顺利完成。
    fireEvent.drop(composer, { dataTransfer: { files: [file2] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await screen.findByRole("button", { name: "移除 second-cancel-reselect.wav" }, { timeout: 6000 });
    expect(screen.getByRole("button", { name: "移除 first-lost-200.wav" })).toBeVisible();
    expect(composer).toHaveValue("保留草稿并完成两份音频");
    expect(runtime.service.readConversation(owner, conversation.id).revision).toBe(conversation.revision + 2);
    expect(await readdir(runtime.production!.blobs.stagingRoot)).toEqual([]);
  } finally {
    releaseHold();
    timeoutSpy.mockRestore();
    cleanup();
    resetUploadNetworkProfile();
    vi.unstubAllGlobals();
    await app.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 25000);
