import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { LibraryPickerDialog, WorkLibrary } from "../src/client/agent/WorkLibrary.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import type { LibraryAsset, LibrarySelection, MessageInput } from "../src/shared/agent/generated/contracts.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("无定稿成片时自动呈现「素材」，支持检索/筛选/版本切换/预览，并走真实 UI→新消息闭环引用到新对话", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-ui-e2e-"));
  const origin = "http://library-ui.test";
  const owner = "lib-owner";
  const nowIso = "2026-12-16T08:00:00.000Z";
  const runtime = await assembleOfflineAgent({ dataDir: dir, uiOrigin: origin, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
  const app = buildFrameApp({ agent: { service: runtime.service, uiOrigin: origin, resolveOwner: () => owner } });
  const postedMessages: MessageInput[] = [];

  try {
    const convA = runtime.service.createConversation(owner, { commandId: "seed-a", title: "昨天生成的原片" }).conversation;
    const convB = runtime.service.createConversation(owner, { commandId: "seed-b", title: "新剪辑会话" }).conversation;
    runtime.faux!.setResponses([fauxAssistantMessage("已收到选中的素材，准备按要求处理。")]);

    // 1. 写入 0 条定稿成片，但写入 1 条双版本 Flow 视频 + 1 条无独立 artifact 的 attempt_output Flow 音乐 + 1 条本地上传图片。
    const db = runtime.database;
    const blobs = runtime.production!.blobs;
    const blobV1 = blobs.persist(owner, convA.id, Buffer.from("flow-v1-mp4"), "video/mp4", 8000);
    const blobV2 = blobs.persist(owner, convA.id, Buffer.from("flow-v2-mp4"), "video/mp4", 15000);
    const blobAtt = blobs.persist(owner, convA.id, Buffer.from("flow-att-mp3"), "audio/mpeg", 24000);
    const blobImg = blobs.persist(owner, convA.id, Buffer.from("upload-img-png"), "image/png", null);

    db.prepare("INSERT INTO works(id,owner_id,conversation_id,title,revision,created_at,updated_at) VALUES('w-1',?,?,'海边试片',1,?,?)")
      .run(owner, convA.id, "2026-12-15T10:00:00.000Z", "2026-12-15T10:00:00.000Z");
    const vidOp = {
      operationId: "shot-1", outputSlot: "out-1", kind: "video",
      model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "c1", configurationRevisionId: "cfg1" },
      inputs: [], maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
      parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
    };
    const musOp = {
      operationId: "bgm-1", outputSlot: "out-bgm", kind: "music",
      model: { providerId: "flow-browser", modelId: "lyria-2", connectionId: "c2", configurationRevisionId: "cfg2" },
      inputs: [], maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
      parameters: { prompt: "sunset" },
    };
    const snapJson = JSON.stringify({
      type: "paid_production", workId: "w-1", title: "海边日落原片",
      requestSource: { requestId: "req-1", messageId: "msg-1" }, scope: "原片", purpose: "draft",
      inputSources: [], reviewInputs: [], operations: [vidOp, musOp], finalOutput: { operationId: "shot-1", outputSlot: "out-1" },
      maxSpend: { currency: "CNY", amountMinor: 0 },
    });
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('snap-1',?,?,?)")
      .run(snapJson, "a".repeat(64), "2026-12-15T10:00:00.000Z");
    db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES('prop-1',?,?,?,?,'accepted','测试报价','2099-01-01T00:00:00.000Z',1,1,?,?)")
      .run(convA.id, owner, "b".repeat(64), snapJson, "2026-12-15T10:00:00.000Z", "2026-12-15T10:00:00.000Z");
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES('run-1',?,?,'w-1','snap-1','prop-1','海边日落原片','succeeded',1,1,?,?)")
      .run(owner, convA.id, "2026-12-15T10:00:00.000Z", "2026-12-15T10:00:00.000Z");

    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-flow',?,?,'海边日落原片','video','w-1','rev-flow-2',2,1,?,?)")
      .run(convA.id, owner, "2026-12-15T09:50:00.000Z", "2026-12-15T10:00:00.000Z");
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-flow-1','art-flow',1,?,?,NULL,NULL,'run-1','production_output',?)")
      .run(JSON.stringify({ format: "media", blobId: blobV1.id, mimeType: "video/mp4", durationMs: 8000 }), blobV1.digest, "2026-12-15T09:50:00.000Z");
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-flow-2','art-flow',2,?,?,NULL,NULL,'run-1','production_output',?)")
      .run(JSON.stringify({ format: "media", blobId: blobV2.id, mimeType: "video/mp4", durationMs: 15000 }), blobV2.digest, "2026-12-15T10:00:00.000Z");
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-flow-1',?),('rev-flow-2',?)").run(blobV1.id, blobV2.id);

    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES('run-1','shot-1',?,'succeeded',?,'rev-flow-2')")
      .run(JSON.stringify(vidOp), blobV2.id);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES('run-1','bgm-1',?,'succeeded',NULL,NULL)")
      .run(JSON.stringify(musOp));
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES('att-bgm-1','run-1','bgm-1',1,'req-bgm-1','observed','succeeded',0)")
      .run();
    db.prepare("INSERT INTO production_attempt_outputs(attempt_id,provider_task_id,blob_id,digest,exit_code,exit_kind,detail,created_at,updated_at) VALUES('att-bgm-1',NULL,?,?,0,'completed',NULL,?,?)")
      .run(blobAtt.id, blobAtt.digest, "2026-12-15T10:05:00.000Z", "2026-12-15T10:05:00.000Z");

    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art-img',?,?,'咖啡海报.png','image',NULL,'rev-img-1',1,2,?,?)")
      .run(convA.id, owner, "2026-12-15T10:10:00.000Z", "2026-12-15T10:10:00.000Z");
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at) VALUES('rev-img-1','art-img',1,?,?,NULL,NULL,NULL,'user_upload',?)")
      .run(JSON.stringify({ format: "media", blobId: blobImg.id, mimeType: "image/png", durationMs: null, upload: { fileName: "咖啡海报.png", sizeBytes: blobImg.size_bytes, rights: "owned_or_licensed" } }), blobImg.digest, "2026-12-15T10:10:00.000Z");
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES('rev-img-1',?)").run(blobImg.id);

    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET") as "GET" | "POST" | "PATCH" | "DELETE";
      const payload = typeof init?.body === "string" ? init.body : undefined;
      if (method === "POST" && url.endsWith("/messages")) postedMessages.push(JSON.parse(payload!));
      const res = await app.inject({
        method,
        url,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), origin },
        ...(payload === undefined ? {} : { payload }),
      });
      return new Response(res.statusCode === 204 ? null : res.body, {
        status: res.statusCode,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });

    render(<MemoryRouter initialEntries={[`/agent/${convB.id}`]}><Routes>
      <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
    </Routes></MemoryRouter>);

    await screen.findByRole("heading", { name: convB.title });

    // 2. 点击输入框旁的「从作品库选择」：0 成片时自动切到「素材」tab 并看到全部未定稿 Flow 与上传素材！
    await userEvent.click(screen.getByRole("button", { name: "从作品库选择" }));
    const dialog = await screen.findByRole("dialog", { name: "从作品库选择" });
    await waitFor(() => expect(within(dialog).getByRole("tab", { name: /^素材/ })).toHaveAttribute("aria-selected", "true"));
    expect(await within(dialog).findByText("海边日落原片")).toBeVisible();
    expect(within(dialog).getByText("海边日落原片 · bgm-1")).toBeVisible();
    expect(within(dialog).getByText("咖啡海报.png")).toBeVisible();

    // 按来源筛选为 Google Flow：隐藏本地上传图片，仅保留两项 Flow 资产。
    await userEvent.selectOptions(within(dialog).getByLabelText("按来源筛选"), "flow");
    await waitFor(() => expect(within(dialog).queryByText("咖啡海报.png")).toBeNull());
    expect(within(dialog).getByText("海边日落原片")).toBeVisible();

    // 在双版本 Flow 视频上从 v2 切换到 v1，展开预览核对实际播放源切换到 v1 blobId。
    const versionSelect = within(dialog).getByLabelText("选择 海边日落原片 的版本");
    await userEvent.selectOptions(versionSelect, "rev:art-flow:rev-flow-1");
    const flowCard = versionSelect.closest("li")!;
    await userEvent.click(within(flowCard).getByText("预览与下载"));
    expect(await within(flowCard).findByLabelText("海边日落原片 视频预览"))
      .toHaveAttribute("src", `/api/agent/v1/blobs/${blobV1.id}/content`);

    // 勾选 v1 视频 + 无独立 artifact 的 attempt_output 音乐，加入输入框。
    await userEvent.click(within(dialog).getByLabelText("选择素材 海边日落原片"));
    await userEvent.click(within(dialog).getByLabelText("选择素材 海边日落原片 · bgm-1"));
    await userEvent.click(within(dialog).getByRole("button", { name: "加入输入框（2）" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "从作品库选择" })).toBeNull());

    // 3. 输入框展示芯片，填写要求并发送 -> 真实后端 202 物化两条跨会话素材（含 v1 与 attempt_output）。
    expect(await screen.findByText(/作品库 · 海边日落原片（视频 · v1）/)).toBeVisible();
    expect(screen.getByText(/作品库 · 海边日落原片 · bgm-1（音频 · 尝试 #1）/)).toBeVisible();

    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "用这两份昨天原片重剪");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(postedMessages).toHaveLength(1), { timeout: 6000 });
    // 严格保留用户勾选顺序：先勾「海边日落原片 v1」，后勾「bgm-1 尝试 #1」。
    const expectedSelections: LibrarySelection[] = [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "art-flow", revisionId: "rev-flow-1" } },
      { kind: "library_asset", ref: { kind: "attempt_output", runId: "run-1", operationId: "bgm-1", attemptId: "att-bgm-1", blobId: blobAtt.id } },
    ];
    expect(postedMessages[0]!.librarySelections).toEqual(expectedSelections);

    await waitFor(() => expect(runtime.service.snapshot(owner, convB.id).artifacts.items).toHaveLength(2), { timeout: 6000 });
    const materialized = runtime.service.snapshot(owner, convB.id).artifacts.items
      .map(head => runtime.service.readRevision(owner, head.id, head.revisionId));
    expect(materialized.some(rev => rev.content.format === "media" && rev.content.blobId === blobV1.id)).toBe(true);
    expect(materialized.some(rev => rev.content.format === "media" && rev.content.blobId === blobAtt.id)).toBe(true);
  } finally {
    cleanup();
    await app.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

it("WorkLibrary 独立页在有成片与空成片下均可切到「素材」浏览、分页并一键带入", async () => {
  const assetPage1: LibraryAsset = {
    id: "art:a1",
    title: "第一页原片",
    mediaKind: "video",
    sourceCategory: "flow",
    sourceLabel: "Google Flow",
    sourceDetail: "Google Flow · omni-flash-1.2 · 未定稿原片",
    conversationId: "conv-1",
    conversationTitle: "会话一",
    createdAt: "2026-12-15T10:00:00.000Z",
    latestVersion: {
      ref: { kind: "artifact_revision", artifactId: "a1", revisionId: "r1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "b1",
      mimeType: "video/mp4",
      sizeBytes: 1024 * 1024,
      durationMs: 15000,
      createdAt: "2026-12-15T10:00:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
    },
    versions: [{
      ref: { kind: "artifact_revision", artifactId: "a1", revisionId: "r1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "b1",
      mimeType: "video/mp4",
      sizeBytes: 1024 * 1024,
      durationMs: 15000,
      createdAt: "2026-12-15T10:00:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
    }],
    provenance: [],
  };
  const assetPage2: LibraryAsset = {
    ...assetPage1,
    id: "art:a2",
    title: "第二页原片",
    latestVersion: { ...assetPage1.latestVersion, ref: { kind: "artifact_revision", artifactId: "a2", revisionId: "r2" }, blobId: "b2" },
    versions: [{ ...assetPage1.latestVersion, ref: { kind: "artifact_revision", artifactId: "a2", revisionId: "r2" }, blobId: "b2" }],
  };

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/library/videos")) return Response.json({ items: [], nextCursor: null });
    if (url.includes("/library/assets") && url.includes("cursor=page2")) return Response.json({ items: [assetPage2], nextCursor: null });
    if (url.includes("/library/assets")) return Response.json({ items: [assetPage1], nextCursor: "page2" });
    throw new Error(`unexpected fetch ${url}`);
  }));

  const onBringIn = vi.fn();
  render(<MemoryRouter><WorkLibrary bringTarget="current" onBringIn={onBringIn} /></MemoryRouter>);

  expect(await screen.findByText("第一页原片")).toBeVisible();
  expect(screen.getByRole("tab", { name: /^素材/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.click(screen.getByRole("button", { name: "加载更多素材" }));
  expect(await screen.findByText("第二页原片")).toBeVisible();

  const secondRow = screen.getByText("第二页原片").closest("li")!;
  await userEvent.click(within(secondRow).getByRole("button", { name: "带入当前对话" }));
  expect(onBringIn).toHaveBeenCalledWith([{
    label: "第二页原片（视频 · v1） · 15 秒",
    selection: { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "a2", revisionId: "r2" } },
  }]);
});

it("作品库页与输入框选择器跨检索/筛选保留准确版本与勾选顺序，多选隐藏卡内单带入，本地上传不重复来源文案", async () => {
  const test90: LibraryAsset = {
    id: "art:test90",
    title: "test90.mp4",
    mediaKind: "video",
    sourceCategory: "upload",
    sourceLabel: "本地上传",
    sourceDetail: "本地上传 · test90.mp4 · 90秒",
    conversationId: "conv-1",
    conversationTitle: "上传会话",
    createdAt: "2026-12-15T09:00:00.000Z",
    latestVersion: {
      ref: { kind: "artifact_revision", artifactId: "test90", revisionId: "rev-90-v2" },
      versionLabel: "v2",
      revisionNumber: 2,
      blobId: "blob-90-v2",
      mimeType: "video/mp4",
      sizeBytes: 6 * 1024 * 1024,
      durationMs: 90000,
      createdAt: "2026-12-15T09:00:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "本地上传 · test90.mp4",
      providerId: null,
      modelId: null,
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
    },
    versions: [
      {
        ref: { kind: "artifact_revision", artifactId: "test90", revisionId: "rev-90-v2" },
        versionLabel: "v2",
        revisionNumber: 2,
        blobId: "blob-90-v2",
        mimeType: "video/mp4",
        sizeBytes: 6 * 1024 * 1024,
        durationMs: 90000,
        createdAt: "2026-12-15T09:00:00.000Z",
        previewBlobId: null,
        firstFrameBlobId: null,
        sourceNote: "本地上传 · test90.mp4",
        providerId: null,
        modelId: null,
        finalized: false,
        adopted: false,
        unreferencedAttempt: false,
      },
      {
        ref: { kind: "artifact_revision", artifactId: "test90", revisionId: "rev-90-v1" },
        versionLabel: "v1",
        revisionNumber: 1,
        blobId: "blob-90-v1",
        mimeType: "video/mp4",
        sizeBytes: 5 * 1024 * 1024,
        durationMs: 90000,
        createdAt: "2026-12-15T08:00:00.000Z",
        previewBlobId: null,
        firstFrameBlobId: null,
        sourceNote: "本地上传 · test90.mp4",
        providerId: null,
        modelId: null,
        finalized: false,
        adopted: false,
        unreferencedAttempt: false,
      },
    ],
    provenance: [],
  };
  const single15: LibraryAsset = {
    id: "art:single15",
    title: "single15 原片",
    mediaKind: "video",
    sourceCategory: "flow",
    sourceLabel: "Google Flow",
    sourceDetail: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
    conversationId: "conv-2",
    conversationTitle: "Flow 试片",
    createdAt: "2026-12-15T11:00:00.000Z",
    latestVersion: {
      ref: { kind: "artifact_revision", artifactId: "single15", revisionId: "rev-15-v1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-15-v1",
      mimeType: "video/mp4",
      sizeBytes: 4 * 1024 * 1024,
      durationMs: 15000,
      createdAt: "2026-12-15T11:00:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
    },
    versions: [{
      ref: { kind: "artifact_revision", artifactId: "single15", revisionId: "rev-15-v1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-15-v1",
      mimeType: "video/mp4",
      sizeBytes: 4 * 1024 * 1024,
      durationMs: 15000,
      createdAt: "2026-12-15T11:00:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
    }],
    provenance: [],
  };
  const allAssets = [single15, test90];

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/library/videos")) return Response.json({ items: [], nextCursor: null });
    if (url.includes("/library/assets")) {
      const parsed = new URL(url, "http://test.local");
      const q = (parsed.searchParams.get("q") ?? "").toLocaleLowerCase();
      const filtered = q ? allAssets.filter(item => item.title.toLocaleLowerCase().includes(q)) : allAssets;
      return Response.json({ items: filtered, nextCursor: null });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));

  // 1. WorkLibrary 独立页：先搜 test90 选 v1 并勾选，再搜 single15 勾选 -> 底部保持已选 2 且按 [test90 v1, single15] 顺序！
  const onBringPage = vi.fn();
  const pageView = render(<MemoryRouter><WorkLibrary bringTarget="new" onBringIn={onBringPage} /></MemoryRouter>);
  expect(await screen.findByText("test90.mp4")).toBeVisible();

  // 本地上传卡去重：仅有来源徽章「本地上传」，不再重复渲染同名「本地上传 · test90.mp4」说明行。
  const uploadCard = screen.getByText("test90.mp4").closest("li")!;
  expect(within(uploadCard).getAllByText("本地上传")).toHaveLength(1);
  expect(within(uploadCard).queryByText(/本地上传 · test90\.mp4/)).toBeNull();

  const searchInput = screen.getByLabelText("搜索素材");
  await userEvent.type(searchInput, "test90");
  await waitFor(() => expect(screen.queryByText("single15 原片")).toBeNull());
  await userEvent.selectOptions(screen.getByLabelText("选择 test90.mp4 的版本"), "rev:test90:rev-90-v1");
  await userEvent.click(screen.getByLabelText("选择素材 test90.mp4"));

  // 进入多选后隐藏卡内单件「带入新对话」按钮，避免与底部批量误触。
  expect(within(screen.getByText("test90.mp4").closest("li")!).queryByRole("button", { name: "带入新对话" })).toBeNull();

  await userEvent.clear(searchInput);
  await userEvent.type(searchInput, "single15");
  expect(await screen.findByText("single15 原片")).toBeVisible();
  await waitFor(() => expect(screen.queryByText("test90.mp4")).toBeNull());
  await userEvent.click(screen.getByLabelText("选择素材 single15 原片"));

  // 未清空搜索即保持已选 2，且保留 [test90 v1, single15] 点击顺序！
  expect(screen.getByText("已选 2 项（按勾选顺序）")).toBeVisible();
  // 作品库选择区仅保留单个「清空已选」，避免与「清空选择」重复；且小屏样式收紧 flex 并限制 chips 滚动高度。
  expect(screen.getAllByRole("button", { name: /清空/ })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "清空已选" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "清空选择" })).toBeNull();
  const libraryCss = await readFile(path.resolve(process.cwd(), "src/client/agent/work-library.css"), "utf8");
  expect(libraryCss).not.toMatch(/\.agent-library-selected-strip\s*\{[^}]*flex:\s*1\s+1\s+260px/);
  expect(libraryCss).toMatch(/\.agent-library-selected-chips\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/s);
  expect(libraryCss).toMatch(/@media\s*\(max-width:\s*560px\)\s*\{[\s\S]*\.agent-library-asset-bar\s+\.agent-library-selected-strip\s*\{[^}]*flex:\s*0\s+1\s+auto/);

  await userEvent.click(screen.getByRole("button", { name: "带入新对话（2）" }));
  expect(onBringPage).toHaveBeenCalledWith([
    { label: "test90.mp4（视频 · v1） · 90 秒", selection: { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "test90", revisionId: "rev-90-v1" } } },
    { label: "single15 原片（视频 · v1） · 15 秒", selection: { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "single15", revisionId: "rev-15-v1" } } },
  ]);
  // 带入后清空选择；再次选中后点击唯一「清空已选」立即归零并恢复卡内单带入按钮。
  await userEvent.click(screen.getByLabelText("选择素材 single15 原片"));
  expect(screen.getByRole("button", { name: "清空已选" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "清空已选" }));
  expect(screen.queryByText(/已选 \d+ 项/)).toBeNull();
  expect(within(screen.getByText("single15 原片").closest("li")!).getByRole("button", { name: "带入新对话" })).toBeVisible();
  pageView.unmount();

  // 2. LibraryPickerDialog 输入框选择器：同样跨搜索保持顺序，且支持从已选条直接移除过滤掉的旧选项。
  const onConfirmPicker = vi.fn();
  render(<LibraryPickerDialog onClose={vi.fn()} onConfirm={onConfirmPicker} />);
  const dialog = await screen.findByRole("dialog", { name: "从作品库选择" });
  expect(await within(dialog).findByText("test90.mp4")).toBeVisible();

  const pickerSearch = within(dialog).getByLabelText("搜索素材");
  await userEvent.type(pickerSearch, "test90");
  await waitFor(() => expect(within(dialog).queryByText("single15 原片")).toBeNull());
  await userEvent.click(within(dialog).getByLabelText("选择素材 test90.mp4"));

  await userEvent.clear(pickerSearch);
  await userEvent.type(pickerSearch, "single15");
  expect(await within(dialog).findByText("single15 原片")).toBeVisible();
  await userEvent.click(within(dialog).getByLabelText("选择素材 single15 原片"));

  expect(within(dialog).getByRole("button", { name: "加入输入框（2）" })).toBeEnabled();
  // 在仍筛选 single15 的情况下，可直接从已选条移除 test90，只保留 single15！
  await userEvent.click(within(dialog).getByRole("button", { name: /移除已选 test90\.mp4/ }));
  expect(within(dialog).getByRole("button", { name: "加入输入框（1）" })).toBeEnabled();
  await userEvent.click(within(dialog).getByRole("button", { name: "加入输入框（1）" }));
  expect(onConfirmPicker).toHaveBeenCalledWith([
    { label: "single15 原片（视频 · v1） · 15 秒", selection: { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "single15", revisionId: "rev-15-v1" } } },
  ]);
});
