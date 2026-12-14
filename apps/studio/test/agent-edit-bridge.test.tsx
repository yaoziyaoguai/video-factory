import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditReviewStage, EditSummaryList } from "../src/client/agent/EditSuggestions.js";
import type { EditSession } from "../src/client/agent/useEditSession.js";
import {
  buildEditTimeline,
  collectSameSourceJumpCuts,
  formatFramingPresetLabel,
  projectFramingTransform,
  resolveActiveEditAssembly,
} from "../src/shared/agent/edit-presentation.js";
import { FRAMING_PRESETS } from "../src/shared/agent/edit-assembly.js";
import type { EditCandidate, EditJob, EditSource, FramingPreset } from "../src/shared/agent/generated/contracts.js";

const now = "2026-12-14T00:30:00Z";
const digest = "b".repeat(64);

function makeSource(index: number, durationMs: number, overrides: Partial<EditSource> = {}): EditSource {
  return {
    ref: { artifactId: `src-br-${index}`, revisionId: `src-br-${index}-v1` },
    name: `scene_take_${index + 1}.mp4`,
    blobId: `blob-raw-br-${index}`,
    previewBlobId: `blob-preview-br-${index}`,
    digest,
    durationMs,
    width: 720,
    height: 1280,
    hasAudio: true,
    ...overrides,
  };
}

function makeSession(job: EditJob, submitCommand = vi.fn().mockResolvedValue(job)): EditSession {
  return {
    conversationId: "conv-bridge-1",
    jobs: [job],
    loading: false,
    listError: "",
    activeTarget: {
      conversationId: "conv-bridge-1",
      workId: job.workId,
      jobId: job.id,
      decisionRevision: null,
    },
    activeJob: job,
    activeDecision: job.decision ?? null,
    viewingHistorical: false,
    readingVersion: false,
    versionError: "",
    busyJobId: null,
    commandErrorByJob: {},
    commandErrorCodeByJob: {},
    statusLabel: "",
    taskEntries: [],
    refresh: vi.fn(),
    openJob: vi.fn(),
    closeJob: vi.fn(),
    selectDecisionRevision: vi.fn().mockResolvedValue(undefined),
    submitCommand,
    clearCommandError: vi.fn(),
  };
}

function markAllMediaReady(container: HTMLElement) {
  for (const el of Array.from(container.querySelectorAll("video, audio"))) {
    Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  }
}

function countUnmutedMedia(container: HTMLElement): number {
  const media = Array.from(container.querySelectorAll("video, audio")) as HTMLMediaElement[];
  return media.filter(el => !el.muted).length;
}

