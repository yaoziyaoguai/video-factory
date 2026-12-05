import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { WorkLibrary } from "../src/client/agent/WorkLibrary.js";
import type { ArtifactRevision, LibraryVideo, ReviewInput } from "../src/shared/agent/generated/contracts.js";

const api = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), head: vi.fn() }));
vi.mock("../src/client/agent/api.js", () => ({
  agentApi: { listLibraryVideos: api.list, readRevision: api.read, readArtifactHead: api.head },
}));

const at = "2026-11-18T00:00:00.000Z";
const digest = "a".repeat(64);
const video = { artifactId: "art-final", revisionId: "rev-final" };
const frozen = [["art-script", "rev-script"], ["art-plan", "rev-plan"]] as const;

function revision(artifactId: string, revisionId: string, revisionNumber: number, content: ArtifactRevision["content"]): ArtifactRevision {
  return { artifactId, revisionId, revisionNumber, content, digest, baseRevisionId: null, requestId: null, runId: null, createdAt: at };
}

const library = (bringTarget: "current" | "new" = "current") => <MemoryRouter><WorkLibrary bringTarget={bringTarget} onBringIn={vi.fn()} /></MemoryRouter>;
const basisReads = () => api.read.mock.calls.filter(([artifactId]) => artifactId !== video.artifactId);

async function openFinalVideo(readBasis: (artifactId: string, revisionId: string) => ArtifactRevision | Promise<ArtifactRevision>) {
  const reviewSources: ReviewInput[] = frozen.map(([artifactId, revisionId], index) => ({
    groupId: "group-1", itemId: `item-${index}`, confirmationId: `confirmation-${index}`,
    source: { kind: "artifact_revision", artifactId, revisionId, digest },
  }));
  const entry: LibraryVideo = {
    title: "测试定稿", finalizedAt: at, conversationId: "synthetic", workId: "work-1", originMessageId: null, video,
    materials: [], projectFiles: [], project: null, narrationText: null, content: null, plan: null,
    provenanceStatus: "recorded",
    // 用等值的新对象模拟数据重建，验证依据读取不依赖对象引用。
    get reviewSources() { return structuredClone(reviewSources); },
  };
  api.list.mockResolvedValue({ nextCursor: null, items: [entry] });
  api.read.mockImplementation(async (artifactId: string, revisionId: string) =>
    artifactId === video.artifactId && revisionId === video.revisionId
      ? revision(artifactId, revisionId, 1, { format: "media", blobId: "synthetic-video", mimeType: "video/mp4", durationMs: 1000 })
      : readBasis(artifactId, revisionId));
  const ui = render(library());
  await userEvent.click(await screen.findByRole("button", { name: /测试定稿/ }));
  await screen.findByLabelText("定稿视频");
  const summary = screen.getByText("本次制作依据");
  return { ...ui, summary, details: summary.closest("details")! };
}

beforeEach(() => vi.resetAllMocks());

test("R5 展开才读取两条冻结修订，等值重渲染保持认可版本且不读新稿", async () => {
  const laterDraft = revision(frozen[0][0], "rev-script-later", 3, { format: "markdown", text: "后继未认可的草稿" });
  api.head.mockResolvedValue({ head: laterDraft });
  let resolvePlan!: (value: ArtifactRevision) => void;
  const pendingPlan = new Promise<ArtifactRevision>(resolve => { resolvePlan = resolve; });
  const { summary, details, rerender } = await openFinalVideo((artifactId, revisionId) => {
    if (artifactId === frozen[0][0] && revisionId === frozen[0][1]) {
      return revision(artifactId, revisionId, 2, { format: "markdown", text: "冻结的认可文稿" });
    }
    if (artifactId === frozen[1][0] && revisionId === frozen[1][1]) return pendingPlan;
    if (artifactId === laterDraft.artifactId && revisionId === laterDraft.revisionId) return laterDraft;
    throw new Error(`意外的修订请求 ${artifactId}/${revisionId}`);
  });
  expect(details.open).toBe(false);
  expect(basisReads()).toEqual([]);

  await userEvent.click(summary);
  const basis = within(details);
  expect(await basis.findByText("冻结的认可文稿")).toBeVisible();
  expect(basis.getByText("正在读取…")).toBeVisible();
  expect(basisReads()).toEqual(frozen);
  await act(async () => resolvePlan(revision(...frozen[1], 4, { format: "markdown", text: "冻结的认可方案" })));
  expect(basis.getByText("依据 1 · 已认可 · v2")).toBeVisible();
  expect(basis.getByText("依据 2 · 已认可 · v4")).toBeVisible();
  expect(basis.getByText("冻结的认可方案")).toBeVisible();

  rerender(library("new"));
  expect(screen.getByRole("button", { name: "带入新对话" })).toBeInTheDocument();
  expect(basis.getByText("冻结的认可文稿")).toBeVisible();
  expect(basis.getByText("冻结的认可方案")).toBeVisible();
  expect(basis.queryByText("后继未认可的草稿")).toBeNull();
  expect(basisReads()).toEqual(frozen);
  expect(api.head).not.toHaveBeenCalled();
});

