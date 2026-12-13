import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApi } from "../src/client/agent/api.js";
import { EditProxyPlayer, type SourceInspectRequest } from "../src/client/agent/EditProxyPlayer.js";
import { EditSuggestions } from "../src/client/agent/EditSuggestions.js";
import {
  buildEditTimeline,
  computeDurationSummary,
  formatBudgetCapLabel,
  formatCandidateIdsInText,
  formatCanvasDisplay,
  formatFrozenPlanMarkdown,
  isSummaryConsistentWithOrder,
  mapOutputTimeToPosition,
  summarizeRemovals,
} from "../src/shared/agent/edit-presentation.js";
import type { EditCandidate, EditJob, EditSource } from "../src/shared/agent/generated/contracts.js";

const now = "2026-12-13T12:00:00Z";
const digest = "a".repeat(64);

function makeSource(index: number, durationMs: number, overrides: Partial<EditSource> = {}): EditSource {
  return {
    ref: { artifactId: `src-${index}`, revisionId: `src-${index}-v1` },
    name: `素材文件_${index + 1}.mp4`,
    blobId: `blob-raw-${index}`,
    previewBlobId: `blob-preview-${index}`,
    digest,
    durationMs,
    width: 1080,
    height: 1920,
    hasAudio: true,
    ...overrides,
  };
}

/**
 * 构造 B0 4 源 11 候选（2/3/3/3）-> 留 7 段（S1 10s + S2 15s + S4 12s = 37s，删 S3 15s + S4 尾 3s = 18s）基准夹具。
 */
function makeB0EditJob(overrides: Partial<EditJob> = {}): EditJob {
  const sources: [EditSource, ...EditSource[]] = [
    makeSource(0, 10_000, { name: "street_open.mp4" }),
    makeSource(1, 15_000, { name: "cafe_pour.mp4" }),
    makeSource(2, 15_000, { name: "shaky_blur.mp4" }),
    makeSource(3, 15_000, { name: "sunset_close.mp4" }),
  ];
  const items: [EditCandidate, ...EditCandidate[]] = [
    { id: "v0-0", slot: 0, startMs: 0, endMs: 5000, frameMs: 2500, quality: 92, label: "街景开场前半", reason: "画面清晰稳定", kind: "scene", locked: false },
    { id: "v0-5000", slot: 0, startMs: 5000, endMs: 10_000, frameMs: 7500, quality: 90, label: "街景开场后半", reason: "承接自然", kind: "scene", locked: false },
    { id: "v1-0", slot: 1, startMs: 0, endMs: 5000, frameMs: 2500, quality: 95, label: "咖啡冲煮起手", reason: "主体清晰", kind: "scene", locked: false },
    { id: "v1-5000", slot: 1, startMs: 5000, endMs: 10_000, frameMs: 7500, quality: 94, label: "水流特写", reason: "细节完整", kind: "scene", locked: false },
    { id: "v1-10000", slot: 1, startMs: 10_000, endMs: 15_000, frameMs: 12_500, quality: 91, label: "拉花收尾", reason: "动作连贯", kind: "scene", locked: false },
    { id: "v2-0", slot: 2, startMs: 0, endMs: 5000, frameMs: 2500, quality: 35, label: "抖动片段 1", reason: "去掉 v2-0，画面明显晃动", kind: "scene", locked: false },
    { id: "v2-5000", slot: 2, startMs: 5000, endMs: 10_000, frameMs: 7500, quality: 30, label: "抖动片段 2", reason: "与 v2-0 连续模糊", kind: "scene", locked: false },
    { id: "v2-10000", slot: 2, startMs: 10_000, endMs: 15_000, frameMs: 12_500, quality: 32, label: "过曝晃动", reason: "删去 v2-10000 失焦镜头", kind: "scene", locked: false },
    { id: "v3-0", slot: 3, startMs: 0, endMs: 6000, frameMs: 3000, quality: 93, label: "落日远景", reason: "构图完整", kind: "scene", locked: false },
    { id: "v3-6000", slot: 3, startMs: 6000, endMs: 12_000, frameMs: 9000, quality: 94, label: "落日人物回眸", reason: "适合作为结尾", kind: "scene", locked: false },
    { id: "v3-12000", slot: 3, startMs: 12_000, endMs: 15_000, frameMs: 13_500, quality: 40, label: "落日收机抖动", reason: "v3-12000 镜头下垂收机", kind: "scene", locked: false },
  ];
  return {
    id: "edit-b0",
    workId: "work-b0",
    revision: 2,
    mode: "highlights",
    goal: "把这 4 条实拍剪成一个流畅短片，去掉晃动和收机镜头",
    targetMs: 120_000,
    state: "ready",
    stage: "等待确认选段",
    createdAt: now,
    updatedAt: now,
    sources,
    decision: {
      revision: 1,
      plan: { artifactId: "plan-b0", revisionId: "plan-b0-v1" },
      order: ["v0-0", "v0-5000", "v1-0", "v1-5000", "v1-10000", "v3-0", "v3-6000"],
      captions: [],
      semantic: false,
      canvas: "auto",
      durationMs: 37_000,
      budgetMs: 120_000,
      summary: "保留节奏稳定的实拍片段，去掉 v2-10000 与 v3-12000 等晃动镜头。",
      items,
    },
    ...overrides,
  };
}