describe("实拍联合精选声画桥接预演链（L-cut / 反应覆盖 / 受控近景 / 片尾留白 / 手调退回）", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("L-cut 反应提前切镜 + 受控近景 + 片尾留白：总长按编译后更新，切前切后同源画面同槽连续不倒退、绝不双音，播放头分割精确反算源时刻", async () => {
    const user = userEvent.setup();
    const sources: [EditSource, ...EditSource[]] = [
      makeSource(0, 10_000),
      makeSource(1, 9000),
    ];
    // v0-0: 0–9.5s 对白；v1-0: 0–6.0s（前导无词 1.2s，受控近景 tight_upper）；v1-6000: 6.0–8.0s 片尾留白（postDialogueExit）
    // L-cut leadMs=800ms：原始累加 9.5+6.0+2.0=17.5s -> 编译总长 17.5-0.8 = 16.7s（16700ms）
    const items: [EditCandidate, ...EditCandidate[]] = [
      {
        id: "v0-0",
        slot: 0,
        startMs: 0,
        endMs: 9500,
        frameMs: 4750,
        quality: 92,
        label: "镜头 1",
        reason: "问句交代完整",
        kind: "scene",
        audioState: "speech",
        dialogue: "钥匙我已经放在老地方了。",
        craftSignals: { speechTailMs: 250, tailMotion: "gentle" },
        locked: false,
      },
      {
        id: "v1-0",
        slot: 1,
        startMs: 0,
        endMs: 6000,
        frameMs: 3000,
        quality: 93,
        label: "镜头 2",
        reason: "抬头反应后接话",
        kind: "scene",
        audioState: "speech",
        dialogue: "明白了，我这就过去取。",
        craftSignals: { speechLeadInMs: 1200, headMotion: "gentle" },
        locked: false,
      },
      {
        id: "v1-6000",
        slot: 1,
        startMs: 6000,
        endMs: 8000,
        frameMs: 7000,
        quality: 88,
        label: "镜头 3",
        reason: "说完转身收尾留白",
        kind: "scene",
        audioState: "ambient",
        craftSignals: { postDialogueExit: true, tailMotion: "gentle" },
        locked: false,
      },
    ];
    const job: EditJob = {
      id: "edit-lcut-1",
      workId: "work-lcut-1",
      revision: 3,
      mode: "highlights",
      goal: "同场戏连贯短剧",
      targetMs: 120_000,
      state: "ready",
      stage: "等待确认选段",
      createdAt: now,
      updatedAt: now,
      sources,
      decision: {
        revision: 2,
        plan: { artifactId: "plan-lcut", revisionId: "plan-lcut-v2" },
        order: ["v0-0", "v1-0", "v1-6000"],
        captions: [],
        semantic: true,
        semanticScope: "visual_and_dialogue",
        asrStatus: "ready",
        canvas: "portrait",
        durationMs: 16_700,
        summary: "已结合画面与对白精选，保留收尾动作留白。已自动优化1 处声画提前切镜、1 处近景构图。",
        asrNote: "已完成本地对白识别（仅保存在本地），其中部分片段识音存疑，请回听核对。",
        items,
        assembly: {
          lCuts: [{ fromId: "v0-0", toId: "v1-0", leadMs: 800 }],
          framings: [{ candidateId: "v1-0", preset: "tight_upper" }],
        },
      },
    };

    const session = makeSession(job);
    const { container } = render(
      <>
        <EditSummaryList
          session={session}
          works={[]}
          artifacts={[]}
          revisions={{}}
          runs={[]}
          onOpenJob={vi.fn()}
          onPlayFinished={vi.fn()}
          onOpenRun={vi.fn()}
        />
        <EditReviewStage
          session={session}
          job={job}
          artifacts={[]}
          revisions={{}}
          runs={[]}
          openArtifact={vi.fn()}
          openRun={vi.fn()}
        />
      </>,
    );
    markAllMediaReady(container);

    // 1. 摘要卡、首屏概览、简洁反馈与确认抽屉全部按编译后 16.7 秒展示，不暴露内部术语、不上下重复，且澄清仅发识音文字未发原音。
    expect(screen.getByText(/这版 16\.7 秒/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预览这版 · 16.7 秒" })).toBeInTheDocument();
    expect(screen.getByText("19 秒原片 → 16.7 秒预览")).toBeInTheDocument();
    expect(screen.getByText("接话提前切到听者，保留原声并收紧近景 · 衔接缩短 0.8 秒 · 手调后恢复原切点")).toBeInTheDocument();
    expect(screen.queryByText(/已自动优化/)).toBeNull();
    expect(screen.queryByText(/仅保存在本地/)).toBeNull();
    expect(screen.getByText("已按授权发送范围内识音文字（未发原音），其中部分片段识音存疑，请回听核对。")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /核对并剪辑/ }));
    expect(screen.getByText(/预计成片 16\.7 秒/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认剪辑 · 16.7 秒" })).toBeInTheDocument();

    // 2. 顺序播放：0 -> 8.7s 进入 L-cut 桥接（画面提前切入素材 2 反应 + tight_upper 近景，原声继续播素材 1 尾音 8.7–9.5s，仅单路放音）。
    await user.click(screen.getByRole("button", { name: "播放整版预览" }));
    let activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(activeVideo.getAttribute("src")).toContain("blob-preview-br-0");
    expect(activeVideo.muted).toBe(false);
    expect(countUnmutedMedia(container)).toBe(1);

    activeVideo.currentTime = 8.7;
    fireEvent.timeUpdate(activeVideo);
    markAllMediaReady(container);

    const bridgeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    const carrierVideo = container.querySelector("video[data-audio-carrier='true']") as HTMLVideoElement;
    expect(bridgeVideo).not.toBe(activeVideo);
    expect(bridgeVideo.getAttribute("src")).toContain("blob-preview-br-1");
    expect(bridgeVideo.currentTime).toBeCloseTo(0, 2);
    expect(bridgeVideo.muted).toBe(true);
    expect(bridgeVideo.style.transform).toBe("scale(1.3)");
    expect(bridgeVideo.style.transformOrigin).toBe("50% 20%");
    expect(carrierVideo).toBe(activeVideo);
    expect(carrierVideo.muted).toBe(false);
    expect(countUnmutedMedia(container)).toBe(1);
    const playerRegion = screen.getByRole("region", { name: "整版连续代理预览" });
    expect(within(playerRegion).getByText(/画面 素材 2 · 原声 素材 1.*近景（偏上）/)).toBeInTheDocument();

    // 3. 桥接结束跨入素材 2 正片（0.82s >= 0.8s - 25ms）：同一 <video> 节点不断画继续，currentTime 不倒退回 0.8s，尾音槽立即静音，新槽放音。
    bridgeVideo.currentTime = 0.82;
    fireEvent.timeUpdate(bridgeVideo);
    const mainBodyVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(mainBodyVideo).toBe(bridgeVideo);
    expect(mainBodyVideo.currentTime).toBeCloseTo(0.82, 3);
    expect(mainBodyVideo.muted).toBe(false);
    expect(carrierVideo.muted).toBe(true);
    expect(countUnmutedMedia(container)).toBe(1);

    // 4. 顺畅播入片尾留白段（6.0–8.0s，正常构图无放大）直至 16.7s 结束。
    markAllMediaReady(container);
    mainBodyVideo.currentTime = 6.0;
    fireEvent.timeUpdate(mainBodyVideo);
    const tailExitVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(tailExitVideo).toBe(bridgeVideo);
    expect(tailExitVideo.style.transform).toBe("");
    expect(countUnmutedMedia(container)).toBe(1);

    // 5. 拖动进度条直接落入 L-cut 桥接区（outputMs = 9100ms -> 素材 2 画面 0.4s 静音 + 素材 1 独立音轨 9.1s 放音），以及落入素材 2 正片（11500ms -> 原片 2.8s）精准分割反算。
    const scrubber = screen.getByRole("slider", { name: "整版预览进度" });
    fireEvent.change(scrubber, { target: { value: "9100" } });
    activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    const splitAudio = screen.getByTestId("edit-split-audio") as HTMLAudioElement;
    expect(activeVideo.getAttribute("src")).toContain("blob-preview-br-1");
    expect(activeVideo.currentTime).toBeCloseTo(0.4, 2);
    expect(activeVideo.muted).toBe(true);
    expect(splitAudio.getAttribute("src")).toContain("blob-preview-br-0");
    expect(splitAudio.currentTime).toBeCloseTo(9.1, 2);
    expect(splitAudio.muted).toBe(false);
    expect(countUnmutedMedia(container)).toBe(1);

    // 拖至成片 11500ms（v1-0 剩余段起点 9500ms + 2000ms -> 真实源时刻 800ms + 2000ms = 2800ms = 2.8 秒）
    fireEvent.change(scrubber, { target: { value: "11500" } });
    await user.click(screen.getByRole("button", { name: /调整片段/ }));
    await user.click(screen.getByRole("button", { name: /在播放头处分割/ }));
    expect(screen.getByRole("spinbutton", { name: "原片秒数" })).toHaveValue(2.8);
  });

  it("短尾对白被下镜无词反应覆盖（cover）后自动消除该处跳切提示、保留真实未修正跳切，支持原片查看往返、手调退回、历史只读与非联合零回归", async () => {
    const user = userEvent.setup();
    const sources: [EditSource, ...EditSource[]] = [
      makeSource(0, 10_000),
      makeSource(1, 15_000),
      makeSource(2, 6000),
    ];
    // 素材 1（slot 0）：保留 0–2s 与 4–10s -> 真实未修正同源跳切（成片 00:02，略过 2–4 秒）
    // 素材 2（slot 1）：保留 0–9.5s，删 9.5–13.75s，保留短尾句 13.75–15s（1.25s）
    // 素材 3（slot 2）：0–6s（前导无词 1.8s），用 cover 覆盖素材 2 短尾句画面（并配 tight_center 近景）
    // 编译总长：(2 + 6) + 9.5 + 1.25 + (6 - 1.25) = 23.5s（23500ms）
    const items: [EditCandidate, ...EditCandidate[]] = [
      { id: "v0-0", slot: 0, startMs: 0, endMs: 2000, frameMs: 1000, quality: 88, label: "镜头 1A", reason: "起手", kind: "scene", locked: false },
      { id: "v0-2000", slot: 0, startMs: 2000, endMs: 4000, frameMs: 3000, quality: 50, label: "镜头 1 中段", reason: "停顿", kind: "scene", locked: false },
      { id: "v0-4000", slot: 0, startMs: 4000, endMs: 10_000, frameMs: 7000, quality: 90, label: "镜头 1B", reason: "推进", kind: "scene", reviewHint: "repeat", locked: false },
      { id: "v1-0", slot: 1, startMs: 0, endMs: 9500, frameMs: 4750, quality: 92, label: "镜头 2 问句", reason: "发问", kind: "scene", audioState: "speech", dialogue: "那件东西放哪了？", locked: false },
      { id: "v1-9500", slot: 1, startMs: 9500, endMs: 13_750, frameMs: 11_600, quality: 70, label: "镜头 2 拿道具", reason: "无词动作", kind: "scene", audioState: "ambient", locked: false },
      { id: "v1-13750", slot: 1, startMs: 13_750, endMs: 15_000, frameMs: 14_350, quality: 90, label: "镜头 2 短尾句", reason: "短尾回应", kind: "scene", audioState: "speech", dialogue: "我过去看一眼。", locked: false },
      { id: "v2-0", slot: 2, startMs: 0, endMs: 6000, frameMs: 3000, quality: 93, label: "镜头 3 反应接话", reason: "点头后回答", kind: "scene", audioState: "speech", dialogue: "好，我在这等你。", craftSignals: { speechLeadInMs: 1800, headMotion: "gentle" }, locked: false },
    ];
    const coveredJob: EditJob = {
      id: "edit-cover-1",
      workId: "work-cover-1",
      revision: 3,
      mode: "highlights",
      goal: "保留问答，消除拿道具跳切",
      targetMs: 120_000,
      state: "ready",
      stage: "等待确认选段",
      createdAt: now,
      updatedAt: now,
      sources,
      decision: {
        revision: 2,
        plan: { artifactId: "plan-cover", revisionId: "plan-cover-v2" },
        order: ["v0-0", "v0-4000", "v1-0", "v1-13750", "v2-0"],
        captions: [],
        semantic: true,
        semanticScope: "visual_and_dialogue",
        asrStatus: "ready",
        canvas: "portrait",
        durationMs: 23_500,
        summary: "已用下一镜反应画面覆盖短尾跳切。",
        items,
        assembly: {
          covers: [{ targetId: "v1-13750", coverId: "v2-0", framing: "tight_center" }],
        },
      },
    };

    const submitCommand = vi.fn().mockResolvedValue(null);
    const { container, rerender } = render(
      <EditReviewStage
        session={makeSession(coveredJob, submitCommand)}
        job={coveredJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    markAllMediaReady(container);

    // 1. 素材 2 的 9.5–13.75s 短尾跳切已被素材 3 前导画面覆盖，故不报该处画面跳切；素材 1 未修正的 2–4s 跳切继续如实显示；31 - 6.25(删减) - 1.25(衔接缩短) = 23.5s 差值清晰对齐。
    expect(screen.getByText("31 秒原片 → 23.5 秒预览")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看删减 · 6.25 秒" })).toBeInTheDocument();
    expect(screen.getByText("短句切到听者反应，保留原声并收紧近景 · 衔接缩短 1.25 秒 · 手调后恢复原切点")).toBeInTheDocument();
    const jumpGroup = screen.getByRole("group", { name: "同源跳切衔接核对" });
    const jumpBtns = within(jumpGroup).getAllByRole("button");
    expect(jumpBtns).toHaveLength(1);
    expect(jumpBtns[0]).toHaveTextContent("看跳切 · 00:02");
    expect(jumpBtns[0]).toHaveTextContent("素材 1 略过 2–4 秒");

    // 2. 定位并播放至被覆盖的短尾对白区间（成片 18.0s，即 17.5s 覆盖起点后 0.5s）：画面播素材 3 的 0.5s（静音 + tight_center），音轨播素材 2 的 14.25s。
    await user.click(screen.getByRole("button", { name: "播放整版预览" }));
    const scrubber = screen.getByRole("slider", { name: "整版预览进度" });
    fireEvent.change(scrubber, { target: { value: "18000" } });
    let activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    let splitAudio = screen.getByTestId("edit-split-audio") as HTMLAudioElement;
    expect(activeVideo.getAttribute("src")).toContain("blob-preview-br-2");
    expect(activeVideo.currentTime).toBeCloseTo(0.5, 2);
    expect(activeVideo.muted).toBe(true);
    expect(activeVideo.style.transform).toBe("scale(1.25)");
    expect(activeVideo.style.transformOrigin).toBe("50% 50%");
    expect(splitAudio.getAttribute("src")).toContain("blob-preview-br-1");
    expect(splitAudio.currentTime).toBeCloseTo(14.25, 2);
    expect(splitAudio.muted).toBe(false);
    expect(countUnmutedMedia(container)).toBe(1);

    // 3. 原片查看往返：进入原片查看时全部代理与分轨静音，退出后准确恢复到 18.0s 覆盖点。
    await user.click(screen.getByRole("button", { name: "复核第 1 处" }));
    expect(screen.getByRole("region", { name: "原片查看" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /返回整版预览/ }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "原片查看" })).toBeNull());
    activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    Object.defineProperty(activeVideo, "readyState", { configurable: true, value: 1 });
    fireEvent.loadedMetadata(activeVideo);
    splitAudio = screen.getByTestId("edit-split-audio") as HTMLAudioElement;
    Object.defineProperty(splitAudio, "readyState", { configurable: true, value: 1 });
    fireEvent.loadedMetadata(splitAudio);
    expect(activeVideo.getAttribute("src")).toContain("blob-preview-br-2");
    expect(activeVideo.currentTime).toBeCloseTo(0.5, 2);
    expect(splitAudio.currentTime).toBeCloseTo(14.25, 2);
    expect(countUnmutedMedia(container)).toBe(0); // 返回后暂停态零放音

    // 4. 手工改选/分割后（semantic=false）自动失效回退原 1:1 时长（24.75s），原本被遮盖的素材 2 跳切重新显露。
    const manualEditedJob: EditJob = {
      ...coveredJob,
      revision: 4,
      decision: {
        ...coveredJob.decision!,
        revision: 3,
        semantic: false,
        durationMs: 24_750,
        summary: "已按你的改选更新，保留原声。",
      },
    };
    rerender(
      <EditReviewStage
        session={makeSession(manualEditedJob, submitCommand)}
        job={manualEditedJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByText("31 秒原片 → 24.75 秒预览")).toBeInTheDocument();
    expect(screen.queryByText(/衔接缩短/)).toBeNull();
    const afterManualJumps = within(screen.getByRole("group", { name: "同源跳切衔接核对" })).getAllByRole("button");
    expect(afterManualJumps).toHaveLength(2);
    expect(afterManualJumps[1]).toHaveTextContent("看跳切 · 00:17.5");
    expect(afterManualJumps[1]).toHaveTextContent("素材 2 略过 9.5–13.75 秒");

    // 5. 只读查看历史 v2：恢复展示 v2 的 23.5 秒编译视图且不触发任何写入。
    const historicalV2Session: EditSession = {
      ...makeSession(manualEditedJob, submitCommand),
      activeDecision: coveredJob.decision!,
      viewingHistorical: true,
    };
    rerender(
      <EditReviewStage
        session={historicalV2Session}
        job={manualEditedJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByText(/正在查看历史方案 v2（只读 · 23\.5 秒）/)).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "同源跳切衔接核对" })).getAllByRole("button")).toHaveLength(1);
    expect(submitCommand).not.toHaveBeenCalled();

    // 6. 仅画面（visual_only）、口播（speech）、锁定段与无 assembly 旧版严格不启用声画桥接，零回归。
    expect(resolveActiveEditAssembly("highlights", { ...coveredJob.decision!, semanticScope: "visual_only" })).toBeUndefined();
    expect(resolveActiveEditAssembly("speech", coveredJob.decision)).toBeUndefined();
    const lockedItems = items.map(c => (c.id === "v2-0" ? { ...c, locked: true } : c));
    const lockedTl = buildEditTimeline(sources, lockedItems, coveredJob.decision!.order, {
      assembly: coveredJob.decision!.assembly,
      canvas: { width: 720, height: 1280 },
    });
    expect(lockedTl.totalDurationMs).toBe(24_750);
    expect(lockedTl.appliedAssembly).toBeUndefined();
    expect(collectSameSourceJumpCuts("highlights", lockedTl)).toHaveLength(2);
  });

  it("tight_left / tight_right 侧向近景横纵锚点投影与成片 FFmpeg 裁切严格一致、竖屏等比画框不漂移，且全范围联合精选授权简洁说明含语音边界与动作强度", async () => {
    const user = userEvent.setup();
    // 1. 核对全部 4 档 FRAMING_PRESETS 文案与 1080×1920 竖屏 FFmpeg crop 窗口归一化投影误差 < 1px。
    expect(formatFramingPresetLabel("tight_upper")).toBe("近景（偏上）");
    expect(formatFramingPresetLabel("tight_center")).toBe("近景（居中）");
    expect(formatFramingPresetLabel("tight_left")).toBe("近景（偏左）");
    expect(formatFramingPresetLabel("tight_right")).toBe("近景（偏右）");

    const width = 1080;
    const height = 1920;
    for (const preset of ["tight_upper", "tight_center", "tight_left", "tight_right"] as FramingPreset[]) {
      const spec = FRAMING_PRESETS[preset];
      const projected = projectFramingTransform(preset)!;
      const frameW = Math.round((width * spec.scale) / 2) * 2;
      const frameH = Math.round((height * spec.scale) / 2) * 2;
      const cropX = Math.min(frameW - width, Math.max(0, Math.round(((frameW - width) * spec.anchorX) / 2) * 2));
      const cropY = Math.min(frameH - height, Math.max(0, Math.round(((frameH - height) * spec.anchorY) / 2) * 2));
      expect(Math.abs(projected.visibleX[0] * frameW - cropX)).toBeLessThanOrEqual(1.01);
      expect(Math.abs(projected.visibleX[1] * frameW - (cropX + width))).toBeLessThanOrEqual(1.01);
      expect(Math.abs(projected.visibleY[0] * frameH - cropY)).toBeLessThanOrEqual(1.01);
      expect(Math.abs(projected.visibleY[1] * frameH - (cropY + height))).toBeLessThanOrEqual(1.01);
    }

    // 2. 渲染竖屏（1080×1920）tight_left -> tight_right 双镜：验证 .edit-player-frame 保持 9:16 等比画框且 transformOrigin 分别为 10% 20% 与 90% 20%。
    const sources: [EditSource, ...EditSource[]] = [
      makeSource(0, 5000, { width: 1080, height: 1920 }),
      makeSource(1, 5000, { width: 1080, height: 1920 }),
    ];
    const items: [EditCandidate, ...EditCandidate[]] = [
      { id: "v0-0", slot: 0, startMs: 0, endMs: 4000, frameMs: 2000, quality: 92, label: "镜头 1", reason: "左侧角色发问", kind: "scene", audioState: "speech", dialogue: "你确定是今晚出发吗？", locked: false },
      { id: "v1-0", slot: 1, startMs: 0, endMs: 4000, frameMs: 2000, quality: 93, label: "镜头 2", reason: "右侧角色回答", kind: "scene", audioState: "speech", dialogue: "确定，车已经停在楼下了。", locked: false },
    ];
    const sideJob: EditJob = {
      id: "edit-side-1",
      workId: "work-side-1",
      revision: 2,
      mode: "highlights",
      goal: "双人对话竖屏短剧",
      targetMs: 120_000,
      state: "ready",
      stage: "等待确认选段",
      createdAt: now,
      updatedAt: now,
      model: {
        providerId: "vision-provider",
        modelId: "vision-pro",
        configurationRevisionId: "cfg-side-1",
        connectionId: "conn-side-1",
      },
      sources,
      decision: {
        revision: 1,
        plan: { artifactId: "plan-side", revisionId: "plan-side-v1" },
        order: ["v0-0", "v1-0"],
        captions: [],
        semantic: true,
        semanticScope: "visual_and_dialogue",
        asrStatus: "ready",
        canvas: "portrait",
        durationMs: 8000,
        summary: "已应用侧向受控近景突出单侧说话人。",
        items,
        assembly: {
          framings: [
            { candidateId: "v0-0", preset: "tight_left" },
            { candidateId: "v1-0", preset: "tight_right" },
          ],
        },
      },
    };

    const { container, rerender } = render(
      <EditReviewStage
        session={makeSession(sideJob)}
        job={sideJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    markAllMediaReady(container);

    const playerRegion = screen.getByRole("region", { name: "整版连续代理预览" });
    const frameBox = container.querySelector(".edit-player-frame") as HTMLElement;
    expect(frameBox).toHaveAttribute("data-sized", "true");
    expect(frameBox.style.getPropertyValue("--edit-frame-ratio")).toBe("0.5625");

    let activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(playerRegion).toHaveAttribute("data-framing", "tight_left");
    expect(activeVideo.style.transform).toBe("scale(1.85)");
    expect(activeVideo.style.transformOrigin).toBe("10% 20%");
    expect(within(playerRegion).getByText(/近景（偏左）/)).toBeInTheDocument();

    const scrubber = screen.getByRole("slider", { name: "整版预览进度" });
    fireEvent.change(scrubber, { target: { value: "4500" } });
    activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(playerRegion).toHaveAttribute("data-framing", "tight_right");
    expect(activeVideo.style.transform).toBe("scale(1.85)");
    expect(activeVideo.style.transformOrigin).toBe("90% 20%");
    expect(within(playerRegion).getByText(/近景（偏右）/)).toBeInTheDocument();

    // 3. 联合精选授权原有说明：仅画面模式不宣称发送语音边界与动作强度；切到全范围「画面+对白」后简洁说明包含语音边界与动作强度，且不新增按钮或复选框。
    const consent = container.querySelector("details.edit-consent") as HTMLDetailsElement;
    consent.open = true;
    expect(consent).not.toHaveTextContent("含语音边界与动作强度");
    expect(within(consent).getAllByRole("button")).toHaveLength(1);
    expect(within(consent).getAllByRole("checkbox")).toHaveLength(1);

    await user.click(within(consent).getByRole("radio", { name: /画面缩略图 \+ 本范围对白文字/ }));
    expect(consent).toHaveTextContent("时码（含语音边界与动作强度）");
    expect(consent).toHaveTextContent("时间位置（含语音边界与动作强度）");
    expect(within(consent).getAllByRole("button")).toHaveLength(1);
    expect(within(consent).getAllByRole("checkbox")).toHaveLength(1);

    // 局部范围（>66 项分页 range）不启用整版声画修饰，不宣称外发语音边界与动作强度。
    const manyItems = Array.from({ length: 70 }, (_, idx) => ({
      ...items[0]!,
      id: `v0-${idx * 50}`,
      startMs: idx * 50,
      endMs: idx * 50 + 50,
      dialogue: `台词 ${idx + 1}`,
    })) as [EditCandidate, ...EditCandidate[]];
    const partialJob: EditJob = {
      ...sideJob,
      revision: 3,
      decision: {
        ...sideJob.decision!,
        revision: 2,
        semantic: false,
        items: manyItems,
        order: [manyItems[0]!.id],
        durationMs: 50,
      },
    };
    rerender(
      <EditReviewStage
        session={makeSession(partialJob)}
        job={partialJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    const partialConsent = container.querySelector("details.edit-consent") as HTMLDetailsElement;
    partialConsent.open = true;
    await user.click(within(partialConsent).getByRole("radio", { name: /画面缩略图 \+ 本范围对白文字/ }));
    expect(partialConsent).not.toHaveTextContent("含语音边界与动作强度");
  });

  it("回归复现：① 暂停拖进桥接 +100ms 再播与桥接内暂停续播均有声；② 下一镜慢网未就绪时双端暂停、到齐后同刻启动且取消过期回调；③ L-cut 拆分镜头前后移与拖拽改序正常提交", async () => {
    const user = userEvent.setup();
    const playCalls: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this);
      return Promise.resolve();
    });

    // 原片 1 全长 16.0s（保留 0–13.5s，13.5–16.0s 已删减），L-cut leadMs=800ms（桥接 12.7–13.5s）；原片 2 保留 0–6.0s + 6.0–8.0s
    const sources: [EditSource, ...EditSource[]] = [
      makeSource(0, 16_000),
      makeSource(1, 9000),
    ];
    const items: [EditCandidate, ...EditCandidate[]] = [
      {
        id: "v0-0",
        slot: 0,
        startMs: 0,
        endMs: 13_500,
        frameMs: 6500,
        quality: 92,
        label: "镜头 1",
        reason: "发问",
        kind: "scene",
        audioState: "speech",
        dialogue: "钥匙放在门口地垫下面了。",
        craftSignals: { speechTailMs: 200, tailMotion: "gentle" },
        locked: false,
      },
      {
        id: "v1-0",
        slot: 1,
        startMs: 0,
        endMs: 6000,
        frameMs: 3000,
        quality: 93,
        label: "镜头 2",
        reason: "反应接话",
        kind: "scene",
        audioState: "speech",
        dialogue: "好，我马上过去取。",
        craftSignals: { speechLeadInMs: 1200, headMotion: "gentle" },
        locked: false,
      },
      {
        id: "v1-6000",
        slot: 1,
        startMs: 6000,
        endMs: 8000,
        frameMs: 7000,
        quality: 88,
        label: "镜头 3",
        reason: "转身收尾",
        kind: "scene",
        audioState: "ambient",
        craftSignals: { postDialogueExit: true, tailMotion: "gentle" },
        locked: false,
      },
    ];
    const job: EditJob = {
      id: "edit-audit-fix",
      workId: "work-audit-fix",
      revision: 3,
      mode: "highlights",
      goal: "连贯对话短剧",
      targetMs: 120_000,
      state: "ready",
      stage: "等待确认选段",
      createdAt: now,
      updatedAt: now,
      sources,
      decision: {
        revision: 2,
        plan: { artifactId: "plan-audit", revisionId: "plan-audit-v2" },
        order: ["v0-0", "v1-0", "v1-6000"],
        captions: [],
        semantic: true,
        semanticScope: "visual_and_dialogue",
        asrStatus: "ready",
        canvas: "portrait",
        durationMs: 20_700,
        summary: "已结合画面与对白精选。",
        items,
        assembly: {
          lCuts: [{ fromId: "v0-0", toId: "v1-0", leadMs: 800 }],
        },
      },
    };

    const submitCommand = vi.fn().mockResolvedValue(null);
    const { container } = render(
      <EditReviewStage
        session={makeSession(job, submitCommand)}
        job={job}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    markAllMediaReady(container);

    const scrubber = screen.getByRole("slider", { name: "整版预览进度" });
    const splitAudio = screen.getByTestId("edit-split-audio") as HTMLAudioElement;

    // ① 暂停态拖入 L-cut 桥接 +100ms（12700 + 100 = 12800ms）后点击播放：画面 0.1s 静音 + 原声 12.8s 放音，绝不无声；桥接中再暂停再恢复同样有声。
    fireEvent.change(scrubber, { target: { value: "12800" } });
    expect(countUnmutedMedia(container)).toBe(0);
    playCalls.length = 0;

    await user.click(screen.getByRole("button", { name: "播放整版预览" }));
    let activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(activeVideo.getAttribute("src")).toContain("blob-preview-br-1");
    expect(activeVideo.currentTime).toBeCloseTo(0.1, 2);
    expect(activeVideo.muted).toBe(true);
    expect(splitAudio.getAttribute("src")).toContain("blob-preview-br-0");
    expect(splitAudio.currentTime).toBeCloseTo(12.8, 2);
    expect(splitAudio.muted).toBe(false);
    expect(playCalls).toContain(activeVideo);
    expect(playCalls).toContain(splitAudio);
    expect(countUnmutedMedia(container)).toBe(1);

    await user.click(screen.getByRole("button", { name: "暂停整版预览" }));
    expect(countUnmutedMedia(container)).toBe(0);
    await user.click(screen.getByRole("button", { name: "播放整版预览" }));
    expect(splitAudio.muted).toBe(false);
    expect(countUnmutedMedia(container)).toBe(1);

    // ② 模拟慢网：从开头播放素材 1，但备用槽（下一镜素材 2）请求延迟 2.82s（readyState = 0 未就绪）。
    fireEvent.change(scrubber, { target: { value: "0" } });
    markAllMediaReady(container);
    const standbyBeforeCut = container.querySelector("video.edit-deck-standby") as HTMLVideoElement;
    Object.defineProperty(standbyBeforeCut, "readyState", { configurable: true, value: 0 });
    Object.defineProperty(splitAudio, "readyState", { configurable: true, value: 4 });

    activeVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    playCalls.length = 0;
    // 素材 1 到达 12.70s L-cut 切点：因下一镜未就绪，前槽立即在 12.70s 暂停并静音（绝不漏播到 13.50–15.03s），且 splitAudio 等待画面就绪暂不起播。
    activeVideo.currentTime = 12.7;
    fireEvent.timeUpdate(activeVideo);

    expect(activeVideo.muted).toBe(true);
    const waitingVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(waitingVideo).toBe(standbyBeforeCut);
    expect(waitingVideo.muted).toBe(true);
    expect(splitAudio.muted).toBe(true);
    expect(playCalls).toHaveLength(0);
    expect(countUnmutedMedia(container)).toBe(0);

    // 即使在等待期间收到 loadedmetadata（readyState = 1）且处于 seeking = true，仍保持双端同步暂停等待。
    Object.defineProperty(waitingVideo, "readyState", { configurable: true, value: 1 });
    Object.defineProperty(waitingVideo, "seeking", { configurable: true, value: true });
    fireEvent.loadedMetadata(waitingVideo);
    expect(playCalls).toHaveLength(0);
    expect(countUnmutedMedia(container)).toBe(0);

    // 寻址完成但首帧尚未缓冲够（readyState = 1, seeking = false + seeked）：仍不允许提前单边偷跑。
    Object.defineProperty(waitingVideo, "seeking", { configurable: true, value: false });
    fireEvent.seeked(waitingVideo);
    expect(playCalls).toHaveLength(0);
    expect(countUnmutedMedia(container)).toBe(0);

    // 2.82s 后下一镜首帧数据到达（readyState = 3 + loadeddata/canplay）：反应画面（0.0s 静音）与桥接原声（12.7s 放音）同一时刻同步启动并实际播出，绝不跳过！
    Object.defineProperty(waitingVideo, "readyState", { configurable: true, value: 3 });
    fireEvent.loadedData(waitingVideo);
    expect(waitingVideo.currentTime).toBeCloseTo(0, 2);
    expect(waitingVideo.muted).toBe(true);
    expect(splitAudio.currentTime).toBeCloseTo(12.7, 2);
    expect(splitAudio.muted).toBe(false);
    expect(playCalls).toEqual([waitingVideo, splitAudio]);
    expect(countUnmutedMedia(container)).toBe(1);

    // 反应画面实际播完 0.0 -> 0.8s 后无缝跨入素材 2 正片对白（0.8s+），同一 <video> 节点不断画继续放音。
    waitingVideo.currentTime = 0.81;
    fireEvent.timeUpdate(waitingVideo);
    expect(container.querySelector("video.edit-deck-active")).toBe(waitingVideo);
    expect(waitingVideo.muted).toBe(false);
    expect(splitAudio.muted).toBe(true);
    expect(countUnmutedMedia(container)).toBe(1);

    // 慢网等待期间若用户手动暂停（或跳播切段），迟到的 canplay 过期回调已被移除，绝不幽灵起播。
    Object.defineProperty(waitingVideo, "readyState", { configurable: true, value: 0 });
    fireEvent.change(scrubber, { target: { value: "12900" } });
    playCalls.length = 0;
    await user.click(screen.getByRole("button", { name: "暂停整版预览" }));
    Object.defineProperty(waitingVideo, "readyState", { configurable: true, value: 4 });
    fireEvent.canPlay(waitingVideo);
    expect(playCalls).toHaveLength(0);
    expect(countUnmutedMedia(container)).toBe(0);

    // ③ L-cut 拆分出的相邻镜头（Group 0: v0-0 主体, Group 1: v0-0 桥接, Group 2: v1-0+v1-6000）前移/后移与拖拽改序均真实生效。
    await user.click(screen.getByRole("button", { name: /播放第 1 镜，素材 1/ }));
    await user.click(screen.getByRole("button", { name: /调整片段/ }));
    expect(screen.getByRole("button", { name: "镜头前移" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "镜头后移" }));
    expect(submitCommand).toHaveBeenLastCalledWith(job, expect.objectContaining({
      action: "revise",
      order: ["v1-0", "v1-6000", "v0-0"],
    }));

    submitCommand.mockClear();
    await user.click(screen.getByRole("button", { name: /播放第 3 镜，素材 2/ }));
    expect(screen.getByRole("button", { name: "镜头后移" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "镜头前移" }));
    expect(submitCommand).toHaveBeenLastCalledWith(job, expect.objectContaining({
      action: "revise",
      order: ["v1-0", "v1-6000", "v0-0"],
    }));

    submitCommand.mockClear();
    const shotStrip = screen.getByRole("group", { name: "按成片顺序回放选段" });
    const chips = within(shotStrip).getAllByRole("button");
    expect(chips).toHaveLength(3);
    fireEvent.dragStart(chips[2]!);
    fireEvent.dragOver(chips[1]!);
    fireEvent.drop(chips[1]!);
    expect(submitCommand).toHaveBeenLastCalledWith(job, expect.objectContaining({
      action: "revise",
      order: ["v1-0", "v1-6000", "v0-0"],
    }));
  });

  it("Cover 反应覆盖下镜请求延迟 2.82s：进入覆盖点时立即停住双端等待，下镜就绪后完整播出反应画面与被覆盖短句原声，绝不跳过反应镜头", async () => {
    const user = userEvent.setup();
    const playCalls: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this);
      return Promise.resolve();
    });

    const sources: [EditSource, ...EditSource[]] = [
      makeSource(0, 15_000),
      makeSource(1, 6000),
    ];
    // 素材 1：保留 0–9.5s，删 9.5–13.75s，保留短尾句 13.75–15.0s（1.25s）；素材 2：0–6.0s（前导无词 1.8s）覆盖短尾句画面
    const items: [EditCandidate, ...EditCandidate[]] = [
      { id: "v0-0", slot: 0, startMs: 0, endMs: 9500, frameMs: 4750, quality: 92, label: "镜头 1 问句", reason: "发问", kind: "scene", audioState: "speech", dialogue: "东西准备好了吗？", locked: false },
      { id: "v0-9500", slot: 0, startMs: 9500, endMs: 13_750, frameMs: 11_600, quality: 70, label: "镜头 1 中段动作", reason: "无词动作", kind: "scene", audioState: "ambient", locked: false },
      { id: "v0-13750", slot: 0, startMs: 13_750, endMs: 15_000, frameMs: 14_350, quality: 90, label: "镜头 1 短尾句", reason: "补充说明", kind: "scene", audioState: "speech", dialogue: "我先进去看看。", locked: false },
      { id: "v1-0", slot: 1, startMs: 0, endMs: 6000, frameMs: 3000, quality: 93, label: "镜头 2 反应接话", reason: "点头后接话", kind: "scene", audioState: "speech", dialogue: "行，我在门口接应你。", craftSignals: { speechLeadInMs: 1800, headMotion: "gentle" }, locked: false },
    ];
    const coverDelayJob: EditJob = {
      id: "edit-cover-delay",
      workId: "work-cover-delay",
      revision: 2,
      mode: "highlights",
      goal: "紧凑问答",
      targetMs: 120_000,
      state: "ready",
      stage: "等待确认选段",
      createdAt: now,
      updatedAt: now,
      sources,
      decision: {
        revision: 1,
        plan: { artifactId: "plan-cover-delay", revisionId: "plan-cover-delay-v1" },
        order: ["v0-0", "v0-13750", "v1-0"],
        captions: [],
        semantic: true,
        semanticScope: "visual_and_dialogue",
        asrStatus: "ready",
        canvas: "portrait",
        durationMs: 15_500,
        summary: "已用下镜反应覆盖短句跳切。",
        items,
        assembly: {
          covers: [{ targetId: "v0-13750", coverId: "v1-0", framing: "tight_upper" }],
        },
      },
    };

    const { container } = render(
      <EditReviewStage
        session={makeSession(coverDelayJob)}
        job={coverDelayJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );

    const videos = Array.from(container.querySelectorAll("video")) as [HTMLVideoElement, HTMLVideoElement];
    const splitAudio = screen.getByTestId("edit-split-audio") as HTMLAudioElement;
    // 素材 1 已就绪（readyState = 4），但下一镜素材 2（deck1）模拟 2.82s 慢网请求尚未返回（readyState = 0）。
    Object.defineProperty(videos[0], "readyState", { configurable: true, value: 4 });
    Object.defineProperty(videos[1], "readyState", { configurable: true, value: 0 });
    Object.defineProperty(splitAudio, "readyState", { configurable: true, value: 4 });

    await user.click(screen.getByRole("button", { name: "播放整版预览" }));
    const firstVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(firstVideo.getAttribute("src")).toContain("blob-preview-br-0");

    // 播放到达 9.50s Cover 切点：下镜未就绪，前镜立即在 9.50s 停音（不漏播 9.5–13.75s 已删段），splitAudio 定位到 13.75s 但暂停等待下镜画面。
    playCalls.length = 0;
    firstVideo.currentTime = 9.5;
    fireEvent.timeUpdate(firstVideo);

    const coverVideo = container.querySelector("video.edit-deck-active") as HTMLVideoElement;
    expect(coverVideo.getAttribute("src")).toContain("blob-preview-br-1");
    expect(firstVideo.muted).toBe(true);
    expect(coverVideo.muted).toBe(true);
    expect(splitAudio.currentTime).toBeCloseTo(13.75, 2);
    expect(splitAudio.muted).toBe(true);
    expect(playCalls).toHaveLength(0);
    expect(countUnmutedMedia(container)).toBe(0);
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:09 / 00:16");

    // 下镜先到达 loadedmetadata（readyState = 1），尚无首帧（readyState < 2）：继续等待，绝不跳过 9.5–10.75s 的 1.25s 反应镜头！
    Object.defineProperty(coverVideo, "readyState", { configurable: true, value: 1 });
    fireEvent.loadedMetadata(coverVideo);
    expect(playCalls).toHaveLength(0);
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:09 / 00:16");

    // 2.82s 后下镜首帧就绪（readyState = 2 + loadeddata）：反应画面从 0.00s 起播（静音 + tight_upper），短尾句原声从 13.75s 同步放音！
    Object.defineProperty(coverVideo, "readyState", { configurable: true, value: 2 });
    Object.defineProperty(coverVideo, "seeking", { configurable: true, value: false });
    fireEvent.loadedData(coverVideo);
    expect(coverVideo.currentTime).toBeCloseTo(0, 2);
    expect(coverVideo.muted).toBe(true);
    expect(coverVideo.style.transformOrigin).toBe("50% 20%");
    expect(splitAudio.currentTime).toBeCloseTo(13.75, 2);
    expect(splitAudio.muted).toBe(false);
    expect(playCalls).toEqual([coverVideo, splitAudio]);
    expect(countUnmutedMedia(container)).toBe(1);

    // 反应镜头真实播放经过 0.6s（成片 10.1s），再到达 1.25s（成片 10.75s）无缝切入下镜自身对白（同一 <video> 不断画继续）。
    coverVideo.currentTime = 0.6;
    fireEvent.timeUpdate(coverVideo);
    expect(screen.getByLabelText("当前整版播放进度")).toHaveTextContent("00:10 / 00:16");
    expect(countUnmutedMedia(container)).toBe(1);

    coverVideo.currentTime = 1.25;
    fireEvent.timeUpdate(coverVideo);
    expect(container.querySelector("video.edit-deck-active")).toBe(coverVideo);
    expect(coverVideo.muted).toBe(false);
    expect(splitAudio.muted).toBe(true);
    expect(countUnmutedMedia(container)).toBe(1);
  });
});