test("R5 只展示已记录的素材署名，媒体是否为模拟保持未知", async () => {
  const { summary, details } = await openFinalVideo((artifactId, revisionId) => revision(artifactId, revisionId, 2, {
    format: "media", blobId: `blob-${revisionId}`, mimeType: "image/png", durationMs: null,
    ...(revisionId === frozen[1][1] ? { sources: [{
      provider: "pexels", assetId: "42", sourceUrl: "https://example.invalid/asset", creatorName: "测试作者",
      creatorUrl: null, licenseUrl: "https://example.invalid/license", acquiredAt: at,
    }] } : {}),
  }));
  await userEvent.click(summary);
  const [unattributed, attributed] = await within(details).findAllByRole("listitem");
  expect(await within(unattributed!).findByText("真实或模拟来源未知")).toBeVisible();
  expect(within(unattributed!).queryByRole("link", { name: "原素材" })).toBeNull();
  expect(await within(attributed!).findByRole("link", { name: "原素材" })).toHaveAttribute("href", "https://example.invalid/asset");
  // 来源托盘收拢为单行摘要（舞台纵向预算计提）：先展开再断言署名可见。
  await userEvent.click(within(attributed!).getByText(/^素材来源 · 1 项/));
  expect(within(attributed!).getByText(/测试作者/)).toBeVisible();
  expect(within(attributed!).getByText("真实或模拟来源未知")).toBeVisible();
});

test("DD-13 预览和带入始终读取选中的准确历史修订", async () => {
  const artifactId = "art-same-source";
  const sources = [1, 2].map(number => ({
    source: { artifactId, revisionId: `rev-source-${number}` },
    label: `来源 v${number} · 轨道成片 v3（现名）`,
    kind: "video" as const, provenance: [],
  }));
  const entry: LibraryVideo = {
    title: "轨道定稿", finalizedAt: at, conversationId: "synthetic", workId: "work-1",
    originMessageId: null, video, materials: sources, projectFiles: [], project: null,
    narrationText: null, content: null, plan: null, provenanceStatus: "recorded", reviewSources: [],
  };
  const onBringIn = vi.fn();
  api.list.mockResolvedValue({ nextCursor: null, items: [entry] });
  api.read.mockImplementation(async (id: string, revisionId: string) =>
    revision(id, revisionId, id === artifactId ? Number(revisionId.at(-1)) : 1,
      { format: "media", blobId: `blob-${revisionId}`, mimeType: "video/mp4", durationMs: 4000 }));
  render(<MemoryRouter><WorkLibrary bringTarget="current" onBringIn={onBringIn} /></MemoryRouter>);
  await userEvent.click(await screen.findByRole("button", { name: /轨道定稿/ }));
  const first = await screen.findByRole("checkbox", { name: /来源 v1/ });
  const second = screen.getByRole("checkbox", { name: /来源 v2/ });
  const firstRow = within(first.closest("li")!);
  const secondRow = within(second.closest("li")!);
  for (const [row, number] of [[firstRow, 1], [secondRow, 2]] as const) {
    await userEvent.click(row.getByText("预览与下载"));
    expect(await row.findByRole("link", { name: "下载文件" })).toHaveAttribute("href", expect.stringContaining(`blob-rev-source-${number}`));
    expect(row.getByLabelText("视频预览")).toHaveAttribute("src", expect.stringContaining(`blob-rev-source-${number}`));
  }
  await userEvent.click(first);
  await userEvent.click(second);
  await userEvent.click(first);
  expect(first).not.toBeChecked();
  expect(second).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "带入当前对话（1）" }));
  expect(onBringIn).toHaveBeenCalledExactlyOnceWith([{
    label: `${sources[1]!.label}（视频）`,
    selection: { sourceVideo: video, source: { kind: "artifact_revision", ...sources[1]!.source } },
  }]);
  expect(basisReads()).toEqual(sources.map(material => [material.source.artifactId, material.source.revisionId]));
  expect(api.head).not.toHaveBeenCalled();
});

test("ISS-02 连续翻页时，同一视频修订只占一个位置", async () => {
  const entry: LibraryVideo = { title: "定稿甲", finalizedAt: at, conversationId: "synthetic", workId: "work-1", originMessageId: null,
    video, materials: [], projectFiles: [], project: null, narrationText: null, content: null, plan: null, provenanceStatus: "recorded", reviewSources: [] };
  api.read.mockImplementation(async (id: string, rev: string) => revision(id, rev, 1, { format: "media", blobId: rev, mimeType: "video/mp4", durationMs: 1000 }));
  api.list.mockResolvedValueOnce({ items: [entry], nextCursor: "older" }).mockResolvedValueOnce({
    items: [entry, { ...entry, title: "定稿乙", video: { artifactId: "art-other", revisionId: "rev-other" } }], nextCursor: null,
  });
  render(library());
  await userEvent.click(await screen.findByRole("button", { name: "更早的定稿" }));
  expect(await screen.findByRole("button", { name: /定稿乙/ })).toBeVisible();
  expect(screen.getAllByRole("button", { name: /定稿甲/ })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "更早的定稿" })).toBeNull();
  expect(api.list).toHaveBeenCalledTimes(2);
});

