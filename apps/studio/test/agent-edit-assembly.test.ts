import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { sceneChoices } from "../src/server/agent/edit-analysis.js";
import { judgeSelection, reconcileCraftSummary, wantsForbidEndingHold, wantsKeepDialoguePauses } from "../src/server/agent/edit-judgment.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { AgentError } from "../src/server/agent/errors.js";
import { EventHub } from "../src/server/agent/event-log.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import {
  compileEditPlan,
  compiledPhysicalSegmentCount,
  editOrderIntegrityIssue,
  FRAMING_PRESETS,
  framingAllowedForSource,
  hasSafeHeadLeadIn,
  summarizeEditAssembly,
} from "../src/shared/agent/edit-assembly.js";
import type { EditAssembly, EditCandidate, EditJob, EditSource } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

let root = "";

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "frame-edit-assembly-"));
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

function makeSource(slot: number, opts?: Partial<EditSource>): EditSource {
  return {
    ref: { artifactId: `art-${slot}`, revisionId: `rev-${slot}` },
    name: `clip-${slot}.mp4`,
    blobId: `blob-${slot}`,
    previewBlobId: `blob-${slot}`,
    digest: String(slot + 1).repeat(64).slice(0, 64),
    durationMs: 15_000,
    hasAudio: true,
    width: 720,
    height: 1280,
    ...opts,
  };
}

function makeCandidate(
  overrides: Omit<Partial<EditCandidate>, "dialogue"> & Pick<EditCandidate, "id" | "slot" | "startMs" | "endMs"> & { dialogue?: string | undefined },
): EditCandidate {
  const { dialogue, ...rest } = overrides;
  const effectiveDialogue = "dialogue" in overrides ? dialogue : "这是一句测试台词。";
  return {
    kind: "scene",
    label: `镜头 ${overrides.id}`,
    reason: "曝光正常，本地检出对白",
    quality: 80,
    audioState: "speech",
    frameMs: Math.floor((overrides.startMs + overrides.endMs) / 2),
    locked: false,
    ...rest,
    ...(effectiveDialogue !== undefined ? { dialogue: effectiveDialogue } : {}),
  };
}

function makeJob(sources: EditSource[], goal: string, targetMs = 60_000, sourceGoal?: string): EditJob {
  return {
    id: "edit-assembly-fixture",
    workId: "work-assembly-fixture",
    sources: sources as EditJob["sources"],
    goal,
    ...(sourceGoal ? { sourceGoal } : {}),
    mode: "highlights",
    targetMs,
    state: "queued",
    revision: 1,
    stage: "分析中",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
  };
}

