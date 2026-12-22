import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { LibraryPickerDialog, WorkLibrary } from "../src/client/agent/WorkLibrary.js";
import type { LibraryAsset, LibraryAssetPage } from "../src/shared/agent/generated/contracts.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const AT = "2026-12-23T08:00:00.000Z";

function makeFixtureAssets(): {
  multiCandidate: LibraryAsset;
  codeAnim: LibraryAsset;
  dubAudio: LibraryAsset;
  localDraft: LibraryAsset;
} {
  const multiCandidate: LibraryAsset = {
    id: "art:tea-flow",
    title: "茶室特写",
    mediaKind: "video",
    sourceCategory: "flow",
    sourceLabel: "Google Flow",
    sourceDetail: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
    conversationId: "conv-a",
    conversationTitle: "茶室试拍",
    createdAt: "2026-12-23T08:03:00.000Z",
    isLocalTransitionDraft: false,
    latestVersion: {
      ref: { kind: "artifact_revision", artifactId: "tea-flow", revisionId: "rev-tea-1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-tea-c1",
      mimeType: "video/mp4",
      sizeBytes: 3_000_000,
      durationMs: 15000,
      createdAt: "2026-12-23T08:03:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
      isLocalTransitionDraft: false,
      downloadFileName: "茶室特写-候选1.mp4",
    },
    versions: [
      {
        ref: { kind: "artifact_revision", artifactId: "tea-flow", revisionId: "rev-tea-1" },
        versionLabel: "v1",
        revisionNumber: 1,
        blobId: "blob-tea-c1",
        mimeType: "video/mp4",
        sizeBytes: 3_000_000,
        durationMs: 15000,
        createdAt: "2026-12-23T08:03:00.000Z",
        previewBlobId: null,
        firstFrameBlobId: null,
        sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 未定稿原片",
        providerId: "flow-browser",
        modelId: "omni-flash-1.2",
        finalized: false,
        adopted: false,
        unreferencedAttempt: false,
        isLocalTransitionDraft: false,
        downloadFileName: "茶室特写-候选1.mp4",
      },
      {
        ref: { kind: "attempt_output", runId: "run-tea", operationId: "shot-tea", attemptId: "att-tea", blobId: "blob-tea-c2" },
        versionLabel: "候选 #2 · 备选未采用",
        revisionNumber: null,
        blobId: "blob-tea-c2",
        mimeType: "video/mp4",
        sizeBytes: 2_900_000,
        durationMs: 15000,
        createdAt: "2026-12-23T08:03:00.000Z",
        previewBlobId: null,
        firstFrameBlobId: null,
        sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 同批候选 #2（备选未采用）",
        providerId: "flow-browser",
        modelId: "omni-flash-1.2",
        finalized: false,
        adopted: false,
        unreferencedAttempt: true,
        isLocalTransitionDraft: false,
        downloadFileName: "茶室特写-候选2.mp4",
      },
      {
        ref: { kind: "attempt_output", runId: "run-tea", operationId: "shot-tea", attemptId: "att-tea", blobId: "blob-tea-c3" },
        versionLabel: "候选 #3 · 备选未采用",
        revisionNumber: null,
        blobId: "blob-tea-c3",
        mimeType: "video/mp4",
        sizeBytes: 2_800_000,
        durationMs: 15000,
        createdAt: "2026-12-23T08:03:00.000Z",
        previewBlobId: null,
        firstFrameBlobId: null,
        sourceNote: "Google Flow · omni-flash-1.2 · 15秒 · 同批候选 #3（备选未采用）",
        providerId: "flow-browser",
        modelId: "omni-flash-1.2",
        finalized: false,
        adopted: false,
        unreferencedAttempt: true,
        isLocalTransitionDraft: false,
        downloadFileName: "茶室特写-候选3.mp4",
      },
    ],
    provenance: [],
  };

  const codeAnim: LibraryAsset = {
    id: "art:code-anim",
    title: "片头代码动画",
    mediaKind: "video",
    sourceCategory: "generated",
    sourceLabel: "代码动画",
    sourceDetail: "代码动画 · 3秒 · 未定稿产物",
    conversationId: "conv-a",
    conversationTitle: "茶室试拍",
    createdAt: "2026-12-23T08:02:00.000Z",
    isLocalTransitionDraft: false,
    latestVersion: {
      ref: { kind: "artifact_revision", artifactId: "code-anim", revisionId: "rev-code-1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-code-1",
      mimeType: "video/mp4",
      sizeBytes: 1_200_000,
      durationMs: 3000,
      createdAt: "2026-12-23T08:02:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "代码动画 · 3秒 · 未定稿产物",
      providerId: null,
      modelId: null,
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
      isLocalTransitionDraft: false,
      downloadFileName: "片头代码动画-v1.mp4",
      projectRevision: { artifactId: "art-proj-1", revisionId: "rev-proj-1" },
    },
    versions: [{
      ref: { kind: "artifact_revision", artifactId: "code-anim", revisionId: "rev-code-1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-code-1",
      mimeType: "video/mp4",
      sizeBytes: 1_200_000,
      durationMs: 3000,
      createdAt: "2026-12-23T08:02:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "代码动画 · 3秒 · 未定稿产物",
      providerId: null,
      modelId: null,
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
      isLocalTransitionDraft: false,
      downloadFileName: "片头代码动画-v1.mp4",
      projectRevision: { artifactId: "art-proj-1", revisionId: "rev-proj-1" },
    }],
    provenance: [],
  };

  const dubAudio: LibraryAsset = {
    id: "art:dub-1",
    title: "片头口播",
    mediaKind: "audio",
    sourceCategory: "generated",
    sourceLabel: "AI 配音",
    sourceDetail: "配音 · zh-CN-XiaoxiaoNeural · 4秒",
    conversationId: "conv-a",
    conversationTitle: "茶室试拍",
    createdAt: "2026-12-23T08:01:00.000Z",
    isLocalTransitionDraft: false,
    latestVersion: {
      ref: { kind: "artifact_revision", artifactId: "dub-1", revisionId: "rev-dub-1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-dub-1",
      mimeType: "audio/mpeg",
      sizeBytes: 64_000,
      durationMs: 4000,
      createdAt: "2026-12-23T08:01:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "配音 · zh-CN-XiaoxiaoNeural · 4秒",
      providerId: null,
      modelId: null,
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
      isLocalTransitionDraft: false,
      downloadFileName: "片头口播-v1.mp3",
      subtitleRevision: { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
    },
    versions: [{
      ref: { kind: "artifact_revision", artifactId: "dub-1", revisionId: "rev-dub-1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-dub-1",
      mimeType: "audio/mpeg",
      sizeBytes: 64_000,
      durationMs: 4000,
      createdAt: "2026-12-23T08:01:00.000Z",
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "配音 · zh-CN-XiaoxiaoNeural · 4秒",
      providerId: null,
      modelId: null,
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
      isLocalTransitionDraft: false,
      downloadFileName: "片头口播-v1.mp3",
      subtitleRevision: { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
    }],
    provenance: [],
  };

  const localDraft: LibraryAsset = {
    id: "art:l2-draft",
    title: "茶室本地初剪草稿",
    mediaKind: "video",
    sourceCategory: "generated",
    sourceLabel: "本地剪辑草稿",
    sourceDetail: "本地剪辑草稿 · 4秒",
    conversationId: "conv-a",
    conversationTitle: "茶室试拍",
    createdAt: AT,
    isLocalTransitionDraft: true,
    latestVersion: {
      ref: { kind: "artifact_revision", artifactId: "l2-draft", revisionId: "rev-l2-1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-l2-1",
      mimeType: "video/mp4",
      sizeBytes: 1_500_000,
      durationMs: 4000,
      createdAt: AT,
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "本地剪辑草稿 · 4秒",
      providerId: null,
      modelId: null,
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
      isLocalTransitionDraft: true,
      downloadFileName: "茶室本地初剪草稿-v1.mp4",
    },
    versions: [{
      ref: { kind: "artifact_revision", artifactId: "l2-draft", revisionId: "rev-l2-1" },
      versionLabel: "v1",
      revisionNumber: 1,
      blobId: "blob-l2-1",
      mimeType: "video/mp4",
      sizeBytes: 1_500_000,
      durationMs: 4000,
      createdAt: AT,
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: "本地剪辑草稿 · 4秒",
      providerId: null,
      modelId: null,
      finalized: false,
      adopted: false,
      unreferencedAttempt: false,
      isLocalTransitionDraft: true,
      downloadFileName: "茶室本地初剪草稿-v1.mp4",
    }],
    provenance: [],
  };

  return { multiCandidate, codeAnim, dubAudio, localDraft };
}

function stubAssetApi(allAssets: LibraryAsset[], finalizedCount = 0) {
  const requestedUrls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes("/library/videos")) {
      const items = finalizedCount > 0
        ? [{
            title: "已定稿作品",
            finalizedAt: AT,
            conversationId: "conv-final",
            workId: "w-final",
            originMessageId: null,
            video: { artifactId: "art-final", revisionId: "rev-final" },
            materials: [],
            projectFiles: [],
            project: null,
            narrationText: null,
            content: null,
            plan: null,
            provenanceStatus: "recorded",
            reviewSources: [],
          }]
        : [];
      return Response.json({ items, nextCursor: null });
    }
    if (url.includes("/library/assets")) {
      const parsed = new URL(url, "http://localhost");
      const q = (parsed.searchParams.get("q") ?? "").trim().toLowerCase();
      const kind = parsed.searchParams.get("kind") ?? "";
      const source = parsed.searchParams.get("source") ?? "";
      const includeDrafts = parsed.searchParams.get("includeLocalDrafts") === "true";
      const matched = allAssets.filter(asset => {
        if (kind && asset.mediaKind !== kind) return false;
        if (source && asset.sourceCategory !== source) return false;
        if (q && !`${asset.title} ${asset.sourceLabel}`.toLowerCase().includes(q)) return false;
        return true;
      });
      const localDraftCount = matched.filter(a => a.isLocalTransitionDraft).length;
      const visible = includeDrafts ? matched : matched.filter(a => !a.isLocalTransitionDraft);
      const page: LibraryAssetPage = { items: visible, localDraftCount, nextCursor: null };
      return Response.json(page);
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
  return requestedUrls;
}

it("S25-P3A WorkLibrary：无定稿自动显素材、L2 默认折叠与一键展开、多候选切换更新可读下载名、未定稿工程包与字幕直出", async () => {
  const { multiCandidate, codeAnim, dubAudio, localDraft } = makeFixtureAssets();
  const urls = stubAssetApi([multiCandidate, codeAnim, dubAudio, localDraft], 0);
  const onBringIn = vi.fn();

  render(<MemoryRouter><WorkLibrary bringTarget="current" onBringIn={onBringIn} /></MemoryRouter>);

  // 1) 无定稿成片自动切到「素材」，显示全部 3 条 L1 源素材，默认折叠 L2 本地剪辑草稿并在开关标出折叠数
  await waitFor(() => expect(screen.getByRole("tab", { name: /^素材/ })).toHaveAttribute("aria-selected", "true"));
  expect(await screen.findByText("茶室特写")).toBeVisible();
  expect(screen.getByText("片头代码动画")).toBeVisible();
  expect(screen.getByText("片头口播")).toBeVisible();
  expect(screen.queryByText("茶室本地初剪草稿")).toBeNull();

  const draftToggle = screen.getByRole("checkbox", { name: /含本地剪辑草稿（1）/ });
  expect(draftToggle).not.toBeChecked();

  // 2) 一键勾选「含本地剪辑草稿」-> 带 includeLocalDrafts=true 请求并展开 L2 本地剪辑草稿
  await userEvent.click(draftToggle);
  expect(await screen.findByText("茶室本地初剪草稿")).toBeVisible();
  expect(urls.some(u => u.includes("includeLocalDrafts=true"))).toBe(true);
  expect(screen.getByText("茶室本地初剪草稿").closest("li")).toHaveAttribute("data-draft", "true");

  // 取消勾选 -> 重新折叠 L2 本地剪辑草稿
  await userEvent.click(draftToggle);
  await waitFor(() => expect(screen.queryByText("茶室本地初剪草稿")).toBeNull());

  // 3) 多候选版本下拉切换到 候选 #2 -> 预览视频 src 与下载原文件链接的 download 可读文件名同步切换
  const versionSelect = screen.getByLabelText("选择 茶室特写 的版本");
  await userEvent.selectOptions(versionSelect, "att:run-tea:shot-tea:att-tea:blob-tea-c2");
  const teaCard = versionSelect.closest("li")!;
  await userEvent.click(within(teaCard).getByText("预览与下载"));
  expect(await within(teaCard).findByLabelText("茶室特写 视频预览"))
    .toHaveAttribute("src", "/api/agent/v1/blobs/blob-tea-c2/content");
  const dlLink = within(teaCard).getByRole("link", { name: "下载原文件" });
  expect(dlLink).toHaveAttribute("href", "/api/agent/v1/blobs/blob-tea-c2/content?download=1");
  expect(dlLink).toHaveAttribute("download", "茶室特写-候选2.mp4");

  // 4) 未定稿代码动画卡直出 archive.zip 工程包下载；未定稿配音卡直出 SRT/VTT 字幕下载
  const codeCard = screen.getByText("片头代码动画").closest("li")!;
  await userEvent.click(within(codeCard).getByText("预览与下载"));
  expect(within(codeCard).getByRole("link", { name: "下载工程包（archive.zip）" }))
    .toHaveAttribute("href", "/api/agent/v1/artifacts/art-proj-1/revisions/rev-proj-1/archive.zip");

  const dubCard = screen.getByText("片头口播").closest("li")!;
  await userEvent.click(within(dubCard).getByText("预览与下载"));
  expect(within(dubCard).getByRole("link", { name: "下载字幕（SRT）" }))
    .toHaveAttribute("href", "/api/agent/v1/artifacts/art-sub-1/revisions/rev-sub-1/subtitles?format=srt");
  expect(within(dubCard).getByRole("link", { name: "下载字幕（VTT）" }))
    .toHaveAttribute("href", "/api/agent/v1/artifacts/art-sub-1/revisions/rev-sub-1/subtitles?format=vtt");

  // 5) 名称 / 类型 / 来源组合筛选 + 跨筛选按点击顺序勾选：先按类型+名称筛到「片头口播」勾选，再清空并按来源筛 Flow 勾选「茶室特写（候选 #2）」-> 带入对话保持精确顺序
  await userEvent.selectOptions(screen.getByLabelText("按类型筛选"), "audio");
  await waitFor(() => expect(screen.queryByText("茶室特写")).toBeNull());
  expect(screen.getByText("片头口播")).toBeVisible();
  const searchBox = screen.getByRole("searchbox", { name: "搜索素材" });
  await userEvent.type(searchBox, "口播");
  await waitFor(() => expect(urls.some(u => u.includes("kind=audio") && u.includes("q="))).toBe(true));
  await userEvent.click(screen.getByLabelText("选择素材 片头口播"));

  await userEvent.clear(searchBox);
  await userEvent.selectOptions(screen.getByLabelText("按类型筛选"), "");
  await userEvent.selectOptions(screen.getByLabelText("按来源筛选"), "flow");
  await waitFor(() => expect(screen.queryByText("片头口播")).toBeNull());
  expect(await screen.findByText("茶室特写")).toBeVisible();
  await userEvent.click(screen.getByLabelText("选择素材 茶室特写"));
  await userEvent.click(screen.getByRole("button", { name: "带入当前对话（2）" }));

  // 同时核实「成片 / 素材」双页签可自由切换不丢失交互能力
  await userEvent.click(screen.getByRole("tab", { name: /^成片/ }));
  expect(screen.getByRole("tab", { name: /^成片/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.click(screen.getByRole("tab", { name: /^素材/ }));
  expect(screen.getByRole("tab", { name: /^素材/ })).toHaveAttribute("aria-selected", "true");

  expect(onBringIn).toHaveBeenCalledExactlyOnceWith([
    {
      label: "片头口播（音频 · v1） · 4 秒",
      selection: { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "dub-1", revisionId: "rev-dub-1" } },
    },
    {
      label: "茶室特写（视频 · 候选 #2 · 备选未采用） · 15 秒",
      selection: { kind: "library_asset", ref: { kind: "attempt_output", runId: "run-tea", operationId: "shot-tea", attemptId: "att-tea", blobId: "blob-tea-c2" } },
    },
  ]);
});

it("S25-P3A LibraryPickerDialog：仅有折叠 L2 本地草稿时仍自动切到素材页并支持一键展开选入，同时保留成片/素材页签切换", async () => {
  const { localDraft } = makeFixtureAssets();
  stubAssetApi([localDraft], 0);
  const onConfirm = vi.fn();
  const onClose = vi.fn();

  render(<MemoryRouter><LibraryPickerDialog onClose={onClose} onConfirm={onConfirm} /></MemoryRouter>);

  const dialog = await screen.findByRole("dialog", { name: "从作品库选择" });
  await waitFor(() => expect(within(dialog).getByRole("tab", { name: /^素材/ })).toHaveAttribute("aria-selected", "true"));
  expect(await within(dialog).findByText(/已保留 1 条本地剪辑草稿/)).toBeVisible();

  await userEvent.click(within(dialog).getByRole("button", { name: "展开本地剪辑草稿（1）" }));
  expect(await within(dialog).findByText("茶室本地初剪草稿")).toBeVisible();

  await userEvent.click(within(dialog).getByLabelText("选择素材 茶室本地初剪草稿"));
  await userEvent.click(within(dialog).getByRole("button", { name: "加入输入框（1）" }));
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith([{
    label: "茶室本地初剪草稿（视频 · v1） · 4 秒",
    selection: { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "l2-draft", revisionId: "rev-l2-1" } },
  }]);
  expect(onClose).toHaveBeenCalledTimes(1);
});
