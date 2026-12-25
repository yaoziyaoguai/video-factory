import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentApi } from "../src/client/agent/api.js";
import { MediaPreview } from "../src/client/agent/ProductionCards.js";
import { RevisionCover } from "../src/client/agent/RevisionCover.js";
import { UploadChips } from "../src/client/agent/UploadChips.js";
import { useComposerUploads } from "../src/client/agent/useComposerUploads.js";
import { useFeedbackDrafts } from "../src/client/agent/useFeedbackDrafts.js";
import { WorkCenter } from "../src/client/agent/WorkCenter.js";
import { WorkRunProgressStrip } from "../src/client/agent/WorkRunProgressStrip.js";
import { WorkStagePanel } from "../src/client/agent/WorkStagePanel.js";
import { summarizeWorkStageStatus } from "../src/client/agent/work-workbench-model.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  Conversation,
  MediaContent,
  Message,
  Run,
  UploadAttachment,
  UploadReceipt,
  Work,
} from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubIntersectionObserver() {
  const callbacks: Array<(entries: { isIntersecting: boolean }[]) => void> = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      callbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  });
  return {
    triggerAll(isIntersecting = true) {
      for (const cb of [...callbacks]) cb([{ isIntersecting }]);
    },
  };
}

describe("S27 阶段三 A：上传流水化、媒体预览/原画分离与交付状态一致性", () => {
  it("首件发送与次件摘要重叠，迁移后只写新会话，提交逐件重读版本", async () => {
    const { result } = renderHook(useComposerUploads);
    const files = ["a", "b", "c"].map(name => new File([name], name));
    const conversation = { id: "bound", revision: 1 } as Conversation;
    const order: string[] = [];
    let finishHash!: () => void;
    const waiting = new Promise<void>(resolve => { finishHash = resolve; });
    vi.spyOn(agentApi, "hashFile").mockImplementation(async file => {
      order.push("hash:" + file.name);
      if (file === files[1]) await waiting;
      return "a".repeat(64);
    });
    vi.spyOn(agentApi, "readConversation").mockImplementation(async () => ({ ...conversation, revision: ++conversation.revision }));
    vi.spyOn(agentApi, "uploadFile").mockImplementation(async (_, input) => {
      order.push(input.file.name + input.expectedRevision);
      return {} as UploadReceipt;
    });
    const owners: string[] = [];
    act(() => result.current.stage("new", files));
    let done!: Promise<void>;
    await act(async () => {
      done = result.current.upload("new", async () => conversation, () => order.push("receipt"), id => { owners.push(id); return true; });
    });
    expect(order).toEqual(["hash:a", "hash:b", "a1", "receipt"]);
    await act(async () => { finishHash(); await done; });
    expect(order).toEqual(["hash:a", "hash:b", "a1", "receipt", "hash:c", "b2", "receipt", "c3", "receipt"]);
    expect(owners).toEqual(["new", "bound", "bound", "bound", "bound", "bound"]);
    expect(result.current.entries).toHaveLength(0);
  });

  it("首件哈希失败时次件建会话直接复用初始版本，不发多余 readConversation", async () => {
    const { result } = renderHook(useComposerUploads);
    const files = [new File(["bad"], "bad.mp4"), new File(["ok"], "ok.mp4")];
    const conversation = { id: "conv-1", revision: 5 } as Conversation;
    vi.spyOn(agentApi, "hashFile").mockImplementation(async file => {
      if (file === files[0]) throw new Error("读取文件失败");
      return "b".repeat(64);
    });
    const readSpy = vi.spyOn(agentApi, "readConversation");
    const uploadSpy = vi.spyOn(agentApi, "uploadFile").mockResolvedValue({} as UploadReceipt);

    act(() => result.current.stage("new", files));
    await act(async () => {
      await result.current.upload("new", async () => conversation, () => {});
    });

    expect(readSpy).not.toHaveBeenCalled();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]![1]).toMatchObject({ expectedRevision: 5, file: files[1] });
    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]!.phase).toBe("failed");
  });

  it("隐藏预览不绑定媒体，进入视口复用代理与首帧封面，下载仍指向完整原件", () => {
    const io = stubIntersectionObserver();
    const content = {
      format: "media",
      mimeType: "video/mp4",
      blobId: "original",
      upload: {
        fileName: "demo.mp4",
        sizeBytes: 1024,
        rights: "owned_or_licensed",
        previewBlobId: "proxy",
        firstFrame: { blobId: "still-1", digest: "c".repeat(64), width: 1280, height: 720 },
      },
    } as MediaContent;
    const view = render(<MediaPreview content={content} simulated={false} />);
    const video = view.container.querySelector("video")!;
    expect(video.hasAttribute("src")).toBe(false);
    expect(video.hasAttribute("poster")).toBe(false);
    act(() => io.triggerAll(true));
    expect(video.preload).toBe("none");
    expect(video.getAttribute("src")).toBe("/api/agent/v1/blobs/proxy/content");
    expect(video.getAttribute("poster")).toBe("/api/agent/v1/blobs/still-1/content");
    expect(view.getByRole("link").getAttribute("href")).toBe("/api/agent/v1/blobs/original/content?download=1");
  });

  it("显式切版对照时通过声明式 eagerMedia + preload=metadata 立即绑定媒体，无需等待视口回调", () => {
    stubIntersectionObserver();
    const content = { format: "media", mimeType: "video/mp4", blobId: "cut-prev" } as MediaContent;
    const view = render(<MediaPreview content={content} simulated={false} preload="none" eagerMedia={false} />);
    const video = view.container.querySelector("video")!;
    expect(video.hasAttribute("src")).toBe(false);
    expect(video).toHaveAttribute("preload", "none");
    view.rerender(<MediaPreview content={content} simulated={false} preload="metadata" eagerMedia />);
    expect(video).toHaveAttribute("preload", "metadata");
    expect(video).toHaveAttribute("src", "/api/agent/v1/blobs/cut-prev/content");
  });

  it("分镜内联预览和封面优先用代理与首帧，但下载分镜始终保留原件 blobId", async () => {
    const user = userEvent.setup();
    const content: MediaContent = {
      format: "media",
      mimeType: "video/mp4",
      blobId: "orig-shot-1",
      durationMs: 4000,
      upload: {
        fileName: "shot1.mp4",
        sizeBytes: 2048,
        rights: "owned_or_licensed",
        previewBlobId: "proxy-shot-1",
        firstFrame: { blobId: "frame-shot-1", digest: "d".repeat(64), width: 1280, height: 720 },
      },
    };
    const revision: ArtifactRevision = {
      artifactId: "art-shot",
      revisionId: "rev-shot",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: null,
      runId: "run-1",
      digest: "e".repeat(64),
      createdAt: "2026-01-01T00:00:00.000Z",
      content,
    };
    const coverView = render(<RevisionCover revision={revision} hoverPreview />);
    expect(coverView.container.querySelector("img")).toHaveAttribute("src", "/api/agent/v1/blobs/frame-shot-1/content");
    expect(coverView.container.querySelector("video")).toHaveAttribute("src", "/api/agent/v1/blobs/proxy-shot-1/content");
    cleanup();

    const work = { id: "w-1", title: "测试片", reviewGroups: [] } as unknown as Work;
    const status = {
      stepLabel: "后台制作中",
      stepTone: "active",
      isUnknown: false,
      playableShots: 1,
      totalShots: 1,
      shots: [{
        id: "shot-1",
        label: "镜头 1",
        state: "succeeded",
        stateLabel: "已完成",
        playable: true,
        media: content,
        durationMs: 4000,
        startMs: null,
        source: null,
        revisionRef: { artifactId: "art-shot", revisionId: "rev-shot" },
        reviewTarget: null,
      }],
      sources: null,
      primaryRun: null,
      hasFlowOriginals: false,
      hasRenderedFinal: false,
      autoEdit: null,
      autoEditReason: null,
      rankedVideos: [],
      latestVideoTarget: null,
      requestRenderedVideoTarget: null,
      readySubtitleTarget: null,
      discoveredOutputs: [],
    } as unknown as ReturnType<typeof summarizeWorkStageStatus>;

    render(<WorkRunProgressStrip work={work} status={status} revisions={{}} />);
    await user.click(screen.getByRole("button", { name: /预览 镜头 1/ }));
    const video = screen.getByLabelText("镜头 1 视频预览");
    expect(video).toHaveAttribute("preload", "none");
    expect(video).toHaveAttribute("src", "/api/agent/v1/blobs/proxy-shot-1/content");
    expect(video).toHaveAttribute("poster", "/api/agent/v1/blobs/frame-shot-1/content");
    expect(screen.getByRole("link", { name: "下载分镜" })).toHaveAttribute("href", "/api/agent/v1/blobs/orig-shot-1/content?download=1");
  });

  it("多文件批次量化对照：前瞻流水化较旧串行显著缩短首件开传等待与整批完成耗时", async () => {
    const HASH_MS = 45;
    const UPLOAD_MS = 55;
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const files = ["clip-1.mp4", "clip-2.mp4", "clip-3.mp4"].map(name => new File([name], name, { type: "video/mp4" }));
    const conversation = { id: "conv-pipe", revision: 1 } as Conversation;

    // 1. 旧串行基线：整批全部算完摘要后，再逐件上传
    const serialStart = performance.now();
    for (const _file of files) await sleep(HASH_MS);
    const serialFirstSendMs = performance.now() - serialStart;
    for (const _file of files) await sleep(UPLOAD_MS);
    const serialTotalMs = performance.now() - serialStart;

    // 2. 当前实现：首件算完摘要即开传，次件摘要与前件传输重叠
    vi.spyOn(agentApi, "hashFile").mockImplementation(async file => {
      await sleep(HASH_MS);
      return file.name.slice(-1).repeat(64).replace(/[^a-f0-9]/g, "a");
    });
    vi.spyOn(agentApi, "readConversation").mockImplementation(async () => ({ ...conversation, revision: ++conversation.revision }));
    let pipelinedFirstSendMs = -1;
    let pipelinedStart = 0;
    vi.spyOn(agentApi, "uploadFile").mockImplementation(async () => {
      if (pipelinedFirstSendMs < 0) pipelinedFirstSendMs = performance.now() - pipelinedStart;
      await sleep(UPLOAD_MS);
      return {} as UploadReceipt;
    });

    const { result } = renderHook(useComposerUploads);
    act(() => result.current.stage("conv-pipe", files));
    pipelinedStart = performance.now();
    await act(async () => {
      await result.current.upload("conv-pipe", async () => conversation, () => {});
    });
    const pipelinedTotalMs = performance.now() - pipelinedStart;

    // 理论值：旧串行 firstSend≈135ms / total≈300ms；流水化 firstSend≈45ms / total≈210ms
    expect(pipelinedFirstSendMs).toBeGreaterThanOrEqual(0);
    expect(pipelinedFirstSendMs).toBeLessThan(serialFirstSendMs * 0.65);
    expect(pipelinedTotalMs).toBeLessThan(serialTotalMs * 0.85);
    expect(result.current.entries).toHaveLength(0);
  });

  it("明确区分普通完成通知、复审中、复审已落库、局改、推荐/未达标与已定稿，且正序 notices 末尾优先、长句兜底与主会话前缀一致", () => {
    const finalRef = { kind: "artifact_revision" as const, artifactId: "art-final", revisionId: "rev-v1", digest: "f".repeat(64) };
    const work: Work = {
      id: "work-1",
      title: "工厂实拍",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
      reviewGroups: [{
        id: "grp-1",
        title: "成片",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "it-final",
          label: "视频初稿",
          role: "video",
          required: true,
          draft: finalRef,
          approved: null,
          confirmationId: null,
          approvedAt: null,
          finalizedSource: null,
        }],
      }],
    };
    const renderRun: Run = {
      id: "run-render-1",
      workId: work.id,
      title: "工厂实拍 · 初版",
      state: "succeeded",
      origin: { kind: "local_request", requestId: "req-1" },
      remixOf: null,
      createdAt: "2026-01-01T00:01:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
      outputRevisions: [{ artifactId: finalRef.artifactId, revisionId: finalRef.revisionId }],
      segments: [],
      operations: [{
        operationId: "op-render",
        kind: "render",
        state: "succeeded",
        media: { blobId: "blob-v1", mimeType: "video/mp4", durationMs: 12000 },
      }],
      issue: null,
      finance: null,
    } as unknown as Run;
    const artifacts: ArtifactHead[] = [{
      id: finalRef.artifactId,
      title: "视频初稿",
      kind: "video",
      workId: work.id,
      revisionId: finalRef.revisionId,
      revisionNumber: 1,
      updatedAt: "2026-01-01T00:02:00.000Z",
    } as unknown as ArtifactHead];
    const revisions: Record<string, ArtifactRevision> = {
      [`${finalRef.artifactId}:${finalRef.revisionId}`]: {
        artifactId: finalRef.artifactId,
        revisionId: finalRef.revisionId,
        revisionNumber: 1,
        baseRevisionId: null,
        requestId: null,
        runId: renderRun.id,
        digest: finalRef.digest,
        createdAt: "2026-01-01T00:02:00.000Z",
        content: { format: "media", blobId: "blob-v1", mimeType: "video/mp4", durationMs: 12000 },
      },
    };
    const makeNotice = (overrides: Partial<Message>): Message => ({
      id: "msg-n",
      conversationId: "conv-1",
      requestId: null,
      role: "system_notice",
      kind: "notice",
      state: "completed",
      text: "",
      target: null,
      createdAt: "2026-01-01T00:02:05.000Z",
      references: {
        runIds: [renderRun.id],
        artifacts: [{ artifactId: finalRef.artifactId, revisionId: finalRef.revisionId }],
        proposalIds: [],
        materialBatchIds: [],
      },
      ...overrides,
    } as unknown as Message);

    const base = { work, runs: [renderRun], proposals: [], artifacts, revisions };

    // 0. 主会话同回合审片前缀统一为 初版可播放 / v2 可播放，与后台复审一致
    const mainTurnV1 = summarizeWorkStageStatus({
      ...base,
      activeRequestId: "req-1",
      requestProgress: {
        requestId: "req-1",
        sequence: 2,
        phase: "tool_running",
        label: "核看成片",
        workId: work.id,
        updatedAt: "2026-01-01T00:02:10.000Z",
      },
      activeWorkId: work.id,
    });
    expect(mainTurnV1.stepLabel).toBe("初版可播放 · 正在核看成片");
    const v2Revisions = {
      [`${finalRef.artifactId}:${finalRef.revisionId}`]: {
        ...revisions[`${finalRef.artifactId}:${finalRef.revisionId}`]!,
        revisionNumber: 2,
      },
    };
    const v2Artifacts = [{ ...artifacts[0]!, revisionNumber: 2 }];
    const mainTurnV2 = summarizeWorkStageStatus({
      ...base,
      artifacts: v2Artifacts,
      revisions: v2Revisions,
      activeRequestId: "req-1",
      activeWorkId: work.id,
    });
    expect(mainTurnV2.stepLabel).toBe("v2 可播放 · 正在整理回复");

    // 1. 普通运行完成通知不得被误判为阶段二推荐结论，保持待审阅确认。
    const genericDone = makeNotice({ id: "msg-generic", text: "“工厂实拍 · 初版”已完成。反馈保留，不会自动改稿或重做。" });
    const afterGeneric = summarizeWorkStageStatus({ ...base, notices: [genericDone] });
    expect(afterGeneric.deliveryLabel).toBeUndefined();
    expect(afterGeneric.deliveryNotice).toBeUndefined();
    expect(afterGeneric.stepLabel).toBe("待审阅确认（1 项）");
    expect(afterGeneric.stepTone).toBe("warning");

    // 2. 复审排队/进行中：初版立即可播可下载。
    const qcQueued = makeNotice({ id: "msg-qc", requestId: "req-qc", state: "queued", text: "正在自动复查成片。" });
    const queuedStatus = summarizeWorkStageStatus({ ...base, notices: [genericDone, qcQueued] });
    expect(queuedStatus.stepLabel).toBe("初版可播放 · 待复审");
    expect(queuedStatus.stepTone).toBe("active");
    expect(queuedStatus.requestRenderedVideoTarget?.blobId).toBe("blob-v1");

    const qcRunning = { ...qcQueued, state: "running" as const };
    const runningStatus = summarizeWorkStageStatus({ ...base, activeRequestId: "req-qc", notices: [genericDone, qcRunning] });
    expect(runningStatus.stepLabel).toBe("初版可播放 · 复审中");
    expect(runningStatus.requestRenderedVideoTarget?.blobId).toBe("blob-v1");

    // 3. 正序 notices（旧 -> 新，不依赖外部 .reverse()）：复审请求在尾声刚落库 select_revision 结论时，不断档也不退回“正在处理请求”。
    const recommendNotice = makeNotice({ id: "msg-rec", text: "推荐 v1。口型与工牌均已核对。仍待核实：未直接听审。" });
    const finishingStatus = summarizeWorkStageStatus({
      ...base,
      activeRequestId: "req-qc",
      notices: [genericDone, qcRunning, recommendNotice],
    });
    expect(finishingStatus.stepLabel).toBe("推荐 v1");
    expect(finishingStatus.stepTone).toBe("ready");
    expect(finishingStatus.deliveryNotice).toBe(recommendNotice.text);
    expect(finishingStatus.requestRenderedVideoTarget?.blobId).toBe("blob-v1");

    // 4. 正序多条结论时取末尾最新一条，且对非标准无句号长句做 deliveryLabel 长度兜底，完整说明保留在 deliveryNotice。
    const longRejectText = "暂无推荐版本，因为中段字幕遮挡人物工牌且末尾音乐未完整淡出请人工确认后再定稿";
    const longRejectNotice = makeNotice({ id: "msg-long-rej", text: longRejectText });
    const latestLongReject = summarizeWorkStageStatus({
      ...base,
      notices: [genericDone, recommendNotice, longRejectNotice],
    });
    expect(latestLongReject.deliveryNotice).toBe(longRejectText);
    expect(latestLongReject.deliveryLabel!.length).toBeLessThanOrEqual(28);
    expect(latestLongReject.deliveryLabel!.endsWith("…")).toBe(true);
    expect(latestLongReject.stepTone).toBe("warning");

    // 5. 未达标（reject）：明确警示态，并在 WorkCenter 总览中与模型一致展示。
    const rejectNotice = makeNotice({ id: "msg-rej", text: "暂无推荐版本，已保留原稿。中段字幕遮挡主体。" });
    const rejectStatus = summarizeWorkStageStatus({ ...base, notices: [recommendNotice, rejectNotice] });
    expect(rejectStatus.stepLabel).toBe("暂无推荐版本，已保留原稿");
    expect(rejectStatus.stepTone).toBe("warning");
    expect(rejectStatus.deliveryNotice).toBe(rejectNotice.text);

    render(
      <WorkCenter
        works={[work]}
        selectedWorkId={null}
        onSelectWork={() => {}}
        onOpenReview={() => {}}
        revisions={revisions}
        onRevisionLoaded={() => {}}
        artifacts={artifacts}
        onOpenArtifact={() => {}}
        runs={[renderRun]}
        notices={[recommendNotice, rejectNotice]}
      >
        <div />
      </WorkCenter>,
    );
    expect(screen.getByText("暂无推荐版本，已保留原稿")).toHaveAttribute("data-tone", "warning");
    expect(screen.getByRole("link", { name: "下载成片" })).toHaveAttribute("href", "/api/agent/v1/blobs/blob-v1/content?download=1");
  });

  it("完整工作台挂载多成片、对比轨与附件时未播放媒体流请求为 0，原画下载与按需切版互不抢占", async () => {
    const user = userEvent.setup();
    const io = stubIntersectionObserver();
    const mediaFetches: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/blobs/") && url.includes("/content")) mediaFetches.push(url);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }));

    const v1Ref = { kind: "artifact_revision" as const, artifactId: "art-final", revisionId: "rev-v1", digest: "1".repeat(64) };
    const v2Ref = { kind: "artifact_revision" as const, artifactId: "art-final", revisionId: "rev-v2", digest: "2".repeat(64) };
    const altRef = { kind: "artifact_revision" as const, artifactId: "art-alt", revisionId: "rev-alt-1", digest: "3".repeat(64) };
    const work: Work = {
      id: "work-stage-full",
      title: "多版本工作台",
      revision: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
      reviewGroups: [{
        id: "grp-v",
        title: "视频交付",
        revision: 2,
        nextIntent: null,
        items: [
          {
            id: "it-main",
            label: "主成片",
            role: "video",
            required: true,
            draft: v2Ref,
            approved: null,
            confirmationId: null,
            approvedAt: null,
            finalizedSource: null,
          },
          {
            id: "it-alt",
            label: "备选成片",
            role: "video",
            required: false,
            draft: altRef,
            approved: null,
            confirmationId: null,
            approvedAt: null,
            finalizedSource: null,
          },
        ],
      }],
    };
    const runV2: Run = {
      id: "run-v2",
      workId: work.id,
      title: "多版本工作台 v2",
      state: "succeeded",
      origin: { kind: "local_request", requestId: "req-v2" },
      remixOf: "run-v1",
      createdAt: "2026-01-01T00:03:00.000Z",
      updatedAt: "2026-01-01T00:04:00.000Z",
      outputRevisions: [{ artifactId: v2Ref.artifactId, revisionId: v2Ref.revisionId }],
      segments: [{
        id: "seg-1",
        title: "镜头 1",
        state: "succeeded",
        durationMs: 3000,
        startMs: 0,
        media: { blobId: "blob-seg-1", mimeType: "video/mp4", durationMs: 3000 },
      }],
      operations: [{
        operationId: "op-render-v2",
        kind: "render",
        state: "succeeded",
        media: { blobId: "blob-v2-orig", mimeType: "video/mp4", durationMs: 10000 },
      }],
      issue: null,
      finance: null,
    } as unknown as Run;
    const artifacts: ArtifactHead[] = [
      { id: v2Ref.artifactId, title: "主成片", kind: "video", workId: work.id, revisionId: v2Ref.revisionId, revisionNumber: 2, updatedAt: "2026-01-01T00:04:00.000Z" } as unknown as ArtifactHead,
      { id: altRef.artifactId, title: "备选成片", kind: "video", workId: work.id, revisionId: altRef.revisionId, revisionNumber: 1, updatedAt: "2026-01-01T00:02:00.000Z" } as unknown as ArtifactHead,
    ];
    const revisions: Record<string, ArtifactRevision> = {
      [`${v1Ref.artifactId}:${v1Ref.revisionId}`]: {
        artifactId: v1Ref.artifactId,
        revisionId: v1Ref.revisionId,
        revisionNumber: 1,
        baseRevisionId: null,
        requestId: null,
        runId: "run-v1",
        digest: v1Ref.digest,
        createdAt: "2026-01-01T00:01:00.000Z",
        content: { format: "media", blobId: "blob-v1-orig", mimeType: "video/mp4", durationMs: 10000 },
      },
      [`${v2Ref.artifactId}:${v2Ref.revisionId}`]: {
        artifactId: v2Ref.artifactId,
        revisionId: v2Ref.revisionId,
        revisionNumber: 2,
        baseRevisionId: v1Ref.revisionId,
        requestId: null,
        runId: runV2.id,
        digest: v2Ref.digest,
        createdAt: "2026-01-01T00:04:00.000Z",
        content: {
          format: "media",
          blobId: "blob-v2-orig",
          mimeType: "video/mp4",
          durationMs: 10000,
          upload: {
            fileName: "final-v2.mp4",
            sizeBytes: 4096,
            rights: "owned_or_licensed",
            previewBlobId: "blob-v2-proxy",
            firstFrame: { blobId: "blob-v2-still", digest: "4".repeat(64), width: 1280, height: 720 },
          },
        },
      },
      [`${altRef.artifactId}:${altRef.revisionId}`]: {
        artifactId: altRef.artifactId,
        revisionId: altRef.revisionId,
        revisionNumber: 1,
        baseRevisionId: null,
        requestId: null,
        runId: null,
        digest: altRef.digest,
        createdAt: "2026-01-01T00:02:00.000Z",
        content: { format: "media", blobId: "blob-alt-orig", mimeType: "video/mp4", durationMs: 8000 },
      },
    };
    const attachments: UploadAttachment[] = [
      {
        source: { artifactId: "art-up-v", revisionId: "rev-up-v" },
        blobId: "blob-up-v-orig",
        mimeType: "video/mp4",
        durationMs: 5000,
        facts: {
          fileName: "raw-clip.mp4",
          sizeBytes: 2048,
          rights: "owned_or_licensed",
          previewBlobId: "blob-up-v-proxy",
          firstFrame: { blobId: "blob-up-v-still", digest: "5".repeat(64), width: 1280, height: 720 },
        },
      },
      {
        source: { artifactId: "art-up-a", revisionId: "rev-up-a" },
        blobId: "blob-up-a-orig",
        mimeType: "audio/wav",
        durationMs: 3000,
        facts: { fileName: "voice.wav", sizeBytes: 1024, rights: "owned_or_licensed" },
      },
    ];
    const decisionNotice: Message = {
      id: "msg-rec-v2",
      conversationId: "conv-stage",
      requestId: null,
      role: "system_notice",
      kind: "notice",
      state: "completed",
      text: "推荐 v2。已修正开场画面与字幕位置。",
      target: null,
      createdAt: "2026-01-01T00:04:10.000Z",
      references: {
        runIds: [runV2.id],
        artifacts: [{ artifactId: v2Ref.artifactId, revisionId: v2Ref.revisionId }],
        proposalIds: [],
        materialBatchIds: [],
      },
    } as unknown as Message;

    function Harness() {
      const feedback = useFeedbackDrafts("conv-stage", async () => {}, () => {});
      return (
        <>
          <WorkStagePanel
            conversationId="conv-stage"
            works={[work]}
            selectedWorkId={work.id}
            revisions={revisions}
            runs={[runV2]}
            proposals={[]}
            artifacts={artifacts}
            materialBatches={[]}
            notices={[decisionNotice]}
            onConfirmReview={async () => true}
            onContinueReview={async () => true}
            reviewBusyKeys={[]}
            canContinueText
            onOpenRun={() => {}}
            onEnsureRun={() => {}}
            referenceErrors={{}}
            feedback={feedback}
            simulated={false}
            openBatchId={null}
            navigation={null}
            onOpenReview={() => {}}
            buffers={{} as Parameters<typeof WorkStagePanel>[0]["buffers"]}
            onOpenSource={() => {}}
            onAdoptMaterial={() => {}}
            adoptDisabled={false}
            onRevisionLoaded={() => {}}
            onAdoptPreview={async () => true}
            onBindChatTarget={() => {}}
          />
          <UploadChips attachments={attachments} onConfirm={() => {}} />
        </>
      );
    }

    const view = render(<Harness />);

    // 1. 初始未进入视口且未播放：0 媒体流请求，所有 <video>/<audio> 均 preload="none" 且未绑定 src
    expect(mediaFetches).toHaveLength(0);
    const initialVideos = [...view.container.querySelectorAll("video")];
    expect(initialVideos.length).toBeGreaterThan(0);
    for (const video of initialVideos) {
      expect(video).toHaveAttribute("preload", "none");
      expect(video.hasAttribute("src")).toBe(false);
    }

    // 2. 进入视口后主播放器仍为 preload="none" 且用代理预览，但直下链接始终指向原件 blobId
    act(() => io.triggerAll(true));
    const currentCut = view.container.querySelector('[data-cut="current"] video') as HTMLVideoElement;
    expect(currentCut).toHaveAttribute("preload", "none");
    expect(currentCut).toHaveAttribute("src", "/api/agent/v1/blobs/blob-v2-proxy/content");
    expect(currentCut).toHaveAttribute("poster", "/api/agent/v1/blobs/blob-v2-still/content");
    expect(screen.getByText("推荐 v2。已修正开场画面与字幕位置。")).toBeVisible();
    const downloadLinks = view.container.querySelectorAll<HTMLAnchorElement>('a[href*="download=1"]');
    expect(downloadLinks.length).toBeGreaterThan(0);
    expect([...downloadLinks].some(link => link.getAttribute("href") === "/api/agent/v1/blobs/blob-v2-orig/content?download=1")).toBe(true);
    expect([...downloadLinks].every(link => !link.getAttribute("href")?.includes("proxy"))).toBe(true);

    // 3. 打开版本对比：未切到上一版前，[data-cut="previous"] 保持隐藏且 preload="none"、未绑定 src（0 抢占）
    await user.click(screen.getByRole("button", { name: "比较版本" }));
    const prevWrap = view.container.querySelector('[data-cut="previous"]') as HTMLElement;
    expect(prevWrap).toHaveAttribute("hidden");
    const prevVideo = within(prevWrap).getByLabelText("视频预览");
    expect(prevVideo).toHaveAttribute("preload", "none");
    expect(prevVideo.hasAttribute("src")).toBe(false);

    // 4. 明确点击切到上一版 v1 后，声明式绑定上一版 src + preload="metadata"
    await user.click(screen.getByRole("button", { name: /上一版 v1/ }));
    expect(prevWrap).not.toHaveAttribute("hidden");
    expect(prevVideo).toHaveAttribute("preload", "metadata");
    expect(prevVideo).toHaveAttribute("src", "/api/agent/v1/blobs/blob-v1-orig/content");

    // 5. 附件预览弹窗：音视频均 preload="none"，视频优先代理
    const dialogProto = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void };
    dialogProto.showModal ??= function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
    dialogProto.close ??= function (this: HTMLDialogElement) { this.removeAttribute("open"); this.dispatchEvent(new Event("close")); };
    await user.click(screen.getByRole("button", { name: "查看附件 voice.wav" }));
    const audioPreview = view.container.querySelector("dialog audio") as HTMLAudioElement;
    expect(audioPreview).toHaveAttribute("preload", "none");
    expect(audioPreview).toHaveAttribute("src", "/api/agent/v1/blobs/blob-up-a-orig/content");
    expect(mediaFetches).toHaveLength(0);
  });

  it("blobs 路由保留原画完整下载、Range 206/416、If-Range 与条件缓存 304", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s27-n3-a-range-"));
    const runtime = await buildLocalRuntime(dir);
    const origin = "http://range.test";
    const owner = "range-owner";
    const app = buildFrameApp({ agent: { service: runtime.service, uiOrigin: origin, resolveOwner: () => owner } });
    try {
      const videoPath = path.join(dir, "sample.mp4");
      await promisify(execFile)("ffmpeg", [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=24:d=1",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        videoPath,
      ]);
      const originalBytes = await readFile(videoPath);
      const originalSha = createHash("sha256").update(originalBytes).digest("hex");
      const conv = runtime.service.createConversation(owner, { commandId: "create-range", title: "Range 核验" }).conversation;
      const prepared = await runtime.production!.blobs.prepareFile(videoPath);
      const blob = runtime.production!.blobs.withRegistration(owner, conv.id, register => register(prepared, "video/mp4", 1000));

      const full = await app.inject({ method: "GET", url: `/api/agent/v1/blobs/${blob.id}/content?download=1&filename=${encodeURIComponent("成片.mp4")}`, headers: { origin } });
      expect(full.statusCode).toBe(200);
      expect(full.headers["accept-ranges"]).toBe("bytes");
      expect(full.headers["content-disposition"]).toMatch(/^attachment;/);
      expect(createHash("sha256").update(full.rawPayload).digest("hex")).toBe(originalSha);

      const etag = String(full.headers.etag);
      const partial = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${blob.id}/content`,
        headers: { origin, range: "bytes=0-1023", "if-range": etag },
      });
      expect(partial.statusCode).toBe(206);
      expect(partial.headers["content-range"]).toBe(`bytes 0-1023/${originalBytes.length}`);
      expect(partial.rawPayload.equals(originalBytes.subarray(0, 1024))).toBe(true);

      const mismatchIfRange = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${blob.id}/content`,
        headers: { origin, range: "bytes=0-1023", "if-range": '"stale-etag"' },
      });
      expect(mismatchIfRange.statusCode).toBe(200);
      expect(mismatchIfRange.rawPayload.length).toBe(originalBytes.length);

      const badRange = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${blob.id}/content`,
        headers: { origin, range: `bytes=${originalBytes.length + 10}-` },
      });
      expect(badRange.statusCode).toBe(416);

      const cached = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${blob.id}/content`,
        headers: { origin, "if-none-match": `W/${etag}` },
      });
      expect(cached.statusCode).toBe(304);

      const poster = await app.inject({ method: "GET", url: `/api/agent/v1/blobs/${blob.id}/poster`, headers: { origin } });
      expect(poster.statusCode).toBe(200);
      expect(poster.headers["content-type"]).toContain("image/jpeg");
      const poster304 = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${blob.id}/poster`,
        headers: { origin, "if-none-match": `"other", W/${String(poster.headers.etag)}` },
      });
      expect(poster304.statusCode).toBe(304);
    } finally {
      await app.close();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