async function makeClip(
  name: string,
  durationSec: number,
  videoFilter: string,
  audioFilter: string | null,
  dims: { width: number; height: number } = { width: 720, height: 1280 },
): Promise<{ file: string; source: EditSource }> {
  const file = path.join(root, `${name}.mp4`);
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", videoFilter];
  if (audioFilter !== null) {
    args.push("-f", "lavfi", "-i", audioFilter, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac");
  } else {
    args.push("-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  }
  args.push(file);
  await run("ffmpeg", args);
  return {
    file,
    source: {
      ref: { artifactId: `art-${name}`, revisionId: `rev-${name}` },
      name: `${name}.mp4`,
      blobId: `blob-${name}`,
      previewBlobId: `blob-${name}`,
      digest: "b".repeat(64),
      durationMs: Math.round(durationSec * 1000),
      hasAudio: audioFilter !== null,
      width: dims.width,
      height: dims.height,
    },
  };
}

describe("共享编译层（edit-assembly）：L-cut、紧贴 Cover、四档近景与全量安全反例", () => {
  test("L-cut 与紧贴同源跳切 Cover 精确编译声画区间、连续标记、总时长与物理段计数", () => {
    const sources = [makeSource(0), makeSource(1), makeSource(2)];
    const items: EditCandidate[] = [
      makeCandidate({
        id: "a1", slot: 0, startMs: 0, endMs: 6000,
        craftSignals: { speechLeadInMs: 100, speechTailMs: 200, tailMotion: "active" },
      }),
      makeCandidate({
        id: "b1", slot: 1, startMs: 0, endMs: 5000,
        craftSignals: { speechLeadInMs: 1200, speechTailMs: 150, headMotion: "active" },
      }),
      // 同源前跳（跳过 b 5000..9000）后的短追问，开头带 490ms 静默
      makeCandidate({
        id: "b2", slot: 1, startMs: 9000, endMs: 10250,
        craftSignals: { speechLeadInMs: 490, speechTailMs: 100 },
      }),
      makeCandidate({
        id: "c1", slot: 2, startMs: 0, endMs: 6000,
        craftSignals: { speechLeadInMs: 1320, speechTailMs: 200, headMotion: "active" },
      }),
    ];
    const assembly: EditAssembly = {
      lCuts: [{ fromId: "a1", toId: "b1", leadMs: 750 }],
      covers: [{ targetId: "b2", coverId: "c1", framing: "tight_right", trimStartMs: 450, coverOffsetMs: 500 }],
      framings: [{ candidateId: "a1", preset: "tight_left" }],
    };

    const plan = compileEditPlan(sources, items, ["a1", "b1", "b2", "c1"], assembly, { width: 720, height: 1280 });
    assert.equal(plan.segments.length, 5);
    assert.equal(compiledPhysicalSegmentCount(plan.segments), 5);
    // 校验 L-cut：a1 拆为主段 5250ms + 桥接段 750ms（音频继续 a1，画面取 b1 头部 0..750），b1 从 750 续播
    const [aMain, aBridge, bRest, b2Cover, cRest] = plan.segments;
    assert.equal(aMain!.durationMs, 5250);
    assert.equal(aMain!.framing, "tight_left");
    assert.equal(aBridge!.craftKind, "l_cut");
    assert.equal(aBridge!.audioSlot, 0);
    assert.equal(aBridge!.audioStartMs, 5250);
    assert.equal(aBridge!.audioEndMs, 6000);
    assert.equal(aBridge!.videoSlot, 1);
    assert.equal(aBridge!.videoStartMs, 0);
    assert.equal(aBridge!.videoEndMs, 750);
    assert.equal(aBridge!.audioContinuesFromPrev, true);
    assert.equal(bRest!.videoSlot, 1);
    assert.equal(bRest!.videoStartMs, 750);
    assert.equal(bRest!.audioStartMs, 750);
    assert.equal(bRest!.videoContinuesFromPrev, true);
    assert.equal(bRest!.durationMs, 4250);

    // 校验紧贴 Cover：b2 压去 450ms 首空白（音频 9450..10250，长 800ms），画面落于 c1 [500..1300]，c1 从 1300 续播
    assert.equal(b2Cover!.craftKind, "cover");
    assert.equal(b2Cover!.audioSlot, 1);
    assert.equal(b2Cover!.audioStartMs, 9450);
    assert.equal(b2Cover!.audioEndMs, 10250);
    assert.equal(b2Cover!.videoSlot, 2);
    assert.equal(b2Cover!.videoStartMs, 500);
    assert.equal(b2Cover!.videoEndMs, 1300);
    assert.equal(b2Cover!.framing, "tight_right");
    assert.equal(b2Cover!.durationMs, 800);
    assert.equal(cRest!.audioSlot, 2);
    assert.equal(cRest!.audioStartMs, 1300);
    assert.equal(cRest!.videoStartMs, 1300);
    assert.equal(cRest!.durationMs, 4700);
    // 覆盖带 tight_right，下镜普通构图 -> 刻意构图切换，不标 videoContinuesFromPrev
    assert.equal(cRest!.videoContinuesFromPrev, undefined);

    // 总时长精确 = 5250 + 750 + 4250 + 800 + 4700 = 15750（原始 18250 扣 750 L-cut - 1250 cover - 500 offset）
    assert.equal(plan.totalDurationMs, 15_750);
    assert.deepEqual(plan.appliedAssembly, assembly);

    // 旧版无 assembly：完全沿用原区间，总时长等于原片和
    const legacy = compileEditPlan(sources, items, ["a1", "b1", "b2", "c1"]);
    assert.equal(legacy.totalDurationMs, 18_250);
    assert.equal(legacy.appliedAssembly, undefined);
    assert.equal(legacy.segments.length, 4);
  });

  test("安全反例：hasSafeHeadLeadIn 严禁放行未核实/环境/空状态，拦截非跳切 Cover、覆盖链、硬锁、越界构图与重复/缺失 order", () => {
    // 1) hasSafeHeadLeadIn 反例：无 craftSignals.speechLeadInMs 时，仅明确无音轨或 silent 且无对白放行
    const audioSrc = makeSource(0, { hasAudio: true });
    const silentSrc = makeSource(1, { hasAudio: false });
    const base = { id: "x", slot: 0, startMs: 0, endMs: 4000, kind: "scene" as const, label: "镜头", reason: "测试", locked: false };
    assert.equal(hasSafeHeadLeadIn({ ...base }, audioSrc, 500), false);
    assert.equal(hasSafeHeadLeadIn({ ...base, audioState: "ambient" }, audioSrc, 500), false);
    assert.equal(hasSafeHeadLeadIn({ ...base, audioState: "speech" }, audioSrc, 500), false);
    assert.equal(hasSafeHeadLeadIn({ ...base, audioState: "speech_unverified" }, audioSrc, 500), false);
    assert.equal(hasSafeHeadLeadIn({ ...base, audioState: "speech_unverified", dialogue: "有字" }, audioSrc, 500), false);
    assert.equal(hasSafeHeadLeadIn({ ...base, audioState: "silent", dialogue: "误留字" }, audioSrc, 500), false);
    assert.equal(hasSafeHeadLeadIn({ ...base, audioState: "silent" }, audioSrc, 500), true);
    assert.equal(hasSafeHeadLeadIn({ ...base }, silentSrc, 500), true);

    // 2) 非同源前跳的短对白拒绝 Cover；相邻覆盖链（即使乱序传入）拒绝争用同一窗口；硬锁拒绝修饰
    const sources = [makeSource(0), makeSource(1), makeSource(2)];
    const items = [
      makeCandidate({ id: "s0", slot: 0, startMs: 0, endMs: 4000, craftSignals: { speechLeadInMs: 100 } }),
      // 跨源短句（不是同源前跳）
      makeCandidate({ id: "s1", slot: 1, startMs: 0, endMs: 1200, craftSignals: { speechLeadInMs: 200 } }),
      // 同源前跳短句（slot 1: 0..1200 -> 5000..6200）
      makeCandidate({ id: "s1j", slot: 1, startMs: 5000, endMs: 6200, craftSignals: { speechLeadInMs: 300 } }),
      makeCandidate({ id: "s2", slot: 2, startMs: 0, endMs: 5000, craftSignals: { speechLeadInMs: 1500 } }),
      // 锁定段
      makeCandidate({ id: "sLock", slot: 0, startMs: 5000, endMs: 9000, locked: true, craftSignals: { speechLeadInMs: 1500 } }),
    ];
    const plan = compileEditPlan(sources, items, ["s0", "s1", "s1j", "s2", "sLock"], {
      covers: [
        { targetId: "s1", coverId: "s1j" }, // 非同源前跳且同源，应拒
        { targetId: "s1j", coverId: "s2" }, // 合法同源前跳覆盖
      ],
      lCuts: [
        { fromId: "s2", toId: "sLock", leadMs: 750 }, // toId 硬锁，应拒
        { fromId: "s1", toId: "s1j", leadMs: 600 }, // 同源且 s1j 为 cover target，应拒
      ],
      framings: [{ candidateId: "sLock", preset: "tight_upper" }], // 硬锁，应拒
    }, { width: 720, height: 1280 });
    assert.equal(plan.appliedAssembly?.covers?.length, 1);
    assert.equal(plan.appliedAssembly?.covers?.[0]?.targetId, "s1j");
    assert.equal(plan.appliedAssembly?.lCuts, undefined);
    assert.equal(plan.appliedAssembly?.framings, undefined);

    // 3) 四档近景分辨率/画幅保护、contain_pad 零黑边几何校验与侧向数量/防反复切限制
    assert.deepEqual(FRAMING_PRESETS.tight_left, { scale: 1.85, anchorX: 0.10, anchorY: 0.20 });
    assert.deepEqual(FRAMING_PRESETS.tight_right, { scale: 1.85, anchorX: 0.90, anchorY: 0.20 });
    const canvas9x16 = { width: 720, height: 1280 };
    // 720x1280 正例：四档近景全允许（等比缩放无补边）
    const src720x1280 = makeSource(0, { width: 720, height: 1280 });
    assert.equal(framingAllowedForSource(src720x1280, canvas9x16, "tight_upper"), true);
    assert.equal(framingAllowedForSource(src720x1280, canvas9x16, "tight_center"), true);
    assert.equal(framingAllowedForSource(src720x1280, canvas9x16, "tight_left"), true);
    assert.equal(framingAllowedForSource(src720x1280, canvas9x16, "tight_right"), true);
    assert.equal(framingAllowedForSource(makeSource(0, { width: 540, height: 960 }), canvas9x16, "tight_left"), false);
    assert.equal(framingAllowedForSource(makeSource(0, { width: 1280, height: 720 }), { width: 1280, height: 720 }, "tight_left"), false);
    assert.equal(framingAllowedForSource(makeSource(0, { width: 1280, height: 720 }), { width: 1280, height: 720 }, "tight_upper"), true);
    assert.equal(framingAllowedForSource(src720x1280, { width: 1280, height: 720 }, "tight_upper"), false);

    // 窄长竖屏反例（9:19.5 = 720x1560，|ln|=0.198<=0.25）：contain_pad 两侧有 120px 补边，
    // tight_left/tight_right 锚点 0.1/0.9 会裁入约 58px 黑边，必须拒绝；居中 tight_upper/tight_center 落在有效区内可放行
    const narrowTall = makeSource(0, { width: 720, height: 1560 });
    assert.equal(framingAllowedForSource(narrowTall, canvas9x16, "tight_left"), false);
    assert.equal(framingAllowedForSource(narrowTall, canvas9x16, "tight_right"), false);
    assert.equal(framingAllowedForSource(narrowTall, canvas9x16, "tight_upper"), true);
    assert.equal(framingAllowedForSource(narrowTall, canvas9x16, "tight_center"), true);
    // 更窄竖屏（720x1620，|ln|=0.236<=0.25）：1.25x 后有效宽度仅 710 < 720，连 tight_center 也必须拒绝
    assert.equal(framingAllowedForSource(makeSource(0, { width: 720, height: 1620 }), canvas9x16, "tight_center"), false);
    // 较宽竖屏反例（720x1100，|ln|=0.151<=0.25）：上下补边 117px，tight_upper 锚点 0.20 (cropY=76) 会裁入顶部黑边，必须拒绝
    assert.equal(framingAllowedForSource(makeSource(0, { width: 720, height: 1100 }), canvas9x16, "tight_upper"), false);
    // 720x1020（|ln|=0.227<=0.25）：上下补边 241px，tight_left/tight_right (anchorY=0.20, cropY=218) 也会裁入顶部黑边，必须拒绝
    assert.equal(framingAllowedForSource(makeSource(0, { width: 720, height: 1020 }), canvas9x16, "tight_left"), false);

    // 编译层端到端回归：窄长源的自动近景被静默退回原构图，720x1280 源的侧向近景正常保留
    const mixedGeoPlan = compileEditPlan(
      [narrowTall, makeSource(1, { width: 720, height: 1280 })],
      [
        makeCandidate({ id: "g0", slot: 0, startMs: 0, endMs: 3000 }),
        makeCandidate({ id: "g1", slot: 1, startMs: 0, endMs: 3000 }),
      ],
      ["g0", "g1"],
      {
        framings: [
          { candidateId: "g0", preset: "tight_left" },
          { candidateId: "g1", preset: "tight_right" },
        ],
      },
      canvas9x16,
    );
    assert.equal(mixedGeoPlan.segments[0]?.framing, undefined);
    assert.equal(mixedGeoPlan.segments[1]?.framing, "tight_right");
    assert.deepEqual(mixedGeoPlan.appliedAssembly?.framings, [{ candidateId: "g1", preset: "tight_right" }]);

    // 同源禁止左右反复切 + 侧向最多 2 处
    const sideItems = [
      makeCandidate({ id: "p0", slot: 0, startMs: 0, endMs: 3000 }),
      makeCandidate({ id: "p1", slot: 0, startMs: 3000, endMs: 6000 }),
      makeCandidate({ id: "p2", slot: 1, startMs: 0, endMs: 3000 }),
      makeCandidate({ id: "p3", slot: 2, startMs: 0, endMs: 3000 }),
    ];
    const sidePlan = compileEditPlan(sources, sideItems, ["p0", "p1", "p2", "p3"], {
      framings: [
        { candidateId: "p0", preset: "tight_left" },
        { candidateId: "p1", preset: "tight_right" }, // 同源左右反复切 -> 拒
        { candidateId: "p2", preset: "tight_right" }, // 第 2 处侧向 -> 放行
        { candidateId: "p3", preset: "tight_left" },  // 第 3 处侧向 -> 超 2 处上限拒
      ],
    }, { width: 720, height: 1280 });
    assert.deepEqual(sidePlan.appliedAssembly?.framings, [
      { candidateId: "p0", preset: "tight_left" },
      { candidateId: "p2", preset: "tight_right" },
    ]);

    // 4) 紧贴 Cover 越界反例（缺任一侧 speechLeadInMs / trim>600 / 压后<600 / slack>200）全部拒绝
    const tightBad = compileEditPlan(sources, [
      makeCandidate({ id: "t0", slot: 0, startMs: 0, endMs: 4000 }),
      makeCandidate({ id: "t1", slot: 0, startMs: 7000, endMs: 8000, craftSignals: { speechLeadInMs: 500 } }), // 1000ms
      makeCandidate({ id: "t2", slot: 1, startMs: 0, endMs: 5000, craftSignals: { speechLeadInMs: 1300 } }),
    ], ["t0", "t1", "t2"], {
      covers: [{ targetId: "t1", coverId: "t2", trimStartMs: 450, coverOffsetMs: 450 }], // 压后仅 550ms < 600ms -> 拒
    }, { width: 720, height: 1280 });
    assert.equal(tightBad.appliedAssembly, undefined);

    // 5) 重复/缺失 order id：compileEditPlan 不静默去重且禁用 assembly；editOrderIntegrityIssue 显式报错
    const dupPlan = compileEditPlan(sources, sideItems, ["p0", "p0"], {
      framings: [{ candidateId: "p0", preset: "tight_upper" }],
    }, { width: 720, height: 1280 });
    assert.equal(dupPlan.segments.length, 2);
    assert.equal(dupPlan.appliedAssembly, undefined);
    assert.match(editOrderIntegrityIssue(sources, sideItems, ["p0", "p0"]) ?? "", /重复/);
    assert.match(editOrderIntegrityIssue(sources, sideItems, ["p0", "missing-id"]) ?? "", /不存在/);

    // 6) 超 24 物理段自动退回修饰保证 <= 24
    const manySources = [makeSource(0, { durationMs: 90_000 }), makeSource(1, { durationMs: 90_000 })];
    const manyItems: EditCandidate[] = [];
    const manyOrder: string[] = [];
    for (let i = 0; i < 24; i++) {
      const slot = i % 2;
      const start = Math.floor(i / 2) * 3000;
      const c = makeCandidate({
        id: `m${i}`, slot, startMs: start, endMs: start + 2500,
        craftSignals: { speechLeadInMs: 1000, speechTailMs: 100, tailMotion: "active" },
      });
      manyItems.push(c);
      manyOrder.push(c.id);
    }
    const capped = compileEditPlan(manySources, manyItems, manyOrder, {
      lCuts: [{ fromId: "m0", toId: "m1", leadMs: 750 }], // 原本正好 24 段，L-cut 会变 25 段 -> 必须自动退回
    }, { width: 720, height: 1280 });
    assert.equal(compiledPhysicalSegmentCount(capped.segments), 24);
    assert.equal(capped.appliedAssembly, undefined);
    assert.equal(capped.totalDurationMs, 24 * 2500);

    // 7) Cover 与紧随同候选同预设连续构图复用额度（不重复计入 MAX_SIDE/MAX_TOTAL 且摘要去重）、同源多 Cover 禁止左右反转
    const contSources = [makeSource(0), makeSource(1), makeSource(2), makeSource(3)];
    const contItems = [
      makeCandidate({ id: "ca1", slot: 0, startMs: 0, endMs: 4000 }),
      makeCandidate({ id: "cb1", slot: 1, startMs: 0, endMs: 3000 }),
      makeCandidate({ id: "cb2", slot: 1, startMs: 7000, endMs: 8200 }),
      makeCandidate({ id: "cc1", slot: 2, startMs: 0, endMs: 5000, craftSignals: { speechLeadInMs: 1400 } }),
      makeCandidate({ id: "cd1", slot: 3, startMs: 0, endMs: 4000 }),
    ];
    const contPlan = compileEditPlan(contSources, contItems, ["ca1", "cb1", "cb2", "cc1", "cd1"], {
      covers: [{ targetId: "cb2", coverId: "cc1", framing: "tight_right" }],
      framings: [
        { candidateId: "ca1", preset: "tight_right" },
        { candidateId: "cc1", preset: "tight_right" }, // 延续自身 Cover 的同预设，复用额度不跳回全景
        { candidateId: "cd1", preset: "tight_left" },  // 第 3 个独立侧向近景，仍须受 MAX_SIDE_FRAMINGS=2 拦截
      ],
    }, canvas9x16);
    assert.deepEqual(contPlan.appliedAssembly?.covers, [{ targetId: "cb2", coverId: "cc1", framing: "tight_right" }]);
    assert.deepEqual(contPlan.appliedAssembly?.framings, [
      { candidateId: "ca1", preset: "tight_right" },
      { candidateId: "cc1", preset: "tight_right" },
    ]);
    const cc1Rest = contPlan.segments.find(s => s.candidateId === "cc1");
    assert.equal(cc1Rest?.framing, "tight_right");
    assert.equal(cc1Rest?.videoContinuesFromPrev, true, "Cover 与紧随同候选同预设应无缝连续，不中途退回全景");
    assert.equal(summarizeEditAssembly(contPlan.appliedAssembly), "已自动优化1 处反应镜头覆盖、2 处近景构图");

    // 同源多 Cover 禁止左右反转
    const multiCoverSources = [makeSource(0), makeSource(1), makeSource(2)];
    const multiCoverItems = [
      makeCandidate({ id: "mc0", slot: 0, startMs: 0, endMs: 2500 }),
      makeCandidate({ id: "mc1", slot: 0, startMs: 5000, endMs: 6000 }),
      makeCandidate({ id: "mc2", slot: 2, startMs: 0, endMs: 4000, craftSignals: { speechLeadInMs: 1300 } }),
      makeCandidate({ id: "mc3", slot: 1, startMs: 0, endMs: 2500 }),
      makeCandidate({ id: "mc4", slot: 1, startMs: 5000, endMs: 6000 }),
      makeCandidate({ id: "mc5", slot: 2, startMs: 6000, endMs: 10000, craftSignals: { speechLeadInMs: 1300 } }),
    ];
    const flipCoverPlan = compileEditPlan(multiCoverSources, multiCoverItems, ["mc0", "mc1", "mc2", "mc3", "mc4", "mc5"], {
      covers: [
        { targetId: "mc1", coverId: "mc2", framing: "tight_left" },
        { targetId: "mc4", coverId: "mc5", framing: "tight_right" }, // 与 mc2 同 slot=2，反转侧向必须被剥离
      ],
    }, canvas9x16);
    assert.equal(flipCoverPlan.appliedAssembly?.covers?.[0]?.framing, "tight_left");
    assert.equal(flipCoverPlan.appliedAssembly?.covers?.[1]?.framing, undefined);
  });
});

describe("本地分析（edit-analysis）：前导联合证据与源尾退场信号", () => {
  test("首词前容忍底噪、早起 VAD 与 100ms 碰撞瞬态，拦截持续未转写人声；源尾退场标 postDialogueExit 而中段间隙/静尾绝不标", async () => {
    // 片段 1（8s）：0..1.47s 有 -41dB 底噪 + 0.3..0.4s 短碰撞瞬态 + 早起 VAD(70ms)，首词 1470ms；之后温和动作退场
    const clip1 = await makeClip(
      "leadin-bump",
      8,
      "color=c=#303030:s=320x180:r=8:d=8,drawbox=x=40:y=40:w=100:h=80:color=#707070:t=fill:enable='lt(mod(t,0.5),0.25)'",
      "aevalsrc='0.008*sin(2*PI*160*t)+0.22*sin(2*PI*300*t)*between(t,0.30,0.40)+0.20*sin(2*PI*420*t)*between(t,1.47,4.0)':s=16000:d=8",
    );
    const timing1: SpeechTiming = {
      words: [{ text: "师父我明白了。", offsetMs: 1470, durationMs: 2400 }],
      starts: [70],
      ends: [4100],
    };
    const items1 = await sceneChoices(clip1.file, 0, clip1.source, new Map(), new AbortController().signal, () => {}, timing1);
    const first1 = items1[0]!;
    assert.ok(
      (first1.craftSignals?.speechLeadInMs ?? 0) >= 1250 && (first1.craftSignals?.speechLeadInMs ?? 0) <= 1350,
      `容忍底噪/早起VAD/100ms瞬态后首词前导应约 1320ms，实际 ${first1.craftSignals?.speechLeadInMs}`,
    );

    // 无 ASR 有音轨不得虚报 speechLeadInMs
    const itemsNoAsr = await sceneChoices(clip1.file, 0, clip1.source, new Map(), new AbortController().signal, () => {});
    assert.equal(itemsNoAsr[0]?.craftSignals?.speechLeadInMs, undefined);

    // 片段 2（8s）：首词在 2200ms，但 0.5..1.1s 有 600ms 持续人声能级未转写声 -> 必须拦在 500ms 前
    const clip2 = await makeClip(
      "leadin-untranscribed",
      8,
      "color=c=#323232:s=320x180:r=8:d=8",
      "aevalsrc='0.008*sin(2*PI*160*t)+0.22*sin(2*PI*440*t)*between(t,0.50,1.10)+0.22*sin(2*PI*420*t)*between(t,2.20,4.50)':s=16000:d=8",
    );
    const timing2: SpeechTiming = {
      words: [{ text: "下面开始。", offsetMs: 2200, durationMs: 2200 }],
      starts: [500],
      ends: [4600],
    };
    const items2 = await sceneChoices(clip2.file, 1, clip2.source, new Map(), new AbortController().signal, () => {}, timing2);
    assert.ok(
      (items2[0]?.craftSignals?.speechLeadInMs ?? 9999) <= 500,
      `持续 600ms 未转写人声应拦截前导，实际 ${items2[0]?.craftSignals?.speechLeadInMs}`,
    );

    // 片段 3（15s）：0..5.2s 对白 + 5.2..10.5s 温和退场动作（静音/低音量）+ 10.5..15s 长静止尾镜
    // 源尾退场应标 postDialogueExit=true，长静止尾镜绝不标；另测夹在两句之间的中段空隙绝不标 postDialogueExit
    const clip3 = await makeClip(
      "exit-vs-static",
      15,
      "color=c=#303030:s=320x180:r=8:d=15,drawbox=x=40:y=40:w=90:h=80:color=#585858:t=fill:enable='lt(t,10.25)*lt(mod(t,0.5),0.25)',drawbox=x=120:y=40:w=90:h=80:color=#585858:t=fill:enable='lt(t,10.25)*gte(mod(t,0.5),0.25)',drawbox=x=120:y=40:w=90:h=80:color=#585858:t=fill:enable='gte(t,10.25)'",
      "aevalsrc='0.008*sin(2*PI*160*t)+0.22*sin(2*PI*420*t)*between(t,0.3,5.0)':s=16000:d=15",
    );
    const timing3: SpeechTiming = {
      words: [{ text: "那就这么定了，我先走了。", offsetMs: 300, durationMs: 4700 }],
      starts: [250],
      ends: [5100],
    };
    const items3 = await sceneChoices(clip3.file, 2, clip3.source, new Map(), new AbortController().signal, () => {}, timing3);
    const exitSeg = items3.find(c => !c.dialogue && !c.reason.includes("长静止尾镜") && c.startMs >= 5000);
    const staticSeg = items3.find(c => c.reason.includes("长静止尾镜"));
    assert.ok(exitSeg, `应切出非静止退场段，实际：${items3.map(c => `${c.startMs}-${c.endMs}:${c.reason}`).join(" | ")}`);
    assert.equal(exitSeg!.craftSignals?.postDialogueExit, true, "源尾温和退场动作应标 postDialogueExit");
    assert.ok(staticSeg, "应切出末尾长静止尾镜");
    assert.equal(staticSeg!.craftSignals?.postDialogueExit, undefined, "长静止尾镜绝不可标 postDialogueExit");

    // 同片若末尾 14s 还有一句对白，则中间 5.2..10.5s 属中段间隙，绝不可标 postDialogueExit
    const timingMidGap: SpeechTiming = {
      words: [
        { text: "先等一下。", offsetMs: 300, durationMs: 2000 },
        { text: "还有一件事。", offsetMs: 13500, durationMs: 1200 },
      ],
      starts: [250, 13400],
      ends: [2400, 14800],
    };
    const itemsMid = await sceneChoices(clip3.file, 3, clip3.source, new Map(), new AbortController().signal, () => {}, timingMidGap);
    assert.ok(itemsMid.every(c => c.craftSignals?.postDialogueExit !== true), "夹在两句之间的中段无词间隙绝不可标 postDialogueExit");
  });
});

describe("联合精选（edit-judgment）：强证据兜底、模型否决、摘要诚实与反例隔离", () => {
  test("离线回放模型省略可选 craft/reactionHead/exitRole：仍自动补 L-cut、紧贴 Cover 与末镜退场（不被复述目标词误杀），且 headMotion=active 放行", async () => {
    const clip = await makeClip("judge-base", 12, "color=c=#353535:s=720x1280:r=8:d=12", "anullsrc=r=16000:cl=mono:d=12");
    const sources = [
      { ...clip.source, ref: { artifactId: "a0", revisionId: "r0" }, durationMs: 12_000, hasAudio: true },
      { ...clip.source, ref: { artifactId: "a1", revisionId: "r1" }, durationMs: 12_000, hasAudio: true },
      { ...clip.source, ref: { artifactId: "a2", revisionId: "r2" }, durationMs: 12_000, hasAudio: true },
    ];
    const items: EditCandidate[] = [
      makeCandidate({
        id: "s0-0", slot: 0, startMs: 0, endMs: 5000, dialogue: "第一句铺垫，带起身尾动。",
        craftSignals: { speechLeadInMs: 100, speechTailMs: 250, tailMotion: "active" },
      }),
      makeCandidate({
        id: "s1-0", slot: 1, startMs: 0, endMs: 4500, dialogue: "第二句接话回应。",
        craftSignals: { speechLeadInMs: 1100, speechTailMs: 200, headMotion: "active", tailMotion: "gentle" },
      }),
      // 同源中段重复动作（应保持删去，绝不补回）
      makeCandidate({
        id: "s1-4500", slot: 1, startMs: 4500, endMs: 8000, dialogue: undefined, audioState: "ambient",
        reason: "中段起身重复动作", craftSignals: { speechLeadInMs: 3500, headMotion: "active", tailMotion: "active" },
      }),
      // 同源前跳后的短追问，开头带 490ms 静默
      makeCandidate({
        id: "s1-8000", slot: 1, startMs: 8000, endMs: 9250, dialogue: "你真决定了？",
        craftSignals: { speechLeadInMs: 490, speechTailMs: 100 },
      }),
      makeCandidate({
        id: "s2-0", slot: 2, startMs: 0, endMs: 5000, dialogue: "决定了，我这就去。",
        craftSignals: { speechLeadInMs: 1320, speechTailMs: 120, headMotion: "active", tailMotion: "gentle" },
      }),
      // 末镜自然退场反应（批 reason 故意复述用户目标含“去除重复/空等”，测试绝不误杀）
      makeCandidate({
        id: "s2-5000", slot: 2, startMs: 5000, endMs: 8800, dialogue: undefined, audioState: "silent",
        reason: "相对平稳", craftSignals: { speechLeadInMs: 3800, headMotion: "gentle", tailMotion: "still", postDialogueExit: true },
      }),
      // 末尾长静止尾镜（绝不可补回）
      makeCandidate({
        id: "s2-8800", slot: 2, startMs: 8800, endMs: 12000, dialogue: undefined, audioState: "silent",
        reason: "长静止尾镜（无明显动作与原声），待核对",
        craftSignals: { speechLeadInMs: 3200, headMotion: "still", tailMotion: "still" },
      }),
    ];
    const job = makeJob(
      sources,
      "剪成连贯竖屏短剧，去掉重复动作和片尾多余停顿，保留完整对白",
      60_000,
      "这三段同场戏帮我自动剪成连贯竖屏短剧，去掉重复动作和片尾多余停顿，保留原声，别剪断对白",
    );
    const binding = { providerId: "mock-p", modelId: "mock-vision", configurationRevisionId: "cfg-1", connectionId: "conn-1" };
    let calls = 0;
    const choice = await judgeSelection(
      job,
      items,
      binding!,
      async (_m, brief) => {
        calls++;
        if (calls <= 2) {
          const payload = JSON.parse(brief.slice(brief.indexOf("\n") + 1)) as { candidates: { id: string }[] };
          return JSON.stringify(payload.candidates.map((c, idx) => ({
            id: c.id,
            label: `镜头 ${c.id}`,
            reason: c.id === "s2-5000"
              ? "符合用户要求去除重复动作与空等，但该段有退场动作并非静止"
              : c.id === "s0-0"
                ? "人物起身离开动作，尾段衔接下一镜"
                : "正常对白镜头",
            keep: c.id !== "s1-4500" && c.id !== "s2-5000" && c.id !== "s2-8800",
            required: false,
            position: c.id !== "s1-4500" && c.id !== "s2-5000" && c.id !== "s2-8800" ? idx + 1 : 0,
            ...(c.id === "s0-0" ? { framing: "tight_right" } : {}),
          })));
        }
        // 统筹完全省略 craft，模拟未输出可选字段的旧习惯模型
        return JSON.stringify({
          order: ["s0-0", "s1-0", "s1-8000", "s2-0"],
          required: [],
          summary: "保留全部四句对白并去掉中段重复动作。",
        });
      },
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );

    assert.equal(calls, 3, "零额外模型调用（仍为 2 批 + 1 统筹）");
    // 末镜自然退场被自动保留，中段重复与长静止尾镜仍被剔除
    assert.deepEqual(choice.order, ["s0-0", "s1-0", "s1-8000", "s2-0", "s2-5000"]);
    assert.deepEqual(choice.assembly?.lCuts, [{ fromId: "s0-0", toId: "s1-0", leadMs: 750 }]);
    assert.deepEqual(choice.assembly?.covers, [{ targetId: "s1-8000", coverId: "s2-0", trimStartMs: 450, coverOffsetMs: 500 }]);
    assert.deepEqual(choice.assembly?.framings, [{ candidateId: "s0-0", preset: "tight_right" }]);
    assert.match(choice.summary, /已自动优化1 处声画提前切镜、1 处反应镜头覆盖、1 处近景构图/);
    assert.match(choice.summary, /片尾自然反应收尾/);
  });

  test("反例集：模型显式否决（reactionHead=false / exitRole=redundant）、文本统筹凭空裁切、摘要虚报纠偏、保留停顿/说完即停/非剧情/仅画面零泄漏", async () => {
    const clip = await makeClip("judge-neg", 10, "color=c=#353535:s=720x1280:r=8:d=10", "anullsrc=r=16000:cl=mono:d=10");
    const sources = [
      { ...clip.source, ref: { artifactId: "n0", revisionId: "r0" }, durationMs: 10_000, hasAudio: true },
      { ...clip.source, ref: { artifactId: "n1", revisionId: "r1" }, durationMs: 10_000, hasAudio: true },
    ];
    const items: EditCandidate[] = [
      makeCandidate({ id: "a0", slot: 0, startMs: 0, endMs: 4000, craftSignals: { speechLeadInMs: 100, speechTailMs: 150, tailMotion: "active" } }),
      makeCandidate({ id: "a1", slot: 0, startMs: 7000, endMs: 8250, craftSignals: { speechLeadInMs: 450, speechTailMs: 100 } }),
      makeCandidate({ id: "b0", slot: 1, startMs: 0, endMs: 4500, craftSignals: { speechLeadInMs: 1350, speechTailMs: 150 } }),
      makeCandidate({
        id: "b1", slot: 1, startMs: 4500, endMs: 8000, dialogue: undefined, audioState: "silent",
        craftSignals: { speechLeadInMs: 3500, postDialogueExit: true },
      }),
    ];
    const binding = { providerId: "mock-p", modelId: "mock-vision", configurationRevisionId: "cfg-1", connectionId: "conn-1" };

    // 反例 A：模型显式 reactionHead=false + exitRole="redundant" + 文本统筹凭空发明 framing + 摘要虚报
    const vetoed = await judgeSelection(
      makeJob(sources, "连贯短剧，去重复动作"),
      items,
      binding!,
      async () => JSON.stringify([
        { id: "a0", label: "段1", reason: "起身", keep: true, required: false, position: 1 },
        { id: "a1", label: "段2", reason: "短问", keep: true, required: false, position: 2 },
        { id: "b0", label: "段3", reason: "段首张口不可覆盖", keep: true, required: false, position: 3, reactionHead: false },
        { id: "b1", label: "段4", reason: "冗余退场", keep: false, required: false, position: 0, exitRole: "redundant" },
      ]),
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.deepEqual(vetoed.order, ["a0", "a1", "b0"], "exitRole=redundant 必须否决片尾退场补回");
    assert.equal(vetoed.assembly, undefined, "reactionHead=false 必须否决 Cover/L-cut，未批 framing 不生效");

    // 摘要虚报纠偏：模型声称采用提前切镜和近景构图但实际被安全边界丢弃 -> 剥离失实句并补回退提示
    const reconciled = reconcileCraftSummary(
      "保留全部对白。已在来源 1–2 采用提前切镜并切近景构图。",
      undefined,
      { droppedCraft: true },
    );
    assert.doesNotMatch(reconciled, /采用提前切镜|切近景构图/);
    assert.match(reconciled, /退回常规硬切/);

    // 反例 B：用户要求“保留停顿”且“说完立刻结束” -> 含文本统筹直接给 trimStartMs/lCuts/covers 也必须拦截，不吃掉停顿、不补退场
    let keepPauseCalls = 0;
    const itemsMultiBatch = [
      ...items,
      makeCandidate({ id: "c0", slot: 0, startMs: 8500, endMs: 9500, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
      makeCandidate({ id: "c1", slot: 1, startMs: 8000, endMs: 9000, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
      makeCandidate({ id: "c2", slot: 1, startMs: 9000, endMs: 9900, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
    ];
    const keepPauseRes = await judgeSelection(
      makeJob(sources, "剪成短剧，保留停顿，说完立刻结束", 60_000, "剪成短剧，保留停顿，说完立刻结束"),
      itemsMultiBatch,
      binding!,
      async (_m, brief) => {
        keepPauseCalls++;
        if (keepPauseCalls <= 2) {
          const payload = JSON.parse(brief.slice(brief.indexOf("\n") + 1)) as { candidates: { id: string }[] };
          return JSON.stringify(payload.candidates.map((c, idx) => ({
            id: c.id,
            label: `段 ${c.id}`,
            reason: c.id === "b0" ? "倾听" : "正常",
            keep: ["a0", "a1", "b0"].includes(c.id),
            required: false,
            position: ["a0", "a1", "b0"].includes(c.id) ? idx + 1 : 0,
            ...(c.id === "b0" ? { reactionHead: true } : {}),
            ...(c.id === "b1" ? { exitRole: "natural_exit" } : {}),
          })));
        }
        // 即使文本统筹主动给出 L-cut 和带 trimStartMs 的 Cover，保留停顿时一律禁止重叠吃掉停顿
        return JSON.stringify({
          order: ["a0", "a1", "b0"],
          required: [],
          summary: "保留全部对白。",
          craft: {
            lCuts: [{ fromId: "a0", toId: "b0", leadMs: 750 }],
            covers: [{ targetId: "a1", coverId: "b0", trimStartMs: 450, coverOffsetMs: 500 }],
          },
        });
      },
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.deepEqual(keepPauseRes.order, ["a0", "a1", "b0"], "要求说完立刻结束时不补退场");
    assert.equal(keepPauseRes.assembly?.lCuts, undefined, "明确保留停顿时不可用 L-cut 吃掉停顿");
    assert.equal(keepPauseRes.assembly?.covers, undefined, "明确保留停顿时不可用 Cover 重叠吃掉停顿");

    // 反例 B2：未要求紧凑节奏（仅写题材“短剧，保留完整对白”）-> 不由题材推紧凑，模型直接带 trimStartMs/coverOffsetMs 也必须剥离；
    //          同时测试统筹只给衔接、省略 framings 时承接视觉批明确批准的定向近景，以及“保持原景”彻底阻断近景。
    let nonCompactCalls = 0;
    const nonCompactRes = await judgeSelection(
      makeJob(sources, "短剧，保留完整对白", 60_000, "这两段短剧帮我保留完整对白"),
      itemsMultiBatch,
      binding!,
      async (_m, brief) => {
        nonCompactCalls++;
        if (nonCompactCalls <= 2) {
          const payload = JSON.parse(brief.slice(brief.indexOf("\n") + 1)) as { candidates: { id: string }[] };
          return JSON.stringify(payload.candidates.map((c, idx) => ({
            id: c.id,
            label: `段 ${c.id}`,
            reason: "正常",
            keep: ["a0", "a1", "b0"].includes(c.id),
            required: false,
            position: ["a0", "a1", "b0"].includes(c.id) ? idx + 1 : 0,
            ...(c.id === "a0" ? { framing: "tight_right" } : {}),
            ...(c.id === "b0" ? { reactionHead: true } : {}),
          })));
        }
        // 统筹只返回 covers（带 trimStartMs/coverOffsetMs），未填 framings 字段
        return JSON.stringify({
          order: ["a0", "a1", "b0"],
          required: [],
          summary: "保留完整对白。",
          craft: {
            covers: [{ targetId: "a1", coverId: "b0", trimStartMs: 450, coverOffsetMs: 500 }],
          },
        });
      },
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.equal(nonCompactRes.assembly?.covers?.length, 1, "非紧凑模式下普通覆盖仍生效");
    assert.equal(nonCompactRes.assembly?.covers?.[0]?.trimStartMs, undefined, "非紧凑模式下模型直接给的 trimStartMs 必须剥离");
    assert.equal(nonCompactRes.assembly?.covers?.[0]?.coverOffsetMs, undefined, "非紧凑模式下模型直接给的 coverOffsetMs 必须剥离");
    assert.deepEqual(nonCompactRes.assembly?.framings, [{ candidateId: "a0", preset: "tight_right" }], "统筹省略 framings 时应承接视觉批批准的定向近景");

    // 明确要求“保持原景”时，即使视觉批批准 tight_right 且统筹未填/已填 framings 也必须完全阻断
    const keepOrigView = await judgeSelection(
      makeJob(sources, "连贯短剧，保持原景", 60_000, "连贯短剧，保持原景，不要切近景"),
      items,
      binding!,
      async () => JSON.stringify([
        { id: "a0", label: "段1", reason: "起身", keep: true, required: false, position: 1, framing: "tight_right" },
        { id: "a1", label: "段2", reason: "短问", keep: true, required: false, position: 2 },
        { id: "b0", label: "段3", reason: "倾听", keep: true, required: false, position: 3, reactionHead: true },
        { id: "b1", label: "段4", reason: "退场", keep: false, required: false, position: 0 },
      ]),
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.equal(keepOrigView.assembly?.framings, undefined, "保持原景必须阻断视觉批近景承接");
    assert.equal(keepOrigView.assembly?.covers?.[0]?.framing, undefined, "保持原景必须阻断 Cover 近景");

    // 反例 C：非剧情风景展示目标不触发强证据自动兜底
    const nonDrama = await judgeSelection(
      makeJob(sources, "挑风景空镜集锦"),
      items,
      binding!,
      async () => JSON.stringify([
        { id: "a0", label: "景1", reason: "风景", keep: true, required: false, position: 1 },
        { id: "a1", label: "景2", reason: "风景", keep: true, required: false, position: 2 },
        { id: "b0", label: "景3", reason: "风景", keep: true, required: false, position: 3 },
        { id: "b1", label: "景4", reason: "余景", keep: false, required: false, position: 0 },
      ]),
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.equal(nonDrama.assembly, undefined, "非剧情目标不触发自动 L-cut/Cover/退场兜底");
    assert.deepEqual(nonDrama.order, ["a0", "a1", "b0"]);

    // 反例 D：visual_only 与局部授权（allowAssembly=false）不外发 craftSignals，不产出 assembly
    let capturedPrompt = "";
    const visualOnly = await judgeSelection(
      makeJob(sources, "连贯短剧"),
      items,
      binding!,
      async (_m, brief) => {
        capturedPrompt = brief;
        return JSON.stringify([
          { id: "a0", label: "镜1", reason: "画面", keep: true, required: false, position: 1 },
          { id: "a1", label: "镜2", reason: "画面", keep: true, required: false, position: 2 },
          { id: "b0", label: "镜3", reason: "画面", keep: true, required: false, position: 3 },
          { id: "b1", label: "镜4", reason: "画面", keep: false, required: false, position: 0 },
        ]);
      },
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_only", allowAssembly: false },
    );
    assert.equal(visualOnly.assembly, undefined);
    assert.doesNotMatch(capturedPrompt, /craftSignals|tight_left|lCuts/);
  });

  test("审计回归 1/2/3：Cover 连续构图仅视觉批准复用额度、越界 modelCraft 不毒化兜底、片尾留白与全局保留停顿分句隔离", async () => {
    // 审计 #3 纯函数正反例：逐分句区分全局句间停顿与片尾专属留白，且 sourceGoal 未提停顿时回退核查 job.goal
    assert.equal(
      wantsKeepDialoguePauses("竖屏短剧，去掉重复动作，保留句间停顿", "按刚才定的方向剪这三段"),
      true,
      "sourceGoal 非空但未提停顿时，不得漏掉 job.goal 里的明确保留句间停顿",
    );
    assert.equal(
      wantsKeepDialoguePauses("问答紧凑，保留片尾反应留白", "问答紧凑，保留片尾反应留白"),
      false,
      "仅保留片尾反应留白不得误判为禁止全片声画错切",
    );
    assert.equal(
      wantsKeepDialoguePauses("竖屏短剧，去掉重复动作，保留自然结尾留白", "这四段同场戏，去掉重复动作和片尾多余停顿，问答紧凑"),
      false,
      "任务摘要改写出的结尾留白不得阻断接话",
    );
    assert.equal(
      wantsKeepDialoguePauses("竖屏短剧，保留句间停顿", "去掉重复动作，节奏紧凑，去掉停顿"),
      false,
      "sourceGoal 显式要求去掉停顿时应覆盖 job.goal",
    );
    assert.equal(
      wantsKeepDialoguePauses("保留停顿", "保留原声去掉停顿"),
      false,
      "同一分句内『保留原声去掉停顿』不得把『保留』误配到『停顿』",
    );
    assert.equal(
      wantsKeepDialoguePauses("竖屏短剧，保留句间停顿", "去掉片尾停顿，保留对话原声"),
      true,
      "sourceGoal 仅去片尾停顿，不影响 job.goal 里的保留句间停顿",
    );
    assert.equal(
      wantsKeepDialoguePauses("保留句间停顿和片尾留白", "保留句间停顿和片尾留白"),
      true,
      "同分句同时明示句间停顿与片尾留白时仍应保留句间停顿",
    );

    const clip = await makeClip("judge-audit-3", 12, "color=c=#353535:s=720x1280:r=8:d=12", "anullsrc=r=16000:cl=mono:d=12");
    const sources = [
      { ...clip.source, ref: { artifactId: "u0", revisionId: "r0" }, durationMs: 12_000, hasAudio: true },
      { ...clip.source, ref: { artifactId: "u1", revisionId: "r1" }, durationMs: 12_000, hasAudio: true },
      { ...clip.source, ref: { artifactId: "u2", revisionId: "r2" }, durationMs: 12_000, hasAudio: true },
    ];
    const items: EditCandidate[] = [
      makeCandidate({
        id: "a0", slot: 0, startMs: 0, endMs: 4500, dialogue: "第一句带尾段起身。",
        craftSignals: { speechLeadInMs: 100, speechTailMs: 150, tailMotion: "active" },
      }),
      makeCandidate({
        id: "b0", slot: 1, startMs: 0, endMs: 4000, dialogue: "第二句接话。",
        craftSignals: { speechLeadInMs: 950, speechTailMs: 150, headMotion: "gentle" },
      }),
      makeCandidate({
        id: "b1", slot: 1, startMs: 7000, endMs: 8250, dialogue: "短追问？",
        craftSignals: { speechLeadInMs: 490, speechTailMs: 100 },
      }),
      makeCandidate({
        id: "c0", slot: 2, startMs: 0, endMs: 4500, dialogue: "第三句回应。",
        craftSignals: { speechLeadInMs: 1320, speechTailMs: 150, headMotion: "gentle" },
      }),
      makeCandidate({
        id: "c1", slot: 2, startMs: 4500, endMs: 8000, dialogue: undefined, audioState: "silent",
        reason: "自然退场反应", craftSignals: { speechLeadInMs: 3500, headMotion: "gentle", tailMotion: "still", postDialogueExit: true },
      }),
      makeCandidate({ id: "x0", slot: 0, startMs: 8500, endMs: 9500, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
      makeCandidate({ id: "x1", slot: 1, startMs: 9000, endMs: 10000, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
    ];
    const binding = { providerId: "mock-p", modelId: "mock-vision", configurationRevisionId: "cfg-1", connectionId: "conn-1" };

    // 审计 #1 + #2 + #3（『问答紧凑，保留片尾反应留白』）联测：
    // - 视觉批给 a0 与 c0 批 tight_right（2 个侧向近景，未超上限）；
    // - 统筹故意返回越界 L-cut（leadMs:1000 > b0.speechLeadInMs:950）+ 非同源前跳 Cover（a0->b0）+ 越界紧贴 Cover（trimStartMs:700>600）；
    // - 预期：预校验清空越界占位后，兜底补出合法 750ms L-cut（a0->b0）与合法紧贴 Cover（b1->c0, framing:tight_right），
    //   c0 延续 tight_right 不退回全景，片尾反应 c1 正常保留，摘要近景计 2 处。
    let calls1 = 0;
    const resRecovered = await judgeSelection(
      makeJob(sources, "问答紧凑，保留片尾反应留白", 60_000, "这三段短剧，问答紧凑，保留片尾反应留白"),
      items,
      binding!,
      async (_m, brief) => {
        calls1++;
        if (calls1 <= 2) {
          const payload = JSON.parse(brief.slice(brief.indexOf("\n") + 1)) as { candidates: { id: string }[] };
          return JSON.stringify(payload.candidates.map((c, idx) => ({
            id: c.id,
            label: `段 ${c.id}`,
            reason: c.id === "a0" ? "尾段起身" : "正常",
            keep: ["a0", "b0", "b1", "c0"].includes(c.id),
            required: false,
            position: ["a0", "b0", "b1", "c0"].includes(c.id) ? idx + 1 : 0,
            ...(c.id === "a0" || c.id === "c0" ? { framing: "tight_right" } : {}),
            ...(c.id === "c1" ? { exitRole: "natural_exit" } : {}),
          })));
        }
        return JSON.stringify({
          order: ["a0", "b0", "b1", "c0"],
          required: [],
          summary: "保留全部四句对白。",
          craft: {
            lCuts: [{ fromId: "a0", toId: "b0", leadMs: 1000 }], // 超 b0 前导 950 -> 预校验剔除，绝不占坑
            covers: [
              { targetId: "a0", coverId: "b0" }, // 非同源前跳非法 Cover -> 绝不占坑或误扣 b0 可用时长
              { targetId: "b1", coverId: "c0", trimStartMs: 700, coverOffsetMs: 700 }, // 超 600 上限 -> 预校验剔除，交兜底合法紧贴 Cover
            ],
          },
        });
      },
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.deepEqual(resRecovered.order, ["a0", "b0", "b1", "c0", "c1"], "保留片尾反应留白时应保留末镜退场 c1");
    assert.deepEqual(resRecovered.assembly?.lCuts, [{ fromId: "a0", toId: "b0", leadMs: 750 }], "越界模型 L-cut 不占坑，合法强证据 750ms L-cut 仍生效");
    assert.deepEqual(resRecovered.assembly?.covers, [{
      targetId: "b1",
      coverId: "c0",
      framing: "tight_right",
      trimStartMs: 450,
      coverOffsetMs: 500,
    }], "越界模型 Cover 不占坑，合法紧贴 Cover 与视觉批准 tight_right 生效");
    assert.deepEqual(resRecovered.assembly?.framings, [
      { candidateId: "a0", preset: "tight_right" },
      { candidateId: "c0", preset: "tight_right" },
    ], "c0 与自身 Cover 共用 1 处侧向配额，不中途退回全景");
    assert.match(resRecovered.summary, /2 处近景构图/, "摘要按同候选同预设去重计 2 处近景");

    // 审计 #1 + #2 反例：
    // - 视觉批对 b0 显式 reactionHead=false：即使统筹给了越界 L-cut，显式 false 仍彻底否决兜底；
    // - 视觉批对 c0 仅给 reactionHead=true（未批准任何 framing）：统筹或兜底绝不给 Cover 凭空加 tight_upper。
    let calls2 = 0;
    const resVetoed = await judgeSelection(
      makeJob(sources, "问答紧凑，去掉重复动作", 60_000, "问答紧凑，去掉重复动作"),
      items,
      binding!,
      async (_m, brief) => {
        calls2++;
        if (calls2 <= 2) {
          const payload = JSON.parse(brief.slice(brief.indexOf("\n") + 1)) as { candidates: { id: string }[] };
          return JSON.stringify(payload.candidates.map((c, idx) => ({
            id: c.id,
            label: `段 ${c.id}`,
            reason: c.id === "b0" ? "段首张口" : "正常",
            keep: ["a0", "b0", "b1", "c0"].includes(c.id),
            required: false,
            position: ["a0", "b0", "b1", "c0"].includes(c.id) ? idx + 1 : 0,
            ...(c.id === "b0" ? { reactionHead: false } : {}),
            ...(c.id === "c0" ? { reactionHead: true } : {}),
          })));
        }
        return JSON.stringify({
          order: ["a0", "b0", "b1", "c0"],
          required: [],
          summary: "保留全部四句对白。",
          craft: {
            lCuts: [{ fromId: "a0", toId: "b0", leadMs: 1000 }],
            covers: [{ targetId: "b1", coverId: "c0", framing: "tight_upper" }],
          },
        });
      },
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.equal(resVetoed.assembly?.lCuts, undefined, "视觉显式 reactionHead=false 仍彻底否决 L-cut 兜底");
    assert.equal(resVetoed.assembly?.covers?.length, 1);
    assert.equal(resVetoed.assembly?.covers?.[0]?.framing, undefined, "仅 reactionHead=true 未批 framing 时，Cover 不得凭空套用 tight_upper");

    // 审计 #3 端到端反例：sourceGoal 非空且未提停顿，job.goal 明确要求保留句间停顿 -> 必须禁用 L-cut / Cover 错切
    const resGoalKeepPause = await judgeSelection(
      makeJob(sources, "竖屏短剧，去掉重复动作，保留句间停顿", 60_000, "按刚才定的方向剪这三段"),
      items.slice(0, 5),
      binding!,
      async () => JSON.stringify([
        { id: "a0", label: "段1", reason: "起身", keep: true, required: false, position: 1 },
        { id: "b0", label: "段2", reason: "接话", keep: true, required: false, position: 2 },
        { id: "b1", label: "段3", reason: "短问", keep: true, required: false, position: 3 },
        { id: "c0", label: "段4", reason: "回应", keep: true, required: false, position: 4 },
        { id: "c1", label: "段5", reason: "退场", keep: false, required: false, position: 0 },
      ]),
      () => clip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.equal(resGoalKeepPause.assembly?.lCuts, undefined, "sourceGoal 未提停顿时，job.goal 保留句间停顿必须阻断 L-cut");
    assert.equal(resGoalKeepPause.assembly?.covers, undefined, "sourceGoal 未提停顿时，job.goal 保留句间停顿必须阻断 Cover");
  });

  test("统筹 Schema 规范化与无数据固定诊断：超长摘要整句/码点节选、顶层白名单不提升意外键、非法可选项单条丢弃、核心缺项/坏 JSON/漏硬锁严格拒收", async () => {
    const clip = await makeClip("judge-narrative-norm", 10, "color=c=#353535:s=720x1280:r=8:d=10", "anullsrc=r=16000:cl=mono:d=10");
    const sources = [
      { ...clip.source, name: "PRIVATE_FILE_NORM_0.mp4", ref: { artifactId: "m0", revisionId: "r0" }, durationMs: 10_000, hasAudio: true },
      { ...clip.source, name: "PRIVATE_FILE_NORM_1.mp4", ref: { artifactId: "m1", revisionId: "r1" }, durationMs: 10_000, hasAudio: true },
    ];
    const items: EditCandidate[] = [
      makeCandidate({
        id: "a0", slot: 0, startMs: 0, endMs: 4000, dialogue: "第一句台词。",
        craftSignals: { speechLeadInMs: 100, speechTailMs: 150, tailMotion: "active" },
      }),
      makeCandidate({
        id: "b0", slot: 1, startMs: 0, endMs: 4000, dialogue: "第二句接话。",
        craftSignals: { speechLeadInMs: 1000, speechTailMs: 150, headMotion: "gentle" },
      }),
      makeCandidate({ id: "x0", slot: 0, startMs: 4500, endMs: 5500, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
      makeCandidate({ id: "x1", slot: 0, startMs: 6000, endMs: 7000, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
      makeCandidate({ id: "x2", slot: 1, startMs: 4500, endMs: 5500, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
      makeCandidate({ id: "x3", slot: 1, startMs: 6000, endMs: 7000, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
      makeCandidate({ id: "x4", slot: 1, startMs: 7500, endMs: 8500, dialogue: undefined, audioState: "silent", reason: "多余空镜" }),
    ];
    const binding = { providerId: "mock-p", modelId: "mock-vision", configurationRevisionId: "cfg-1", connectionId: "conn-1" };

    const runMultiBatch = async (
      composeRaw: string,
      opts?: {
        goal?: string;
        sourceGoal?: string;
        contentScope?: "visual_only" | "visual_and_dialogue";
        allowAssembly?: boolean;
        onComposePrompt?: (head: string, payload: Record<string, unknown>) => void;
        onBatchPrompt?: (head: string) => void;
        batchRawOverride?: string;
        candidatesOverride?: EditCandidate[];
      },
    ) => {
      let calls = 0;
      const result = await judgeSelection(
        makeJob(
          sources,
          opts?.goal ?? "竖屏短剧，去掉重复动作，保留完整对白",
          60_000,
          opts?.sourceGoal ?? "PRIVATE_SOURCE_GOAL_NORM 去掉重复动作，保留完整对白",
        ),
        opts?.candidatesOverride ?? items,
        binding,
        async (_m, brief) => {
          calls++;
          const splitAt = brief.lastIndexOf("\n");
          const head = brief.slice(0, splitAt);
          const payload = JSON.parse(brief.slice(splitAt + 1)) as Record<string, unknown>;
          if (calls <= 2) {
            opts?.onBatchPrompt?.(head);
            if (opts?.batchRawOverride !== undefined) return opts.batchRawOverride;
            const cands = payload.candidates as Array<{ id: string }>;
            return JSON.stringify(cands.map((c, idx) => ({
              id: c.id,
              label: `镜头 ${c.id}`,
              reason: c.id === "a0" ? "尾段起身" : "正常镜头",
              keep: c.id === "a0" || c.id === "b0",
              required: c.id === "a0",
              position: c.id === "a0" || c.id === "b0" ? idx + 1 : 0,
              ...(c.id === "a0" ? { framing: "tight_right" } : {}),
            })));
          }
          opts?.onComposePrompt?.(head, payload);
          return composeRaw;
        },
        () => clip.file,
        () => {},
        new AbortController().signal,
        {
          contentScope: opts?.contentScope ?? "visual_and_dialogue",
          allowAssembly: opts?.allowAssembly ?? true,
          canvasMode: "portrait",
        },
      );
      return { result, calls };
    };

    // 1a) 441+ 字超长摘要：优先按整句边界截断并带「说明较长已节选，请核对剪点」，零额外调用且分批/统筹提示自洽
    const sentenceLongSummary = `${"来源 1 与来源 2 完整保留前后问答对白，去掉无对白空镜并保留动作衔接。".repeat(12)}这是超出四百四十字上限后的尾部补充说明，不应截半句。`;
    assert.ok([...sentenceLongSummary].length > 440);
    let capturedBatchHead = "";
    let capturedComposeHead = "";
    let capturedComposePayload: Record<string, unknown> = {};
    const resLongSentence = await runMultiBatch(
      JSON.stringify({
        order: ["a0", "b0"],
        required: ["a0"],
        summary: sentenceLongSummary,
      }),
      {
        onBatchPrompt: (head) => { capturedBatchHead = head; },
        onComposePrompt: (head, payload) => {
          capturedComposeHead = head;
          capturedComposePayload = payload;
        },
      },
    );
    assert.equal(resLongSentence.calls, 3, "零额外模型调用（仍为 2 批 + 1 统筹）");
    assert.doesNotMatch(capturedBatchHead, /六个字段，不可多/, "allowAssembly 分批提示不得与三个可选字段自相矛盾");
    assert.match(capturedBatchHead, /六个必填字段.*framing、reactionHead、exitRole/);
    assert.match(capturedComposeHead, /180 字以内/);
    assert.match(capturedComposeHead, /order 仅列入选项，required 仅列其中必留项（无必留项填 \[\]），编号逐字复制，不改写、不重复/);
    const jsonExampleMatch = capturedComposeHead.match(/\{"order":\["a1","b1","b2","c1"\].*?"preset":"tight_right"\}\]\}\}/);
    assert.ok(jsonExampleMatch, "联合统筹提示应给出严格合法且自洽的 JSON 示例");
    assert.doesNotThrow(() => JSON.parse(jsonExampleMatch![0]), "统筹提示中的 craft 示例本身必须是有效 JSON");
    assert.ok(!JSON.stringify(capturedComposePayload).includes("PRIVATE_FILE_NORM"));
    assert.ok(!JSON.stringify(capturedComposePayload).includes("PRIVATE_SOURCE_GOAL_NORM"));
    assert.match(resLongSentence.result.summary, /。（说明较长已节选，请核对剪点）/, "超长摘要应优先在整句句号处节选并提示");
    assert.match(resLongSentence.result.summary, /已自动优化1 处声画提前切镜、1 处近景构图/);

    // 1b) 无句号且含代理对（emoji）的 450 码点超长摘要：按 Unicode 码点安全裁切，不截裂代理对
    const emojiRunOn = "🎬".repeat(450);
    const resEmojiLong = await runMultiBatch(
      JSON.stringify({ order: ["a0", "b0"], required: ["a0"], summary: emojiRunOn }),
    );
    assert.equal(resEmojiLong.calls, 3);
    assert.match(resEmojiLong.result.summary, /…（说明较长已节选，请核对剪点）/);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(resEmojiLong.result.summary), "按码点裁切绝不可产生孤立代理对");

    // 2) 额外顶层键白名单隔离：不执行未知键、不把顶层误放的 lCuts 提升为可执行剪法；craft 内非法可选项单条丢弃并给提示，合法项正常保留
    const resWhitelist = await runMultiBatch(
      JSON.stringify({
        order: ["a0", "b0"],
        required: ["a0"],
        summary: "保留核心对白。",
        SECRET_EXTRA_KEY: "SECRET_EXTRA_VALUE",
        lCuts: [{ fromId: "a0", toId: "b0", leadMs: 750 }], // 顶层意外字段：绝不提升为 craft.lCuts
        craft: {
          lCuts: [{ fromId: "来源 1", toId: "b0", leadMs: 750 }], // 非法 Id 格式：单条丢弃不拖垮整轮
          framings: [
            { candidateId: "a0", preset: "tight_right" }, // 合法项：保留
            { candidateId: "ghost-id", preset: "tight_left" }, // 未知候选 Id：单条丢弃
            { candidateId: "b0", preset: "zoom_5x" }, // 非法预设：单条丢弃
          ],
          unknownCraftKey: "SECRET_CRAFT_KEY_VAL",
        },
      }),
      {
        goal: "竖屏短剧，只用硬切，去掉重复动作",
        sourceGoal: "竖屏短剧，只用硬切，去掉重复动作",
      },
    );
    assert.equal(resWhitelist.calls, 3);
    assert.equal(resWhitelist.result.assembly?.lCuts, undefined, "顶层意外 lCuts 绝不可被提升执行，且 craft 内非法 Id 的 L-cut 已单条丢弃");
    assert.deepEqual(resWhitelist.result.assembly?.framings, [{ candidateId: "a0", preset: "tight_right" }], "craft 内合法项正常保留，非法单条已丢弃");
    assert.match(resWhitelist.result.summary, /部分未通过安全核验的可选修饰已跳过/);
    assert.doesNotMatch(resWhitelist.result.summary, /SECRET_EXTRA|unknownCraftKey|SECRET_CRAFT/);

    // 仅含非法可选项（无合法修饰）时，退回常规硬切提示
    const resOnlyBadCraft = await runMultiBatch(
      JSON.stringify({
        order: ["a0", "b0"],
        required: ["a0"],
        summary: "保留核心对白。",
        craft: {
          covers: [{ targetId: "来源 2", coverId: "b0" }],
        },
      }),
      {
        goal: "竖屏短剧，只用硬切，保持原景",
        sourceGoal: "竖屏短剧，只用硬切，保持原景",
      },
    );
    assert.equal(resOnlyBadCraft.result.assembly, undefined);
    assert.match(resOnlyBadCraft.result.summary, /退回常规硬切/);

    // 3) 核心缺项 / 空白摘要 / 无效 order / 漏硬锁 / 坏 JSON 严守拒收，且诊断为固定无数据中文消息（绝不泄原文或未知键名）
    const assertRejectsCleanly = async (
      composeRaw: string,
      expectedMessage: string,
      extra?: { batchRawOverride?: string; candidatesOverride?: EditCandidate[] },
    ) => {
      await assert.rejects(
        () => runMultiBatch(composeRaw, extra),
        (err: unknown) => {
          assert.ok(err instanceof AgentError && err.code === "INVALID_INPUT");
          assert.equal(err.message, expectedMessage);
          assert.doesNotMatch(err.message, /SECRET_RAW|SECRET_UNKNOWN|PRIVATE_FILE|PRIVATE_SOURCE/);
          return true;
        },
      );
    };

    // 缺少 required（绝不静默补 []）
    await assertRejectsCleanly(
      JSON.stringify({ order: ["a0", "b0"], summary: "SECRET_RAW_SUMMARY", SECRET_UNKNOWN_KEY: "SECRET_RAW_VAL" }),
      "跨段统筹选段依据不足，必留片段字段无效，原选段未变。",
    );
    // 空白 summary 与缺失 summary
    await assertRejectsCleanly(
      JSON.stringify({ order: ["a0", "b0"], required: ["a0"], summary: "   \n\t  " }),
      "跨段统筹选段依据不足，摘要说明无效，原选段未变。",
    );
    await assertRejectsCleanly(
      JSON.stringify({ order: ["a0", "b0"], required: ["a0"] }),
      "跨段统筹选段依据不足，摘要说明无效，原选段未变。",
    );
    // 无效/空 order
    await assertRejectsCleanly(
      JSON.stringify({ order: [], required: [], summary: "有效摘要" }),
      "跨段统筹选段依据不足，选段顺序无效，原选段未变。",
    );
    // 漏硬锁（a0.locked=true 被删）
    await assertRejectsCleanly(
      JSON.stringify({ order: ["b0"], required: [], summary: "漏掉必留段" }),
      "模型遗漏了必留片段或给出未知的剪点，原选段未变。",
      { candidatesOverride: items.map(c => (c.id === "a0" ? { ...c, locked: true } : c)) },
    );
    // 统筹坏 JSON
    await assertRejectsCleanly(
      "{\"order\":[\"a0\"],\"summary\":\"SECRET_RAW_BROKEN",
      "跨段统筹未返回有效 JSON，原选段未变。",
    );
    // 分批坏 JSON 与分批缺 position 字段（区分分批与字段类别）
    await assertRejectsCleanly(
      "{}",
      "分批内容判断未返回有效 JSON，原选段未变。",
      { batchRawOverride: "[{\"id\":\"a0\",\"reason\":\"SECRET_RAW_BATCH" },
    );
    await assertRejectsCleanly(
      "{}",
      "分批选段依据不足，入选顺序无效，原选段未变。",
      { batchRawOverride: JSON.stringify([{ id: "a0", label: "镜1", reason: "SECRET_RAW_REASON", keep: true, required: true }]) },
    );

    // 4) 仅画面模式不混入联合统筹提示、保持原六个字段不可多规则且不执行 craft
    let visualOnlyBatchHead = "";
    let visualOnlyComposeHead = "";
    const resVisualOnly = await runMultiBatch(
      JSON.stringify({
        order: ["a0", "b0"],
        required: ["a0"],
        summary: "无声画面精选完成。",
        craft: { lCuts: [{ fromId: "a0", toId: "b0", leadMs: 750 }] },
      }),
      {
        contentScope: "visual_only",
        allowAssembly: false,
        onBatchPrompt: (head) => { visualOnlyBatchHead = head; },
        onComposePrompt: (head) => { visualOnlyComposeHead = head; },
      },
    );
    assert.equal(resVisualOnly.calls, 3);
    assert.equal(resVisualOnly.result.assembly, undefined, "仅画面模式绝不执行 craft");
    assert.match(visualOnlyBatchHead, /六个字段，不可多/, "非联合全范围模式保持原有六字段严格指令");
    assert.doesNotMatch(visualOnlyComposeHead, /180 字以内|tight_right/);
  });
});

describe("EditService 生命周期：全范围冻结、手改不继承、画幅重校验与确认端防漂移", () => {
  test("全范围联合冻结 assembly 与扣除重叠后时长；revise/split/局部授权清零不继承；画幅切横屏自动剔除侧向近景；篡改冻结方案/重复 order 确认拒绝", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-edit-asm-svc-"));
    const rt = await buildLocalRuntime(dir);
    const { service: agentService, database: db } = rt;
    const production = rt.production!;
    const ownerId = "local-owner";
    const now = "2026-12-14T00:00:00.000Z";
    const scope = { ownerId, conversationId: agentService.createConversation(ownerId, { commandId: "conv-asm", title: "自动剪辑衔接测试" }).conversation.id };
    const { workId } = seedConfirmedWork(db, now, scope);
    const requestId = db.prepare("SELECT id FROM requests ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
    const clip0 = await makeClip(
      "svc-a",
      8,
      "color=c=#303030:s=720x1280:r=8:d=8,drawbox=x=40:y=40:w=260:h=260:color=#787878:t=fill:enable='gte(t,6.2)*lt(mod(t,0.5),0.25)'",
      "aevalsrc='0.2*sin(2*PI*420*t)*between(t,0.2,7.8)':s=16000:d=8",
    );
    const clip1 = await makeClip(
      "svc-b",
      8,
      "color=c=#353535:s=720x1280:r=8:d=8",
      "aevalsrc='0.008*sin(2*PI*160*t)+0.2*sin(2*PI*480*t)*between(t,1.5,6.5)':s=16000:d=8",
    );

    const seedSource = async (clip: { file: string; source: EditSource }, title: string) => {
      const blob = await production.blobs.persistFromFileAsync(ownerId, scope.conversationId, clip.file, "video/mp4", clip.source.durationMs);
      const artId = `art-${title}`;
      db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',?,0,?,?,?)")
        .run(artId, scope.conversationId, ownerId, title, workId, nextSeq(db, "artifacts", scope.conversationId), now, now);
      const rev = insertRevision(db, now, getArtifactRow(db, ownerId, artId)!, null, {
        title,
        kind: "video",
        content: {
          format: "media",
          blobId: blob.id,
          mimeType: "video/mp4",
          durationMs: clip.source.durationMs,
        },
      }, requestId, "user_upload");
      return { ref: { artifactId: artId, revisionId: rev.id }, filePath: production.blobs.filePath(blob.digest) };
    };

    const src0 = await seedSource(clip0, "clipA");
    const src1 = await seedSource(clip1, "clipB");
    const model = { providerId: "vision-fixture", modelId: "drama-judge", configurationRevisionId: "cfg-1", connectionId: "conn-1" };
    db.prepare("UPDATE requests SET text=?, model_binding_json=? WHERE id=?")
      .run("这两段同场戏帮我剪成连贯竖屏短剧，去掉重复动作和停顿，保留原声", JSON.stringify(model), requestId);

    const timings = new Map<string, SpeechTiming>([
      [src0.filePath, {
        words: [{ text: "前一句交代铺垫内容。", offsetMs: 200, durationMs: 7400 }],
        starts: [150],
        ends: [7700],
      }],
      [src1.filePath, {
        words: [{ text: "下一句清晰回应接话。", offsetMs: 1500, durationMs: 4800 }],
        starts: [100],
        ends: [6400],
      }],
    ]);

    const hub = new EventHub();
    const clock = () => now;
    const service = new EditService(
      db,
      clock,
      hub,
      production,
      async (file) => timings.get(file) ?? { words: [], starts: [], ends: [] },
      async (_m, brief) => {
        const parsed = JSON.parse(brief.slice(brief.indexOf("\n") + 1)) as { candidates?: { id: string }[] };
        const rows = (parsed.candidates ?? []).map((c, idx) => ({
          id: c.id,
          label: `镜头 ${idx + 1}`,
          reason: idx === 0 ? "前镜带起身动作，右侧平稳" : "下镜倾听回应",
          keep: true,
          required: false,
          position: idx + 1,
          ...(idx === 0 ? { framing: "tight_right" } : { reactionHead: true }),
        }));
        return JSON.stringify(rows);
      },
    );

    const waitReady = async (jobId: string, minRev = 1) => {
      for (let i = 0; i < 80; i++) {
        const j = service.read(scope, jobId);
        if (j.state === "ready" && j.revision >= minRev) return j;
        if (j.state === "failed") throw new Error(`EditJob failed: ${j.stage}`);
        await delay(25);
      }
      throw new Error("Timed out waiting for ready");
    };

    try {
      const created = service.suggest(scope, requestId, {
        action: "suggest",
        workId,
        sources: [src0.ref, src1.ref],
        mode: "highlights",
        goal: "连贯竖屏短剧，去掉重复动作和停顿，保留对白",
        targetMs: 60_000,
      });
      const initial = await waitReady(created.id, 2);
      assert.equal(initial.decision?.assembly, undefined, "本地初筛不产出 assembly");

      // 全范围联合精选 -> 产出 L-cut + tight_right，durationMs 扣除 L-cut 重叠
      await service.command(scope, created.id, {
        commandId: "cmd-joint-full",
        expectedRevision: initial.revision,
        action: "analyze_content",
        plan: initial.decision!.plan,
        captions: initial.decision!.captions,
        model,
        allowTransfer: true,
        contentScope: "visual_and_dialogue",
      });
      const joint = await waitReady(created.id, initial.revision + 2);
      const rawSum = joint.decision!.order.reduce((sum, id) => {
        const item = joint.decision!.items.find(c => c.id === id)!;
        return sum + (item.endMs - item.startMs);
      }, 0);
      assert.ok(joint.decision?.assembly?.lCuts?.length, `应产出 L-cut，实际：${JSON.stringify(joint.decision?.assembly)}`);
      assert.equal(joint.decision?.assembly?.framings?.[0]?.preset, "tight_right");
      const leadSum = joint.decision!.assembly!.lCuts!.reduce((s, c) => s + c.leadMs, 0);
      assert.equal(joint.decision!.durationMs, rawSum - leadSum, "冻结 durationMs 必须扣除 L-cut 重叠时长");

      // 篡改 SQLite 中冻结决定（时长漂移 / 修饰漂移 / 重复 order id）-> confirm 均必须拒绝 STALE_REVISION
      const frozenRow = db.prepare("SELECT decision_json FROM edit_decisions WHERE job_id=? AND version=?").pluck().get(created.id, joint.decision!.revision) as string;
      const assertConfirmRejects = async (cmdId: string, mutate: (d: NonNullable<EditJob["decision"]>) => void) => {
        const tampered = JSON.parse(frozenRow) as NonNullable<EditJob["decision"]>;
        mutate(tampered);
        db.prepare("UPDATE edit_decisions SET decision_json=? WHERE job_id=? AND version=?").run(JSON.stringify(tampered), created.id, joint.decision!.revision);
        try {
          await assert.rejects(
            () => service.command(scope, created.id, {
              commandId: cmdId,
              expectedRevision: joint.revision,
              action: "confirm",
              plan: joint.decision!.plan,
              captions: [],
              subtitleMode: "soft",
            }),
            (err: unknown) => err instanceof AgentError && err.code === "STALE_REVISION",
          );
        } finally {
          db.prepare("UPDATE edit_decisions SET decision_json=? WHERE job_id=? AND version=?").run(frozenRow, created.id, joint.decision!.revision);
        }
      };

      await assertConfirmRejects("cmd-confirm-drift-dur", d => { d.durationMs += 500; });
      await assertConfirmRejects("cmd-confirm-drift-asm", d => {
        d.assembly = { ...d.assembly, lCuts: [{ fromId: d.order[0]!, toId: d.order[0]!, leadMs: 750 }] };
      });
      await assertConfirmRejects("cmd-confirm-dup-order", d => {
        d.order = [d.order[0]!, d.order[0]!];
      });

      // 切换画幅为横屏（landscape）-> 竖屏 tight_right 必须自动剔除且保留合法 L-cut，摘要不自相矛盾
      const afterLandscape = await service.command(scope, created.id, {
        commandId: "cmd-canvas-landscape",
        expectedRevision: joint.revision,
        action: "canvas",
        canvas: "landscape",
        plan: joint.decision!.plan,
        captions: joint.decision!.captions,
      });
      assert.equal(afterLandscape.decision?.assembly?.framings, undefined, "切横屏后竖屏侧向近景必须剔除");
      assert.ok(afterLandscape.decision?.assembly?.lCuts?.length, "合法 L-cut 保持生效");
      assert.doesNotMatch(afterLandscape.decision?.summary ?? "", /近景构图/);

      // 局部授权（range 仅含第 1 项）-> 绝不产出也不继承 assembly
      await service.command(scope, created.id, {
        commandId: "cmd-joint-partial",
        expectedRevision: afterLandscape.revision,
        action: "analyze_content",
        plan: afterLandscape.decision!.plan,
        captions: afterLandscape.decision!.captions,
        model,
        allowTransfer: true,
        contentScope: "visual_and_dialogue",
        range: { first: 0, last: 0 },
      });
      const partial = await waitReady(created.id, afterLandscape.revision + 2);
      assert.equal(partial.decision?.assembly, undefined, "局部授权不得产出或继承 assembly");

      // 再跑一次全范围联合后，测试 revise（重排/改选）与 split 均清零 assembly 且 split 清旧 craftSignals
      await service.command(scope, created.id, {
        commandId: "cmd-joint-full-2",
        expectedRevision: partial.revision,
        action: "analyze_content",
        plan: partial.decision!.plan,
        captions: partial.decision!.captions,
        model,
        allowTransfer: true,
        contentScope: "visual_and_dialogue",
      });
      const joint2 = await waitReady(created.id, partial.revision + 2);
      assert.ok(joint2.decision?.assembly?.lCuts?.length);

      const afterRevise = await service.command(scope, created.id, {
        commandId: "cmd-revise",
        expectedRevision: joint2.revision,
        action: "revise",
        order: [...joint2.decision!.order].reverse() as [string, ...string[]],
        locked: [],
      });
      assert.equal(afterRevise.decision?.assembly, undefined, "手调重排后不得继承 assembly");
      assert.equal(afterRevise.decision?.durationMs, rawSum, "清零 assembly 后时长恢复原片之和");

      const targetSplit = afterRevise.decision!.items[0]!;
      const afterSplit = await service.command(scope, created.id, {
        commandId: "cmd-split",
        expectedRevision: afterRevise.revision,
        action: "split",
        candidateId: targetSplit.id,
        atMs: targetSplit.startMs + 2000,
      });
      assert.equal(afterSplit.decision?.assembly, undefined, "分割后不得继承 assembly");
      assert.equal(afterSplit.decision!.items[0]?.craftSignals, undefined, "分割子段不得继承旧 craftSignals");
      assert.equal(afterSplit.decision!.items[1]?.craftSignals, undefined);
    } finally {
      await service.close();
      await rt.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("多段剧情最后来源末句收尾呼吸与批提示区分：独立合成片、显式否决、静尾、紧邻词、必留边界、预算、明确急停与历史方案不受影响", async () => {
    // 1) 结尾急停与去掉退场意图正反例
    assert.equal(wantsForbidEndingHold("竖屏短剧，说完立刻结束"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，说完立即结束"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，去掉片尾退场"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，去掉离场"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，去掉结尾反应"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，去掉片尾反应"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，不要留结尾退场"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，不要保留退场"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，别保留片尾反应"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，保留每句对白，最后说完立刻结束"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，保留原声去掉退场"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，片尾立即结束"), true);
    assert.equal(wantsForbidEndingHold("竖屏短剧，不要立刻结束"), false);
    assert.equal(wantsForbidEndingHold("竖屏短剧，别去掉退场"), false);
    assert.equal(wantsForbidEndingHold("竖屏短剧，去掉重复的起身离场"), false);
    assert.equal(wantsForbidEndingHold("竖屏短剧，中间动作立即停止后切下镜"), false);
    assert.equal(wantsForbidEndingHold("竖屏短剧，去掉重复动作和片尾多余停顿"), false);
    assert.equal(wantsForbidEndingHold("竖屏短剧，去掉重复退场，保留自然收尾"), false);
    assert.equal(wantsForbidEndingHold("竖屏短剧，说完立刻结束", "不要立刻结束，别去掉退场"), false);

    // 2) 合成 15s 片（0.3–7.17s 对白 + 动作 + 静尾）
    const endingClip = await makeClip(
      "ending-breath-15s",
      15,
      "color=c=#303030:s=320x180:r=8:d=15,drawbox=x=30:y=30:w=100:h=90:color=#686868:t=fill:enable='lt(t,11.75)*lt(mod(t,0.5),0.25)',drawbox=x=140:y=30:w=100:h=90:color=#686868:t=fill:enable='lt(t,11.75)*gte(mod(t,0.5),0.25)',drawbox=x=140:y=30:w=100:h=90:color=#686868:t=fill:enable='gte(t,11.75)'",
      "aevalsrc='0.008*sin(2*PI*160*t)+0.20*sin(2*PI*420*t)*between(t,0.3,7.17)':s=16000:d=15",
    );
    const tightTiming: SpeechTiming = {
      words: [
        { text: "这句话说到这里，", offsetMs: 300, durationMs: 4200 },
        { text: "最后两字。", offsetMs: 4600, durationMs: 2570 },
      ],
      starts: [250],
      ends: [7170],
    };

    const nonLastItems = await sceneChoices(endingClip.file, 0, endingClip.source, new Map(), new AbortController().signal, () => {}, tightTiming);
    assert.equal(nonLastItems[0]?.endMs, 7250, "非最后来源切点保持 7250ms 不变");
    assert.equal(nonLastItems[0]?.craftSignals?.speechTailMs, 80);
    assert.equal(nonLastItems[1]?.startMs, 7250);
    const staticTailStart = nonLastItems[2]?.startMs ?? 0;
    assert.ok(staticTailStart >= 11750 && staticTailStart <= 12500, `静尾起点应落在约 12s 附近，实际 ${staticTailStart}`);
    assert.equal(nonLastItems[1]?.endMs, staticTailStart);
    assert.equal(nonLastItems[1]?.craftSignals?.postDialogueExit, true);
    assert.match(nonLastItems[2]?.reason ?? "", /长静止尾镜/);

    const lastItems = await sceneChoices(endingClip.file, 1, endingClip.source, new Map(), new AbortController().signal, () => {}, tightTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 20_000, protectedRanges: [] },
    });
    assert.equal(lastItems[0]?.startMs, 0);
    assert.equal(lastItems[0]?.endMs, 7750, "最后来源末句过紧切点应顺延至 7750ms（约 0.58s 自然收尾）");
    assert.equal(lastItems[0]?.craftSignals?.speechTailMs, 580, "重算后的 speechTailMs 应与新边界严格一致");
    assert.equal(lastItems[1]?.id, "v1-7750", "紧邻动作段 id 与新起点同步重算");
    assert.equal(lastItems[1]?.startMs, 7750);
    assert.equal(lastItems[1]?.endMs, staticTailStart);
    assert.equal(lastItems[1]?.craftSignals?.postDialogueExit, true, "退场动作段仍保持独立可选的 postDialogueExit");
    assert.equal(lastItems[2]?.startMs, staticTailStart, "长静止尾镜边界不受影响");
    assert.equal(lastItems[2]?.endMs, 15000);

    // 必留边界（含不触及切点的同源无声必留窄预算）、预算与紧邻词反例
    const protectedItems = await sceneChoices(endingClip.file, 1, endingClip.source, new Map(), new AbortController().signal, () => {}, tightTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 20_000, protectedRanges: [{ startMs: 0, endMs: 7250 }] },
    });
    assert.equal(protectedItems[0]?.endMs, 7250, "触碰必留边界时不得移动切点");

    const disjointMustKeepItems = await sceneChoices(endingClip.file, 1, endingClip.source, new Map(), new AbortController().signal, () => {}, tightTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 9500, protectedRanges: [{ startMs: 9000, endMs: 11_000 }] },
    });
    assert.equal(disjointMustKeepItems[0]?.endMs, 7250, "同源存在不触及切点的无声必留区间时保守保持原切点，避免窄预算挤占末句");
    assert.equal(disjointMustKeepItems[1]?.startMs, 7250);
    assert.equal(disjointMustKeepItems[1]?.craftSignals?.postDialogueExit, true);

    const tightBudgetItems = await sceneChoices(endingClip.file, 1, endingClip.source, new Map(), new AbortController().signal, () => {}, tightTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 7300, protectedRanges: [] },
    });
    assert.equal(tightBudgetItems[0]?.endMs, 7250, "预算不足时不得扩展切点超过上限");

    const nextWordTiming: SpeechTiming = {
      words: [
        { text: "前一句说到这里，", offsetMs: 300, durationMs: 6870 },
        { text: "还有一句。", offsetMs: 7900, durationMs: 1100 },
      ],
      starts: [250, 7850],
      ends: [7170, 9050],
    };
    const nextWordItems = await sceneChoices(endingClip.file, 1, endingClip.source, new Map(), new AbortController().signal, () => {}, nextWordTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 20_000, protectedRanges: [] },
    });
    assert.equal(nextWordItems[0]?.endMs, 7250, "后段紧邻下一句词时不得顺延边界");

    // 静尾、原点硬切与 currentTailMs < 0 反例
    const staticOnlyClip = await makeClip(
      "ending-static-only-12s",
      12,
      "color=c=#303030:s=320x180:r=8:d=12,drawbox=x=30:y=30:w=100:h=90:color=#686868:t=fill:enable='lt(t,7.0)*lt(mod(t,0.5),0.25)',drawbox=x=140:y=30:w=100:h=90:color=#686868:t=fill:enable='gte(t,7.0)'",
      "aevalsrc='0.008*sin(2*PI*160*t)+0.20*sin(2*PI*420*t)*between(t,0.3,7.17)':s=16000:d=12",
    );
    const staticOnlyBase = await sceneChoices(staticOnlyClip.file, 1, staticOnlyClip.source, new Map(), new AbortController().signal, () => {}, tightTiming);
    const staticOnlyItems = await sceneChoices(staticOnlyClip.file, 1, staticOnlyClip.source, new Map(), new AbortController().signal, () => {}, tightTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 20_000, protectedRanges: [] },
    });
    const staticTailCand = staticOnlyItems.find(c => c.reason.includes("长静止尾镜"));
    assert.ok(staticTailCand, "应检出紧随对白后的长静止尾镜");
    assert.equal(staticOnlyItems[0]?.endMs, staticOnlyBase[0]?.endMs, "对白后接静止尾镜（无自然动作段）绝不顺延切点");
    assert.ok((staticOnlyItems[0]?.endMs ?? 0) <= staticTailCand!.startMs, "绝不侵入静尾");
    assert.ok((staticOnlyItems[0]?.craftSignals?.speechTailMs ?? 999) < 300, "无自然动作段时不强行借静尾");

    const hardCutAtOriginClip = await makeClip(
      "ending-hard-cut-origin-12s",
      12,
      "color=c=#202020:s=320x180:r=8:d=12,drawbox=x=0:y=0:w=320:h=180:color=#d8d8d8:t=fill:enable='gte(t,7.25)',drawbox=x=30:y=30:w=100:h=90:color=#404040:t=fill:enable='gte(t,7.25)*lt(mod(t,0.5),0.25)'",
      "aevalsrc='0.008*sin(2*PI*160*t)+0.20*sin(2*PI*420*t)*between(t,0.3,7.17)':s=16000:d=12",
    );
    const hardCutItems = await sceneChoices(hardCutAtOriginClip.file, 1, hardCutAtOriginClip.source, new Map(), new AbortController().signal, () => {}, tightTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 20_000, protectedRanges: [] },
    });
    assert.equal(hardCutItems[0]?.endMs, 7250, "刚好落在原切点的画面硬切（frameDiffs > 42）绝不可跨过顺延");

    const straddleTiming: SpeechTiming = {
      words: [{ text: "超长单句跨越六秒软窗边界。", offsetMs: 300, durationMs: 10_100 }],
      starts: [250],
      ends: [10_400],
    };
    const straddleBase = await sceneChoices(endingClip.file, 1, endingClip.source, new Map(), new AbortController().signal, () => {}, straddleTiming);
    const straddleItems = await sceneChoices(endingClip.file, 1, endingClip.source, new Map(), new AbortController().signal, () => {}, straddleTiming, {
      finalDialogueBreath: { maxSegmentDurationMs: 20_000, protectedRanges: [] },
    });
    assert.equal(straddleBase[0]?.endMs, 6000);
    assert.equal(straddleItems[0]?.endMs, 6000, "currentTailMs < 0 异常词界重叠时保守不顺延");

    // 3) 批提示区分与显式否决保护
    let capturedJointBatchPrompt = "";
    const binding = { providerId: "mock-p", modelId: "mock-vision", configurationRevisionId: "cfg-1", connectionId: "conn-1" };
    const judgeSources = [
      { ...endingClip.source, ref: { artifactId: "e0", revisionId: "r0" } },
      { ...endingClip.source, ref: { artifactId: "e1", revisionId: "r1" } },
    ];
    const judgeItems = [
      ...nonLastItems.map(c => ({ ...c, slot: 0 })),
      ...lastItems.map(c => ({ ...c, slot: 1 })),
    ];
    const vetoedAfterBreath = await judgeSelection(
      makeJob(judgeSources, "竖屏短剧，去掉重复动作和片尾多余停顿，保留完整对白", 60_000, "两段短剧去掉重复动作和片尾多余停顿"),
      judgeItems,
      binding,
      async (_m, brief) => {
        capturedJointBatchPrompt = brief.slice(0, brief.lastIndexOf("\n"));
        const payload = JSON.parse(brief.slice(brief.lastIndexOf("\n") + 1)) as { candidates: { id: string }[] };
        return JSON.stringify(payload.candidates.map(c => ({
          id: c.id,
          label: `镜 ${c.id}`,
          reason: c.id === "v1-7750" ? "明确重复重拍动作" : "正常对白",
          keep: c.id === "v0-0" || c.id === "v1-0",
          required: false,
          position: c.id === "v0-0" ? 1 : c.id === "v1-0" ? 2 : 0,
          ...(c.id === "v1-7750" ? { exitRole: "redundant" } : {}),
        })));
      },
      () => endingClip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue", allowAssembly: true, canvasMode: "portrait" },
    );
    assert.match(capturedJointBatchPrompt, /区分真实的单次收场.*重复重拍.*长静止空尾/);
    assert.match(capturedJointBatchPrompt, /分批判断看不到整片统筹是否已删去前文类似动作/);
    assert.match(capturedJointBatchPrompt, /保留最后唯一一次收尾反应/);
    assert.deepEqual(vetoedAfterBreath.order, ["v0-0", "v1-0"], "模型显式 exitRole=redundant 仍严格否决，绝不强保 4.25s 动作段");
    const lastJudged = vetoedAfterBreath.items.find(c => c.id === "v1-0")!;
    assert.equal(lastJudged.endMs, 7750, "模型否决退场段时，初筛已赋予的自然收尾保留且判断后绝不额外借未选帧");

    // 4) EditService 端到端配对回归
    const dir = await mkdtemp(path.join(tmpdir(), "frame-ending-breath-svc-"));
    const rt = await buildLocalRuntime(dir);
    const { service: agentService, database: db } = rt;
    const production = rt.production!;
    const ownerId = "local-owner";
    const now = "2026-12-14T00:00:00.000Z";
    const scope = { ownerId, conversationId: agentService.createConversation(ownerId, { commandId: "conv-breath", title: "末句收尾测试" }).conversation.id };
    const { workId } = seedConfirmedWork(db, now, scope);
    const reqBaseId = db.prepare("SELECT id FROM requests ORDER BY rowid DESC LIMIT 1").pluck().get() as string;

    const seedEndingClip = async (title: string) => {
      const isFirst = title.endsWith("0");
      const videoFilter = isFirst
        ? "color=c=#242424:s=320x180:r=8:d=15,drawbox=x=20:y=20:w=90:h=80:color=#707070:t=fill:enable='lt(t,11.75)*lt(mod(t,0.5),0.25)',drawbox=x=180:y=60:w=90:h=80:color=#707070:t=fill:enable='lt(t,11.75)*gte(mod(t,0.5),0.25)',drawbox=x=180:y=60:w=90:h=80:color=#707070:t=fill:enable='gte(t,11.75)'"
        : "color=c=#585858:s=320x180:r=8:d=15,drawbox=x=120:y=20:w=110:h=95:color=#b8b8b8:t=fill:enable='lt(t,11.75)*lt(mod(t,0.5),0.25)',drawbox=x=30:y=70:w=110:h=95:color=#b8b8b8:t=fill:enable='lt(t,11.75)*gte(mod(t,0.5),0.25)',drawbox=x=30:y=70:w=110:h=95:color=#b8b8b8:t=fill:enable='gte(t,11.75)'";
      const clip = await makeClip(
        title,
        15,
        videoFilter,
        `aevalsrc='0.008*sin(2*PI*160*t)+0.20*sin(2*PI*${isFirst ? 420 : 480}*t)*between(t,0.3,7.17)':s=16000:d=15`,
      );
      const blob = await production.blobs.persistFromFileAsync(ownerId, scope.conversationId, clip.file, "video/mp4", clip.source.durationMs);
      const artId = `art-${title}`;
      db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',?,0,?,?,?)")
        .run(artId, scope.conversationId, ownerId, title, workId, nextSeq(db, "artifacts", scope.conversationId), now, now);
      const rev = insertRevision(db, now, getArtifactRow(db, ownerId, artId)!, null, {
        title,
        kind: "video",
        content: { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: clip.source.durationMs },
      }, reqBaseId, "user_upload");
      return { ref: { artifactId: artId, revisionId: rev.id }, filePath: production.blobs.filePath(blob.digest) };
    };

    const s0 = await seedEndingClip("breath-src-0");
    const s1 = await seedEndingClip("breath-src-1");
    const hub = new EventHub();
    const service = new EditService(
      db,
      () => now,
      hub,
      production,
      async (file) => (file === s0.filePath
        ? {
            words: [
              { text: "第一段对白在这里，", offsetMs: 300, durationMs: 4200 },
              { text: "交代前情。", offsetMs: 4600, durationMs: 2570 },
            ],
            starts: [250],
            ends: [7170],
          }
        : tightTiming),
    );
    const waitReady = async (jobId: string, minRev = 2) => {
      for (let i = 0; i < 80; i++) {
        const j = service.read(scope, jobId);
        if (j.state === "ready" && j.revision >= minRev) return j;
        if (j.state === "failed") throw new Error(`EditJob failed: ${j.stage}`);
        await delay(25);
      }
      throw new Error("Timed out waiting for ready");
    };
    const runSuggestCase = async (
      reqId: string,
      reqText: string,
      goal: string,
      targetMs: number,
      mustKeep?: Array<{ slot: number; startMs: number; endMs: number }>,
    ) => {
      const msgId = `msg-${reqId}`;
      insertMessage(db, now, {
        ...scope,
        id: msgId,
        requestId: reqId,
        role: "user",
        kind: "chat",
        text: reqText,
        state: "completed",
        target: null,
        createdSeq: nextSeq(db, "messages", scope.conversationId),
        references: emptyReferences(),
      });
      insertQueuedRequest(db, now, {
        ...scope,
        id: reqId,
        messageId: msgId,
        commandId: `cmd-${reqId}`,
        text: reqText,
        skillId: null,
        modelId: null,
        target: null,
        queueSeq: nextQueueSeq(db, scope.conversationId),
      });
      db.prepare("UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(reqId);
      const created = service.suggest(scope, reqId, {
        action: "suggest",
        workId,
        sources: [s0.ref, s1.ref],
        mode: "highlights",
        goal,
        targetMs,
        ...(mustKeep ? { mustKeep } : {}),
      });
      return waitReady(created.id, 2);
    };

    try {
      // 4a) 正常多段剧情实拍：仅最后来源末句切点顺延至 7750ms，前源切点保持 7250ms 不变
      const normalJob = await runSuggestCase(
        "req-breath-normal",
        "这两段同场戏帮我自动剪成连贯竖屏短剧，去掉重复动作和片尾多余停顿，保留原声",
        "连贯竖屏短剧，去掉重复动作和片尾多余停顿，保留对白",
        60_000,
      );
      const normalSlot0 = normalJob.decision!.items.filter(c => c.slot === 0);
      const normalSlot1 = normalJob.decision!.items.filter(c => c.slot === 1);
      assert.equal(normalSlot0[0]?.endMs, 7250, "前源对白切点保持 7250ms 不被移动");
      assert.equal(normalSlot1[0]?.endMs, 7750, "最后来源末句对白切点顺延至 7750ms");
      assert.equal(normalSlot1[1]?.startMs, 7750);
      assert.equal(normalSlot1[1]?.craftSignals?.postDialogueExit, true);

      // 4b) 历史方案/手动改选不受影响：人工 revise 与 cancel->reopen 绝不篡改既有切点
      const afterManualRevise = await service.command(scope, normalJob.id, {
        commandId: "cmd-breath-revise",
        expectedRevision: normalJob.revision,
        action: "revise",
        order: [normalSlot0[0]!.id, normalSlot1[0]!.id],
        locked: [],
      });
      assert.equal(afterManualRevise.decision!.items.find(c => c.id === normalSlot0[0]!.id)?.endMs, 7250);
      assert.equal(afterManualRevise.decision!.items.find(c => c.id === normalSlot1[0]!.id)?.endMs, 7750);
      const cancelled = await service.command(scope, normalJob.id, {
        commandId: "cmd-breath-cancel-1",
        expectedRevision: afterManualRevise.revision,
        action: "cancel",
      });
      const reopened = await service.command(scope, normalJob.id, {
        commandId: "cmd-breath-reopen",
        expectedRevision: cancelled.revision,
        action: "reopen",
      });
      assert.equal(reopened.decision!.items.find(c => c.id === normalSlot1[0]!.id)?.endMs, 7750, "重开历史方案保留原冻结切点");
      await service.command(scope, normalJob.id, {
        commandId: "cmd-breath-cancel-2",
        expectedRevision: reopened.revision,
        action: "cancel",
      });

      // 4c) 明确要求立即结束/去掉退场 -> 绝不顺延（保持 7250ms）
      const stopJob = await runSuggestCase(
        "req-breath-forbid",
        "这两段同场戏剪成短剧，说完立即结束，去掉片尾退场",
        "短剧，说完立即结束，去掉片尾退场",
        60_000,
      );
      assert.equal(stopJob.decision!.items.filter(c => c.slot === 1)[0]?.endMs, 7250, "明确立即结束/去掉退场时保持原 7250ms 切点");
      await service.command(scope, stopJob.id, {
        commandId: "cmd-breath-stop-cancel",
        expectedRevision: stopJob.revision,
        action: "cancel",
      });

      // 4d) 预算卡紧（targetMs=14500 = 前源 7250 + 末源 7250）-> 绝不因顺延超预算
      const tightJob = await runSuggestCase(
        "req-breath-tight-budget",
        "这两段同场戏剪成连贯竖屏短剧，保留对白",
        "连贯竖屏短剧，保留对白",
        14_500,
      );
      assert.equal(tightJob.decision!.items.filter(c => c.slot === 1)[0]?.endMs, 7250, "总预算仅够原对白时绝不顺延撑爆预算");
      await service.command(scope, tightJob.id, {
        commandId: "cmd-breath-tight-cancel",
        expectedRevision: tightJob.revision,
        action: "cancel",
      });

      // 4e) 同源存在不触及切点的无声必留区间 [9000,11000] + 窄预算 16500（7250+7250+2000 刚好）-> 保持 7250，两对白与必留全部入选
      const mustKeepBudgetJob = await runSuggestCase(
        "req-breath-mustkeep-budget",
        "这两段同场戏剪成连贯竖屏短剧，保留对白",
        "连贯竖屏短剧，保留对白",
        16_500,
        [{ slot: 1, startMs: 9000, endMs: 11_000 }],
      );
      const slot0Spoken = mustKeepBudgetJob.decision!.items.find(c => c.slot === 0 && c.startMs === 0);
      const slot1Spoken = mustKeepBudgetJob.decision!.items.find(c => c.slot === 1 && c.startMs === 0);
      const slot1MustKeep = mustKeepBudgetJob.decision!.items.find(c => c.slot === 1 && c.startMs === 9000 && c.endMs === 11_000);
      assert.equal(slot0Spoken?.duplicateOf, undefined, "两路素材画面与对白不同，不应判重");
      assert.equal(slot1Spoken?.duplicateOf, undefined, "两路素材画面与对白不同，不应判重");
      assert.equal(slot1Spoken?.endMs, 7250, "同源存在必留区间时保持原 7250ms 切点");
      assert.ok(slot1MustKeep?.locked && slot1MustKeep?.requiredRange, "同源无声必留区间应切出并锁定");
      assert.ok(mustKeepBudgetJob.decision!.order.includes(slot0Spoken!.id), "前源对白入选");
      assert.ok(mustKeepBudgetJob.decision!.order.includes(slot1Spoken!.id), "16500 窄预算下不挤掉原本能入选的末句");
      assert.ok(mustKeepBudgetJob.decision!.order.includes(slot1MustKeep!.id), "同源无声必留段入选");
      assert.equal(mustKeepBudgetJob.decision!.durationMs, 16_500);
    } finally {
      await service.close();
      await rt.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