function setVideoReadyState(video: HTMLVideoElement, readyState: number) {
  Object.defineProperty(video, "readyState", { configurable: true, value: readyState });
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("E2 结构化时长口径、可读来源映射与连续时间轴模型", () => {
  it("B0 4 源 55 秒 -> 37 秒准确输出去掉区间，重复/重叠区间按并集计算不产生负数", () => {
    const job = makeB0EditJob();
    const kept = job.decision!.order.map(id => job.decision!.items.find(c => c.id === id)!);
    const stats = computeDurationSummary(job.sources, kept);
    expect(stats.sourceTotalMs).toBe(55_000);
    expect(stats.outputDurationMs).toBe(37_000);
    expect(stats.usedUnionMs).toBe(37_000);
    expect(stats.removedDurationMs).toBe(18_000);
    expect(stats.hasRepeatedCoverage).toBe(false);
    expect(summarizeRemovals(job.sources, kept)).toBe("去掉了素材 3 的 15 秒，以及素材 4 最后 3 秒。");

    // 重复取段 + 重叠区间：单源 10 秒，取 [0,6s] 两次 + [4,8s] 一次 -> 输出 16 秒，实际已用并集 8 秒，未用 2 秒
    const singleSource = [makeSource(0, 10_000)];
    const repeated = [
      { slot: 0, startMs: 0, endMs: 6000 },
      { slot: 0, startMs: 0, endMs: 6000 },
      { slot: 0, startMs: 4000, endMs: 8000 },
    ];
    const unionStats = computeDurationSummary(singleSource, repeated);
    expect(unionStats.outputDurationMs).toBe(16_000);
    expect(unionStats.usedUnionMs).toBe(8000);
    expect(unionStats.removedDurationMs).toBe(2000);
    expect(unionStats.hasRepeatedCoverage).toBe(true);
    expect(summarizeRemovals(singleSource, repeated)).toBe("去掉了素材 1 最后 2 秒。");

    // 默认 120s 上限与画幅自然语言
    expect(formatBudgetCapLabel(120_000)).toEqual({
      label: "本版上限 · 最长 2 分钟",
      capMs: 120_000,
      isDefaultCap: true,
    });
    expect(formatCanvasDisplay({ width: 720, height: 1280 }, "auto")).toEqual({
      shortLabel: "自动 · 竖屏 9:16",
      technicalDetail: "720 × 1280 · 等比补边",
    });
  });

  it("真实候选 ID 查表映射：v2-12000 -> 素材 3（12–15 秒），绝不误读为第 2 版，且不误伤版本号、文件名、路径与用户原话", () => {
    const candidates = [
      { id: "v2-12000", slot: 2, startMs: 12_000, endMs: 15_000 },
      { id: "v3-6000", slot: 3, startMs: 6000, endMs: 12_000 },
    ];
    const mapped = formatCandidateIdsInText(
      "保留 v3-6000，去掉 v2-12000；不要改动 v2 版本、v2-12000.mp4、/dir/v2-12000 与 v2-12000_raw。",
      candidates,
    );
    expect(mapped).toContain("保留 素材 4（6–12 秒）");
    expect(mapped).toContain("去掉 素材 3（12–15 秒）");
    expect(mapped).not.toContain("第 2 版");
    expect(mapped).toContain("v2 版本");
    expect(mapped).toContain("v2-12000.mp4");
    expect(mapped).toContain("/dir/v2-12000");
    expect(mapped).toContain("v2-12000_raw");

    // 冻结历史方案稿：保留首段用户输入目标原文，仅映射正文里的真实候选 ID
    const frozen = formatFrozenPlanMarkdown(
      "请保留 v2-12000 文件名不要改\n\n方案说明：去掉 v2-12000，保留 v3-6000。",
      { goal: "请保留 v2-12000 文件名不要改" },
      { items: candidates as [EditCandidate, ...EditCandidate[]] },
    );
    expect(frozen.startsWith("请保留 v2-12000 文件名不要改\n\n")).toBe(true);
    expect(frozen).toContain("方案说明：去掉 素材 3（12–15 秒），保留 素材 4（6–12 秒）。");

    // 摘要与实际 order 矛盾时退回结构化事实
    const job = makeB0EditJob();
    const kept = job.decision!.order.map(id => job.decision!.items.find(c => c.id === id)!);
    expect(isSummaryConsistentWithOrder("已全部保留所有原片。", job.sources, kept)).toBe(false);
    expect(isSummaryConsistentWithOrder("去掉了素材 1，保留素材 2。", job.sources, kept)).toBe(false);
    expect(isSummaryConsistentWithOrder("去掉了素材 3 的晃动镜头。", job.sources, kept)).toBe(true);
  });

  it("B0 7 候选按同源相邻等画幅等音量合并为 3 个连续镜头（10s/15s/12s），画幅或音量不同不误合并", () => {
    const job = makeB0EditJob();
    const timeline = buildEditTimeline(job.sources, job.decision!.items, job.decision!.order);
    expect(timeline.totalDurationMs).toBe(37_000);
    expect(timeline.subSegments).toHaveLength(7);
    expect(timeline.groups).toHaveLength(3);
    expect(timeline.groups.map(g => ({
      sourceIndex: g.sourceIndex,
      durationMs: g.durationMs,
      subCount: g.subSegments.length,
      outputRange: [g.outputStartMs, g.outputEndMs],
    }))).toEqual([
      { sourceIndex: 1, durationMs: 10_000, subCount: 2, outputRange: [0, 10_000] },
      { sourceIndex: 2, durationMs: 15_000, subCount: 3, outputRange: [10_000, 25_000] },
      { sourceIndex: 4, durationMs: 12_000, subCount: 2, outputRange: [25_000, 37_000] },
    ]);

    // 验证关键输出时刻映射（9.9s / 10.1s / 24.9s / 25.1s / 36.9s），绝不落入 S3 或 S4 尾 3 秒
    expect(mapOutputTimeToPosition(timeline, 9900)).toMatchObject({ groupIndex: 0, sourceTimeMs: 9900 });
    expect(mapOutputTimeToPosition(timeline, 10_100)).toMatchObject({ groupIndex: 1, sourceTimeMs: 100 });
    expect(mapOutputTimeToPosition(timeline, 24_900)).toMatchObject({ groupIndex: 1, sourceTimeMs: 14_900 });
    expect(mapOutputTimeToPosition(timeline, 25_100)).toMatchObject({ groupIndex: 2, sourceTimeMs: 100 });
    expect(mapOutputTimeToPosition(timeline, 36_900)).toMatchObject({ groupIndex: 2, sourceTimeMs: 11_900 });

    // 画幅或音频增益不同时不得合并
    const splitByFraming = buildEditTimeline(job.sources, job.decision!.items, ["v0-0", "v0-5000"], {
      framingOf: c => (c.id === "v0-0" ? "contain" : "cover"),
    });
    expect(splitByFraming.groups).toHaveLength(2);
    const splitByGain = buildEditTimeline(job.sources, job.decision!.items, ["v0-0", "v0-5000"], {
      audioGainOf: c => (c.id === "v0-0" ? 1 : 0.5),
    });
    expect(splitByGain.groups).toHaveLength(2);
  });
});

describe("E2 连续代理预览播放器（EditProxyPlayer）", () => {
  it("B0 整版连续播放 0→10s→25s→37s：按需只缓冲当前+下一段，无串音、不跳过删段、末尾停住不回 0，且注明代理限制", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const job = makeB0EditJob();
    const timeline = buildEditTimeline(job.sources, job.decision!.items, job.decision!.order);

    const { container, unmount } = render(
      <EditProxyPlayer
        timeline={timeline}
        canvas={{ width: 720, height: 1280 }}
        versionKey="conv:edit-b0:2:1"
      />,
    );

    expect(screen.getByText("代理预览不含最终混音与字幕烧录效果")).toBeInTheDocument();
    const videos = Array.from(container.querySelectorAll("video"));
    expect(videos).toHaveLength(2);
    const [deck0, deck1] = videos as [HTMLVideoElement, HTMLVideoElement];

    // 初始仅加载 Shot 1（S1）与预载下一段 Shot 2（S2），不提前加载 S4，且绝不出现 S3
    expect(deck0.getAttribute("src")).toContain("blob-preview-0");
    expect(deck1.getAttribute("src")).toContain("blob-preview-1");
    expect(deck1.muted).toBe(true);
    setVideoReadyState(deck0, 4);
    setVideoReadyState(deck1, 4);

    // 点击播放开始整版连播
    await userEvent.click(screen.getByRole("button", { name: "播放整版预览" }));
    expect(playSpy).toHaveBeenCalled();

    // 9.9s 仍在 S1
    act(() => {
      deck0.currentTime = 9.9;
      fireEvent.timeUpdate(deck0);
    });
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:09 / 00:37");
    expect(screen.getByText(/当前：素材 1（10 秒）/)).toBeInTheDocument();

    // 10.0s 切至 S2（deck1 接管，deck0 立即暂停且静音，同时 deck0 预载 S4）
    act(() => {
      deck0.currentTime = 10.0;
      fireEvent.timeUpdate(deck0);
    });
    expect(deck0.muted).toBe(true);
    expect(screen.getByText(/当前：素材 2（15 秒）/)).toBeInTheDocument();
    expect(deck0.getAttribute("src")).toContain("blob-preview-3");
    setVideoReadyState(deck0, 4);

    // 24.9s 仍在 S2，25.0s 切至 S4（绝不播放 S3）
    act(() => {
      deck1.currentTime = 14.9;
      fireEvent.timeUpdate(deck1);
    });
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:24 / 00:37");

    act(() => {
      deck1.currentTime = 15.0;
      fireEvent.timeUpdate(deck1);
    });
    expect(deck1.muted).toBe(true);
    expect(screen.getByText(/当前：素材 4（12 秒）/)).toBeInTheDocument();
    expect(deck0.getAttribute("src")).not.toContain("blob-preview-2");
    expect(deck1.getAttribute("src")).not.toContain("blob-preview-2");

    // 36.9s 位于 S4 11.9s，37.0s 到达末尾停在 00:37，不跳回 0 也不自动循环
    act(() => {
      deck0.currentTime = 11.9;
      fireEvent.timeUpdate(deck0);
    });
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:36 / 00:37");

    act(() => {
      deck0.currentTime = 12.0;
      fireEvent.timeUpdate(deck0);
    });
    const section = screen.getByRole("region", { name: "整版连续代理预览" });
    expect(section).toHaveAttribute("data-ended", "true");
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:37 / 00:37");
    expect(screen.getByRole("button", { name: "重播整版预览" })).toBeInTheDocument();

    // 卸载清理 src 并静音暂停
    unmount();
    expect(deck0.getAttribute("src")).toBeNull();
    expect(deck1.getAttribute("src")).toBeNull();
  });

  it("支持跨源 seek、同源非相邻跳段、快速拖动取消旧请求、自动播放拒绝与加载失败重试（不静默跳过）", async () => {
    const job = makeB0EditJob();
    // 构造同源非相邻两段 + 跨源一段：S1[0,3s] -> S1[7,10s] -> S4[0,6s]
    const timeline = buildEditTimeline(
      job.sources,
      [
        { id: "a", slot: 0, startMs: 0, endMs: 3000, label: "段1", reason: "ok", kind: "scene", locked: false },
        { id: "b", slot: 0, startMs: 7000, endMs: 10_000, label: "段2", reason: "ok", kind: "scene", locked: false },
        { id: "c", slot: 3, startMs: 0, endMs: 6000, label: "段3", reason: "ok", kind: "scene", locked: false },
      ],
      ["a", "b", "c"],
    );
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();

    const { container } = render(<EditProxyPlayer timeline={timeline} versionKey="v1" />);
    const videos = Array.from(container.querySelectorAll("video")) as [HTMLVideoElement, HTMLVideoElement];
    setVideoReadyState(videos[0], 4);
    setVideoReadyState(videos[1], 4);

    // 跨源快速连续拖动 scrubber，仅最终位置生效（7.5s -> S4 的 1.5s）
    const scrubber = screen.getByRole("slider", { name: "整版预览进度" });
    fireEvent.change(scrubber, { target: { value: "2000" } });
    fireEvent.change(scrubber, { target: { value: "4000" } });
    fireEvent.change(scrubber, { target: { value: "7500" } });
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:07 / 00:12");
    expect(screen.getByText(/当前：素材 4（6 秒）/)).toBeInTheDocument();

    // 回到 0 播放，测试同源非相邻 S1[0,3s] -> S1[7,10s]
    fireEvent.change(scrubber, { target: { value: "0" } });
    await userEvent.click(screen.getByRole("button", { name: "播放整版预览" }));
    const activeBefore = container.querySelector(".edit-deck-active") as HTMLVideoElement;
    setVideoReadyState(activeBefore, 4);
    act(() => {
      activeBefore.currentTime = 3.0;
      fireEvent.timeUpdate(activeBefore);
    });
    const activeAfter = container.querySelector(".edit-deck-active") as HTMLVideoElement;
    expect(activeAfter.currentTime).toBeCloseTo(7, 1);

    // 模拟加载失败：必须停住并提示未跳过，不允许静默跳到下一段
    act(() => {
      fireEvent.error(activeAfter);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("未跳过该段");
    expect(screen.getByText(/当前：素材 1（3 秒）/)).toBeInTheDocument();

    // 点击重试当前段，触发重新播放且清除报错
    await userEvent.click(screen.getByRole("button", { name: "重试当前段" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(playSpy).toHaveBeenCalled();

    // 模拟自动播放被拒绝：展示明确提示
    playSpy.mockRejectedValueOnce(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
    await userEvent.click(screen.getByRole("button", { name: "暂停整版预览" }));
    await userEvent.click(screen.getByRole("button", { name: "播放整版预览" }));
    expect(await screen.findByText(/浏览器限制了自动播放/)).toBeInTheDocument();
  });

  it("原片查看模式显示「来源 2 · 6–12 秒」，退出后精确恢复原整版播放位置", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const job = makeB0EditJob();
    const timeline = buildEditTimeline(job.sources, job.decision!.items, job.decision!.order);
    const inspectCandidate: EditCandidate = {
      id: "v1-6000",
      slot: 1,
      startMs: 6000,
      endMs: 12_000,
      label: "水流近景",
      reason: "查看原片",
      kind: "scene",
      locked: false,
    };

    const onExit = vi.fn();
    const { rerender } = render(
      <EditProxyPlayer timeline={timeline} versionKey="v1" inspectRequest={null} onExitInspect={onExit} />,
    );

    // 先把整版位置拖到 18 秒
    fireEvent.change(screen.getByRole("slider", { name: "整版预览进度" }), { target: { value: "18000" } });
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:18 / 00:37");

    // 切入原片查看（来源 2 · 6–12 秒）
    const request: SourceInspectRequest = {
      candidate: inspectCandidate,
      source: job.sources[1]!,
      withContext: false,
      nonce: 1,
    };
    rerender(<EditProxyPlayer timeline={timeline} versionKey="v1" inspectRequest={request} onExitInspect={onExit} />);
    expect(screen.getByText(/原片查看 · 来源 2 · 6–12 秒/)).toBeInTheDocument();
    expect(screen.getByText(/当前播放器时长 6 秒/)).toBeInTheDocument();
    expect((screen.getByLabelText("播放原片区间") as HTMLVideoElement).currentTime).toBe(6);

    // 点击返回整版预览并切回 inspectRequest=null，验证回到 00:18
    await userEvent.click(screen.getByRole("button", { name: /返回整版预览（00:18）/ }));
    expect(onExit).toHaveBeenCalledOnce();
    rerender(<EditProxyPlayer timeline={timeline} versionKey="v1" inspectRequest={null} onExitInspect={onExit} />);
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:18 / 00:37");
  });
});

describe("E2 剪辑审阅工作台全流程（分组时间轴、上下文微调、删减恢复、核对抽屉与边界夹具）", () => {
  it("B0 首屏展示 55 秒→37 秒、3 个连续镜头可展开 7 段边界、无原始 ID 泄漏，调整/分割/恢复/核对抽屉全部生效", async () => {
    const job = makeB0EditJob();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [job] });
    const changeEdit = vi.spyOn(agentApi, "changeEdit").mockResolvedValue(job);

    render(
      <EditSuggestions
        conversation="conv-b0"
        revision="2"
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );

    // 首屏结构化事实，无原始 v2-10000 / v3-12000 泄漏，不宣称用户要求 120 秒
    expect(await screen.findByText("55 秒原片 → 37 秒预览")).toBeInTheDocument();
    expect(screen.getByText("自动 · 竖屏 9:16")).toBeInTheDocument();
    expect(screen.getByText("去掉了素材 3 的 15 秒，以及素材 4 最后 3 秒。")).toBeInTheDocument();
    expect(screen.getByText(/本版上限 · 最长 2 分钟/)).toBeInTheDocument();
    expect(screen.queryByText(/v2-10000|v3-12000/)).toBeNull();

    // 7 个候选合并为 3 个连续镜头（10 秒 / 15 秒 / 12 秒）
    expect(screen.getByText("共 3 个连续镜头（由 7 个选段合并）")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /播放第 1 镜，素材 1，10 秒/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /播放第 2 镜，素材 2，15 秒/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /播放第 3 镜，素材 4，12 秒/ })).toBeInTheDocument();

    // 展开 7 段边界再收起
    await userEvent.click(screen.getByRole("button", { name: "展开 7 段边界" }));
    expect(screen.getAllByRole("button", { name: /播放第 \d+ 段/ })).toHaveLength(7);
    await userEvent.click(screen.getByRole("button", { name: "收起为 3 个连续镜头" }));
    expect(screen.getByRole("button", { name: /播放第 1 镜/ })).toBeInTheDocument();

    // 上下文微调面板：键盘重排、锁定、分割（含 0.25s 守卫）
    await userEvent.click(screen.getByRole("button", { name: "调整片段" }));
    expect(screen.getByRole("button", { name: "来源 1 · 0–5 秒" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "镜头后移" }));
    expect(changeEdit).toHaveBeenCalledWith(
      "conv-b0",
      "edit-b0",
      expect.objectContaining({
        action: "revise",
        order: ["v1-0", "v1-5000", "v1-10000", "v0-0", "v0-5000", "v3-0", "v3-6000"],
      }),
    );

    // 播放头分割：低于 0.25 秒守卫禁用确认，合法秒数提交毫秒
    await userEvent.click(screen.getByRole("button", { name: "在播放头处分割" }));
    const secInput = screen.getByLabelText("原片秒数") as HTMLInputElement;
    fireEvent.change(secInput, { target: { value: "0.1" } });
    expect(screen.getByRole("button", { name: "确认分割" })).toBeDisabled();
    fireEvent.change(secInput, { target: { value: "2.5" } });
    expect(screen.getByRole("button", { name: "确认分割" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "确认分割" }));
    expect(changeEdit).toHaveBeenCalledWith(
      "conv-b0",
      "edit-b0",
      expect.objectContaining({ action: "split", candidateId: "v0-0", atMs: 2500 }),
    );

    // 查看删减并恢复素材 3 片段（原删减 18 秒）
    await userEvent.click(screen.getByRole("button", { name: "查看删减 · 18 秒" }));
    const removedRegion = screen.getByRole("region", { name: "已删减片段" });
    expect(within(removedRegion).queryByText(/v2-0|v2-10000|v3-12000/)).toBeNull();
    const restoreButtons = within(removedRegion).getAllByRole("button", { name: "恢复" });
    await userEvent.click(restoreButtons[0]!);
    expect(changeEdit).toHaveBeenCalledWith(
      "conv-b0",
      "edit-b0",
      expect.objectContaining({
        action: "revise",
        order: expect.arrayContaining(["v2-0"]),
      }),
    );

    // 确认剪辑收在「核对并剪辑」抽屉里，展开后才出现「确认剪辑 · 37 秒」
    expect(screen.queryByRole("button", { name: /确认剪辑/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "核对并剪辑" }));
    const confirmBtn = screen.getByRole("button", { name: "确认剪辑 · 37 秒" });
    expect(confirmBtn).toBeEnabled();
    await userEvent.click(confirmBtn);
    expect(changeEdit).toHaveBeenCalledWith(
      "conv-b0",
      "edit-b0",
      expect.objectContaining({
        action: "confirm",
        plan: job.decision!.plan,
        captions: [],
        subtitleMode: "soft",
      }),
    );
  });

  it("超过 12 段可连续导航，超过 24 物理段显示告警并阻止确认剪辑", async () => {
    const src = makeSource(0, 120_000, { name: "long.mp4" });
    // 14 个非相邻段 -> 全部可导航且可确认
    const items14: EditCandidate[] = Array.from({ length: 14 }, (_, i) => ({
      id: `v0-${i * 4000}`,
      slot: 0,
      startMs: i * 4000,
      endMs: i * 4000 + 2000,
      label: `镜头 ${i + 1}`,
      reason: "保留",
      kind: "scene",
      locked: false,
    }));
    const job14 = makeB0EditJob({
      id: "edit-14",
      sources: [src],
      decision: {
        revision: 1,
        plan: { artifactId: "p14", revisionId: "p14-v1" },
        order: items14.map(c => c.id),
        captions: [],
        semantic: false,
        durationMs: 28_000,
        summary: "保留 14 段",
        items: items14 as [EditCandidate, ...EditCandidate[]],
      },
    });
    const listSpy = vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [job14] });
    const view = render(
      <EditSuggestions conversation="c-14" revision="1" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );
    expect(await screen.findByText("共 14 个连续镜头")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /播放第 \d+ 镜/ })).toHaveLength(14);
    await userEvent.click(screen.getByRole("button", { name: "核对并剪辑" }));
    expect(screen.getByRole("button", { name: "确认剪辑 · 28 秒" })).toBeInTheDocument();
    view.unmount();

    // 25 个非相邻物理段 -> 告警并禁止出现「确认剪辑」
    const items25: EditCandidate[] = Array.from({ length: 25 }, (_, i) => ({
      id: `v0-${i * 4000}`,
      slot: 0,
      startMs: i * 4000,
      endMs: i * 4000 + 2000,
      label: `镜头 ${i + 1}`,
      reason: "保留",
      kind: "scene",
      locked: false,
    }));
    const job25 = makeB0EditJob({
      id: "edit-25",
      sources: [src],
      decision: {
        revision: 1,
        plan: { artifactId: "p25", revisionId: "p25-v1" },
        order: items25.map(c => c.id),
        captions: [],
        semantic: false,
        durationMs: 50_000,
        summary: "保留 25 段",
        items: items25 as [EditCandidate, ...EditCandidate[]],
      },
    });
    listSpy.mockResolvedValue({ items: [job25] });
    render(
      <EditSuggestions conversation="c-25" revision="1" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );
    expect(await screen.findByText(/25 个物理段（上限 24 段）/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "核对并剪辑" }));
    expect(screen.queryByRole("button", { name: /确认剪辑/ })).toBeNull();
  });

  it("支持无声原片、混横竖屏与同名素材边界，且摘要与实际选段矛盾时以结构化事实为准", async () => {
    const silentPortrait = makeSource(0, 8000, { name: "clip.mp4", width: 1080, height: 1920, hasAudio: false });
    const silentLandscape = makeSource(1, 4000, { name: "clip.mp4", width: 1920, height: 1080, hasAudio: false });
    const job = makeB0EditJob({
      id: "edit-edge",
      sources: [silentPortrait, silentLandscape],
      decision: {
        revision: 1,
        plan: { artifactId: "p-edge", revisionId: "p-edge-v1" },
        order: ["v0-0", "v1-0"],
        captions: [],
        semantic: false,
        canvas: "auto",
        durationMs: 10_000,
        // 故意与实际 order 矛盾：实际去掉了素材 1 后 2 秒，摘要却声称全部保留
        summary: "已全部保留所有原片，一秒未剪。",
        items: [
          { id: "v0-0", slot: 0, startMs: 0, endMs: 6000, label: "竖屏片段", reason: "保留", kind: "scene", locked: false },
          { id: "v0-6000", slot: 0, startMs: 6000, endMs: 8000, label: "竖屏结尾", reason: "晃动", kind: "scene", locked: false },
          { id: "v1-0", slot: 1, startMs: 0, endMs: 4000, label: "横屏片段", reason: "补充视角", kind: "scene", locked: false },
        ],
      },
    });
    vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [job] });

    render(
      <EditSuggestions conversation="c-edge" revision="1" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );

    expect(await screen.findByText("12 秒原片 → 10 秒预览")).toBeInTheDocument();
    // 竖屏占比 6s > 横屏 4s，自动画幅选竖屏 9:16
    expect(screen.getByText("自动 · 竖屏 9:16")).toBeInTheDocument();
    expect(screen.getAllByText(/无声原片/).length).toBeGreaterThan(0);
    // 结构化事实优先生效，矛盾摘要不展示
    expect(screen.getByText("去掉了素材 1 最后 2 秒。")).toBeInTheDocument();
    expect(screen.queryByText(/一秒未剪/)).toBeNull();
    // 同名素材通过素材 1 / 素材 2 明确区分，且接点显示「接点含无声段」
    expect(screen.getByRole("button", { name: /播放第 1 镜，素材 1，6 秒/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /播放第 2 镜，素材 2，4 秒/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /播放第 2 镜，素材 2，4 秒/ }));
    await userEvent.click(screen.getByRole("button", { name: "调整片段" }));
    expect(screen.getByText("看原片前后")).toBeInTheDocument();
    expect(screen.getByText("接点含无声段")).toBeInTheDocument();
  });

  it("口播保留整句移动、接点试听与目标/保全版对照", async () => {
    const job = makeB0EditJob({
      id: "edit-speech",
      mode: "speech",
      goal: "讲清结论和注意事项",
      targetMs: 4000,
      sources: [makeSource(0, 12_000, { name: "interview.mp4", hasAudio: true })],
      decision: {
        revision: 1,
        plan: { artifactId: "p-speech", revisionId: "p-speech-v1" },
        order: ["s0-0", "s0-6000"],
        captions: [],
        semantic: false,
        durationMs: 4000,
        summary: "保留两句关键口播。",
        variant: "target",
        complete: { order: ["s0-0", "s0-3000", "s0-6000"], durationMs: 6000 },
        coverage: [
          { requirement: "结论", state: "review", candidates: ["s0-0"] },
          { requirement: "注意事项", state: "omitted", candidates: ["s0-3000"] },
        ],
        items: [
          { id: "s0-0", slot: 0, startMs: 0, endMs: 2000, label: "结论是先试用。", reason: "保留结论", kind: "speech", locked: false },
          { id: "s0-3000", slot: 0, startMs: 3000, endMs: 5000, label: "注意先备份数据。", reason: "超预算暂未选", kind: "speech", locked: false },
          { id: "s0-6000", slot: 0, startMs: 6000, endMs: 8000, label: "最后记得保存。", reason: "补充提示", kind: "speech", locked: false },
        ],
      },
    });
    vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [job] });
    const changeEdit = vi.spyOn(agentApi, "changeEdit").mockResolvedValue(job);
    const audioPlay = vi.fn().mockResolvedValue(undefined);
    const audioPause = vi.fn();
    class FakeAudio {
      play = audioPlay;
      pause = audioPause;
      removeAttribute = vi.fn();
      load = vi.fn();
      onended: (() => void) | null = null;
      constructor(_src?: string) {}
    }
    vi.stubGlobal("Audio", FakeAudio);

    render(
      <EditSuggestions conversation="c-speech" revision="1" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );

    expect(await screen.findByText(/保全版保留全部核对事项的待听原句（6 秒）/)).toBeInTheDocument();
    // 跳至第 2 镜并展开上下文微调 -> 试听剪后接点 + 整句移到开头
    await userEvent.click(screen.getByRole("button", { name: /播放第 2 镜，素材 1，2 秒/ }));
    await userEvent.click(screen.getByRole("button", { name: "调整片段" }));
    await userEvent.click(screen.getByRole("button", { name: "试听剪后接点" }));
    expect(audioPlay).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "整句移到开头" }));
    expect(changeEdit).toHaveBeenCalledWith(
      "c-speech",
      "edit-speech",
      expect.objectContaining({ action: "revise", order: ["s0-6000", "s0-0"] }),
    );
    await userEvent.click(screen.getByText("比较两版与调整要求"));
    await waitFor(() => expect(screen.getByRole("button", { name: /选择保全版/ })).toBeInTheDocument());
  });

  it("实拍 37s（3 连续镜头）绝不误报「识音存疑」或混计已合并窗口/未选 S3；真实口播保留「识音存疑」、缺项提示与原片复核", async () => {
    // 1. S1–S4 37s 实拍，故意给全部 11 个窗口挂上 low_confidence：
    //    S1(0-10s 完整保留) 与 S2(0-15s 完整保留) 均无内部剪点；S3 未入选被排除；仅 S4(0-12s 截去尾 3s) 有 1 处真实裁切边界。
    const baseB0 = makeB0EditJob();
    const flaggedHighlights: EditJob = {
      ...baseB0,
      id: "edit-b0-flagged",
      decision: {
        ...baseB0.decision!,
        items: baseB0.decision!.items.map(item => ({
          ...item,
          reviewHint: "low_confidence" as const,
          risks: ["low_confidence" as const],
        })) as [EditCandidate, ...EditCandidate[]],
      },
    };
    const listSpy = vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [flaggedHighlights] });
    const view = render(
      <EditSuggestions conversation="c-hl-check" revision="2" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );
    expect(await screen.findByText("55 秒原片 → 37 秒预览")).toBeInTheDocument();
    expect(screen.queryByText(/识音存疑/)).toBeNull();
    expect(screen.queryByText(/建议核对\s*11\s*处/)).toBeNull();
    expect(screen.getByText("建议核对 1 处（剪点边界待复核）")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复核第 1 处" })).toBeInTheDocument();
    view.unmount();

    // 2. 真实口播模式：保留「识音存疑」、缺项提示与「回听第 1 处」原片复核
    const speechJob = makeB0EditJob({
      id: "edit-speech-asr",
      mode: "speech",
      goal: "讲清金额和结论",
      targetMs: 10_000,
      sources: [makeSource(0, 8000, { name: "speech.mp4", hasAudio: true })],
      decision: {
        revision: 1,
        plan: { artifactId: "p-asr", revisionId: "p-asr-v1" },
        order: ["s0-0"],
        captions: [],
        semantic: false,
        durationMs: 3000,
        summary: "保留结论，金额未定位。",
        coverage: [
          { requirement: "结论", state: "review", candidates: ["s0-0"] },
          { requirement: "最终金额", state: "missing", candidates: [] },
        ],
        items: [
          {
            id: "s0-0",
            slot: 0,
            startMs: 0,
            endMs: 3000,
            label: "结论先试行。",
            reason: "低置信度待回听",
            kind: "speech",
            locked: false,
            reviewHint: "low_confidence",
            risks: ["low_confidence"],
          },
        ],
      },
    });
    listSpy.mockResolvedValue({ items: [speechJob] });
    render(
      <EditSuggestions conversation="c-asr-check" revision="1" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );
    expect(await screen.findByText("建议核对 1 处，其中 1 处识音存疑")).toBeInTheDocument();
    expect(screen.getByText(/最终金额 · 未定位/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "回听第 1 处" })).toBeInTheDocument();
  });

  it("#52-B1/#54 原片查看中遭遇外部/聊天 revise 自动退出后，整版双槽位立即绑定新版本 src 绝不黑屏", async () => {
    const baseJob = makeB0EditJob({ id: "edit-b1" });
    const revisedJob: EditJob = {
      ...baseJob,
      revision: baseJob.revision + 1,
      decision: {
        ...baseJob.decision!,
        revision: baseJob.decision!.revision + 1,
        plan: { artifactId: "art-plan", revisionId: "rev-plan-3" },
        // 将素材 2 移到首位，验证自动退出原片查看后立即载入素材 2 代理视频
        order: ["v1-0", "v1-5000", "v1-10000", "v0-0", "v0-5000"],
        durationMs: 25_000,
      },
    };
    const listSpy = vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [baseJob] });

    const view = render(
      <EditSuggestions conversation="c-b1" revision="1" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );
    expect(await screen.findByText("55 秒原片 → 37 秒预览")).toBeInTheDocument();

    // 1. 打开「调整片段」并点击「听原片前后」进入原片查看模式
    await userEvent.click(screen.getByRole("button", { name: "调整片段" }));
    await userEvent.click(screen.getByRole("button", { name: "听原片前后" }));
    expect(await screen.findByRole("region", { name: "原片查看" })).toBeInTheDocument();

    // 2. 仍在原片查看模式中时，外部/聊天驱动 revise 推进选段版本与顺序
    listSpy.mockResolvedValue({ items: [revisedJob] });
    view.rerender(
      <EditSuggestions conversation="c-b1" revision="2" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );

    // 3. 自动退出原片查看模式，且无需手动点播放，活动整版预览 <video> 立即带有新首段（素材 2）非空 src
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "原片查看" })).toBeNull();
      const player = screen.getByLabelText("整版预览播放器") as HTMLVideoElement;
      expect(player.getAttribute("src")).toBe("/api/agent/v1/blobs/blob-preview-1/content");
    });
  });

  it("#47 预览播放器支持放大/收起切换，且长说明文案位于主操作栏之后不挤占首屏", async () => {
    const longSummary = "已按要求精简多余停顿并突出核心动作画面，".repeat(12);
    const job = makeB0EditJob({
      id: "edit-47",
      decision: {
        ...makeB0EditJob().decision!,
        summary: longSummary,
      },
    });
    vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [job] });

    const { container } = render(
      <EditSuggestions conversation="c-47" revision="1" artifacts={[]} revisions={{}} runs={[]} openArtifact={vi.fn()} openRun={vi.fn()} />,
    );
    expect(await screen.findByText("55 秒原片 → 37 秒预览")).toBeInTheDocument();

    // 放大 / 收起预览按钮可切换 data-expanded 状态
    const playerSection = container.querySelector(".edit-proxy-player") as HTMLElement;
    expect(playerSection).not.toHaveAttribute("data-expanded");
    const expandBtn = screen.getByRole("button", { name: "放大预览画面" });
    await userEvent.click(expandBtn);
    expect(playerSection).toHaveAttribute("data-expanded", "true");
    await userEvent.click(screen.getByRole("button", { name: "收起预览画面" }));
    expect(playerSection).not.toHaveAttribute("data-expanded");

    // 去掉的片段摘要始终在播放器之前，而次要说明/分析提示在主操作栏之后
    const removals = container.querySelector(".edit-hero-removals") as HTMLElement;
    const toolbar = container.querySelector(".edit-primary-toolbar") as HTMLElement;
    const secondaryNotes = container.querySelector(".edit-secondary-notes") as HTMLElement;
    expect(removals).not.toBeNull();
    expect(toolbar).not.toBeNull();
    expect(secondaryNotes).not.toBeNull();
    expect(removals.compareDocumentPosition(playerSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toolbar.compareDocumentPosition(secondaryNotes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