test("ISS-06 两个冻结工程的同名文件分别读回原修订，展开预览不会勾选文件", async () => {
  const project = { artifactId: "project-a", revisionId: "project-rev-a" };
  const entry: LibraryVideo = { title: "两个工程", finalizedAt: at, conversationId: "synthetic", workId: "work-1", originMessageId: null,
    video, project, materials: [], narrationText: null, content: null, plan: null, provenanceStatus: "recorded", reviewSources: [],
    projectFiles: [{ project, relativePath: "src/main.tsx", blobId: "frozen-a", sizeBytes: 3, mimeType: "application/octet-stream" },
      { project: { artifactId: "project-b", revisionId: "project-rev-b" }, relativePath: "src/main.tsx", blobId: "frozen-b", sizeBytes: 3, mimeType: "text/typescript" }] };
  api.list.mockResolvedValue({ items: [entry], nextCursor: null });
  api.read.mockResolvedValue(revision(video.artifactId, video.revisionId, 1, { format: "media", blobId: "final", mimeType: "video/mp4", durationMs: 1000 }));
  const sourceFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async url => new Response(String(url).includes("frozen-a") ? "A()" : "B()", { status: 206 }));
  try {
    render(library());
    await userEvent.click(await screen.findByRole("button", { name: /两个工程/ }));
    const checks = await screen.findAllByRole("checkbox", { name: /src\/main.tsx/ });
    expect(sourceFetch).not.toHaveBeenCalled();
    for (const [i, name] of ["a", "b"].entries()) {
      const row = within(checks[i]!.closest("li")!);
      await userEvent.click(row.getByText("预览与下载"));
      expect(await row.findByText(name.toUpperCase() + "()")).toBeVisible();
      expect(row.getByRole("link", { name: "下载文件" })).toHaveAttribute("href", `/api/agent/v1/blobs/frozen-${name}/content?download=1`);
      expect(checks[i]).not.toBeChecked();
    }
    expect(sourceFetch.mock.calls.map(([url, options]) => [url, new Headers(options?.headers).get("range")])).toEqual([
      ["/api/agent/v1/blobs/frozen-a/content", "bytes=0-262144"], ["/api/agent/v1/blobs/frozen-b/content", "bytes=0-262144"] ]);
  } finally { sourceFetch.mockRestore(); }
});

test("P1-7 展开『采用的文稿』在父级重渲染后不被强关，返回列表复用已缓存视频修订，翻页失败给出提示", async () => {
  const entry: LibraryVideo = {
    title: "文稿定稿", finalizedAt: at, conversationId: "synthetic", workId: "work-1", originMessageId: null,
    video, materials: [], projectFiles: [], project: null, narrationText: null,
    content: { kind: "message_text", messageId: "msg-script", text: "这是采用的原始文稿正文", author: "assistant" },
    plan: null, provenanceStatus: "recorded", reviewSources: [],
  };
  api.list.mockResolvedValueOnce({ items: [entry], nextCursor: "page-2" }).mockRejectedValueOnce(new Error("分页服务暂不可用"));
  api.read.mockResolvedValue(revision(video.artifactId, video.revisionId, 1, { format: "media", blobId: "final-doc", mimeType: "video/mp4", durationMs: 1000 }));

  const ui = render(library("current"));
  await userEvent.click(await screen.findByRole("button", { name: "更早的定稿" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("分页服务暂不可用");

  await userEvent.click(screen.getByRole("button", { name: /文稿定稿/ }));
  await screen.findByLabelText("定稿视频");
  const docSummary = screen.getByText("采用的文稿");
  const docDetails = docSummary.closest("details")!;
  expect(docDetails.open).toBe(false);
  await userEvent.click(docSummary);
  expect(docDetails.open).toBe(true);
  expect(within(docDetails).getByText("这是采用的原始文稿正文")).toBeVisible();

  // 父级重渲染不应把已展开的文稿 details 强关
  ui.rerender(library("new"));
  expect(docDetails.open).toBe(true);
  expect(within(docDetails).getByText("这是采用的原始文稿正文")).toBeVisible();

  // 返回列表后复用列表层 revisionCache，不再重复请求同一视频修订
  const readsBeforeBack = api.read.mock.calls.length;
  await userEvent.click(screen.getByRole("button", { name: "返回作品库" }));
  await screen.findByRole("button", { name: /文稿定稿/ });
  expect(api.read.mock.calls.length).toBe(readsBeforeBack);
});
