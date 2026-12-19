import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubtitleTrackPanel } from "../src/client/agent/SubtitleTrackPanel.js";
import { WorkRunProgressStrip } from "../src/client/agent/WorkRunProgressStrip.js";
import { summarizeWorkStageStatus } from "../src/client/agent/work-workbench-model.js";
import type { ArtifactHead, ArtifactRevision, SubtitleCue, SubtitleCues, Work } from "../src/shared/agent/generated/contracts.js";

function make23Cues(prefix = "第"): SubtitleCue[] {
  return Array.from({ length: 23 }, (_, idx) => ({
    id: `cue-${idx + 1}`,
    startMs: idx * 1000,
    endMs: idx * 1000 + 800,
    text: `${prefix} ${idx + 1} 句测试字幕`,
  }));
}

function makeSubtitleRevision(revisionId: string, revisionNumber: number, cues: SubtitleCue[]): ArtifactRevision {
  return {
    artifactId: "art-sub-1",
    revisionId,
    revisionNumber,
    baseRevisionId: revisionNumber > 1 ? "rev-sub-1" : null,
    requestId: "req-1",
    runId: null,
    digest: `dig-${revisionId}`,
    createdAt: "2026-12-19T10:00:00.000Z",
    content: {
      format: "subtitles",
      source: { artifactId: "art-aud-1", revisionId: "rev-aud-1" },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: cues as SubtitleCues,
    },
  };
}

function makeWorkWithSubtitle(draftRevId: string, approved = false): Work {
  const source = {
    kind: "artifact_revision" as const,
    artifactId: "art-sub-1",
    revisionId: draftRevId,
    digest: `dig-${draftRevId}`,
  };
  return {
    id: "work-1",
    title: "导览字幕测试",
    revision: 2,
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:10.000Z",
    reviewGroups: [{
      id: "grp-sub",
      title: "字幕",
      revision: 1,
      nextIntent: null,
      items: [{
        id: "item-sub",
        label: "字幕 · 导览配音",
        role: "subtitle",
        required: false,
        draft: source,
        approved: approved ? source : null,
        finalizedSource: null,
        confirmationId: approved ? "conf-1" : null,
        approvedAt: approved ? "2026-12-19T10:01:00.000Z" : null,
      }],
    }],
  };
}

const SUB_HEAD: ArtifactHead = {
  id: "art-sub-1",
  title: "字幕 · 导览配音",
  kind: "script",
  workId: "work-1",
  revisionId: "rev-sub-1",
  revisionNumber: 1,
  updatedAt: "2026-12-19T10:00:10.000Z",
};

afterEach(() => {
  cleanup();
});

