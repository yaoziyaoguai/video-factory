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
import { buildFrameApp } from "../src/server/agent/app.js";
import type { MessageInput, UploadReceipt } from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

it.each(["成功后丢回执", "丢回执期间另一标签改名", "合并摘要错误", "取消上传", "提交后取消上传"] as const)("双文件预约按首件的实际结果处理：%s", async scenario => {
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
    expect(chunks).toHaveLength(4);
    for (const url of sessions) {
      expect(chunks.filter(chunk => chunk.url.startsWith(`${url}/chunks/`))).toEqual(expect.arrayContaining([
        { url: `${url}/chunks/0`, size: 4_194_304 }, { url: `${url}/chunks/1`, size: 413_740 },
      ]));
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
    vi.unstubAllGlobals();
    await app.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