describe("C 项工作台：字幕就绪直出条数与「校对字幕」入口", () => {
  it("直接展示「字幕 v1 已生成，共 23 条。」与主按钮「校对字幕」，无常驻「收尾中」，不混同成片渲染", async () => {
    const rev1 = makeSubtitleRevision("rev-sub-1", 1, make23Cues());
    const work = makeWorkWithSubtitle("rev-sub-1", false);
    const revisions = { "art-sub-1:rev-sub-1": rev1 };

    const status = summarizeWorkStageStatus({
      work,
      runs: [],
      proposals: [],
      artifacts: [SUB_HEAD],
      revisions,
    });
    expect(status.hasRenderedFinal).toBe(false);
    expect(status.stepLabel).toBe("字幕 v1 已生成，共 23 条。");
    expect(status.readySubtitleTarget?.revisionNumber).toBe(1);
    expect(status.readySubtitleTarget?.cueCount).toBe(23);

    const onOpenReview = vi.fn();
    render(
      <WorkRunProgressStrip
        work={work}
        status={status}
        revisions={revisions}
        onOpenReview={onOpenReview}
        compact
      />,
    );
    expect(screen.getByText("字幕 v1 已生成，共 23 条。")).toBeInTheDocument();
    expect(screen.queryByText(/收尾中/)).toBeNull();
    const proofreadBtn = screen.getByRole("button", { name: "校对字幕" });
    await userEvent.click(proofreadBtn);
    expect(onOpenReview).toHaveBeenCalledWith({
      workId: "work-1",
      groupId: "grp-sub",
      itemId: "item-sub",
      artifactId: "art-sub-1",
      revisionId: "rev-sub-1",
      editSubtitle: true,
    });
  });

  it("SubtitleTrackPanel 展示实时版本与条数，点击「校对字幕」直接进入既有校对编辑，v2 保存后不被旧版覆盖", async () => {
    const rev1 = makeSubtitleRevision("rev-sub-1", 1, make23Cues());
    const buffers = new Map();
    const { rerender } = render(
      <SubtitleTrackPanel
        revision={rev1}
        track={rev1.content as Extract<ArtifactRevision["content"], { format: "subtitles" }>}
        editor={{ buffers, onSaved: vi.fn() }}
      />,
    );
    expect(screen.getByText(/字幕 v1 已生成，共 23 条。/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "校对字幕" }));
    expect(screen.getByRole("button", { name: "保存为新版本" })).toBeInTheDocument();

    // 切到用户新保存的 v2（24 条），展示实时 v2 与 24 条
    const cues24 = [...make23Cues(), { id: "cue-24", startMs: 23000, endMs: 23800, text: "人工新增第 24 句" }];
    const rev2 = makeSubtitleRevision("rev-sub-2", 2, cues24);
    const workV2 = makeWorkWithSubtitle("rev-sub-2", false);
    const statusV2 = summarizeWorkStageStatus({
      work: workV2,
      runs: [],
      proposals: [],
      artifacts: [{ ...SUB_HEAD, revisionId: "rev-sub-2", revisionNumber: 2 }],
      revisions: { "art-sub-1:rev-sub-1": rev1, "art-sub-1:rev-sub-2": rev2 },
    });
    expect(statusV2.stepLabel).toBe("字幕 v2 已生成，共 24 条。");
    expect(statusV2.readySubtitleTarget?.revisionId).toBe("rev-sub-2");
    expect(statusV2.readySubtitleTarget?.cueCount).toBe(24);

    rerender(
      <SubtitleTrackPanel
        key={rev2.revisionId}
        revision={rev2}
        track={rev2.content as Extract<ArtifactRevision["content"], { format: "subtitles" }>}
        editor={{ buffers, onSaved: vi.fn(), autoEdit: true }}
      />,
    );
    expect(screen.getByText(/字幕 v2 已生成，共 24 条。/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存为新版本" })).toBeInTheDocument();
  });

  it("仅在尚有具体进行中工具时展示正在做什么，不编造「收尾中」", () => {
    const rev1 = makeSubtitleRevision("rev-sub-1", 1, make23Cues());
    const work = makeWorkWithSubtitle("rev-sub-1", false);
    const revisions = { "art-sub-1:rev-sub-1": rev1 };

    const runningConcrete = summarizeWorkStageStatus({
      work,
      runs: [],
      proposals: [],
      artifacts: [SUB_HEAD],
      revisions,
      activeRequestId: "req-active",
      activeWorkId: "work-1",
      requestProgress: {
        requestId: "req-active",
        sequence: 2,
        phase: "tool_running",
        label: "渲染本地成片",
        updatedAt: "2026-12-19T10:00:20.000Z",
        workId: "work-1",
        steps: [],
      },
    });
    expect(runningConcrete.stepLabel).toBe("正在渲染本地成片");
    expect(runningConcrete.stepLabel).not.toMatch(/收尾中/);

    const completedTool = summarizeWorkStageStatus({
      work,
      runs: [],
      proposals: [],
      artifacts: [SUB_HEAD],
      revisions,
      activeRequestId: "req-active",
      activeWorkId: "work-1",
      requestProgress: {
        requestId: "req-active",
        sequence: 3,
        phase: "tool_completed",
        label: "识别音轨并生成字幕",
        updatedAt: "2026-12-19T10:00:25.000Z",
        workId: "work-1",
        steps: [],
      },
    });
    expect(completedTool.stepLabel).toBe("字幕 v1 已生成，共 23 条。");
    expect(completedTool.stepLabel).not.toMatch(/收尾中/);
  });
});
