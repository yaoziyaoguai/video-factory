import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { localChoices, sceneChoices } from "../src/server/agent/edit-analysis.js";
import { judgeSelection } from "../src/server/agent/edit-judgment.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { AgentError } from "../src/server/agent/errors.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { BusinessTools, buildAgentTools } from "../src/server/agent/pi-tools.js";
import {
  HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS,
  resolveSuggestMode,
  wantsHighlightsDialogue,
  wantsTrimStaticTail,
} from "../src/shared/agent/edit-selection.js";
import type { EditCandidate, EditCommand, EditJob, EditSource } from "../src/shared/agent/generated/contracts.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

let root = "";

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "frame-dialogue-edit-"));
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function makeClip(
  name: string,
  durationSec: number,
  videoFilter: string,
  audioFilter: string | null,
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
      digest: "a".repeat(64),
      durationMs: Math.round(durationSec * 1000),
      hasAudio: audioFilter !== null,
      width: 320,
      height: 180,
    },
  };
}

function makeJob(mode: EditJob["mode"], sources: EditSource[], targetMs: number, goal: string, sourceGoal?: string): EditJob {
  return {
    id: "edit-dialogue-fixture",
    workId: "work-dialogue-fixture",
    sources: sources as EditJob["sources"],
    goal,
    ...(sourceGoal ? { sourceGoal } : {}),
    mode,
    targetMs,
    state: "queued",
    revision: 1,
    stage: "分析中",
    createdAt: "2026-12-13T12:00:00.000Z",
    updatedAt: "2026-12-13T12:00:00.000Z",
  };
}

describe("短剧实拍对白保护：窄路由纠正、拖尾物理切点、双路径授权与防旁路泄密", () => {
  test("入口路由保护：同场戏/短剧/去重复动作多片误给 speech 时纠正为 highlights，显式口播/字幕/单源/泛对白保持 speech", () => {
    const livePrompt =
      "这四段是同一场戏，帮我自动剪成一条连贯的竖屏短剧。去掉重复的动作和片尾多余的停顿，保留原声，别剪断对白，前后接话要能听懂。时长看内容，不加音乐。先给我预览，确认后再出片。";
    assert.equal(resolveSuggestMode("speech", 4, livePrompt, "剪成连贯短剧，保护对白"), "highlights");
    assert.equal(resolveSuggestMode("speech", 2, "两段实拍去掉重复动作，保留接话", "去掉重复动作"), "highlights");
    assert.equal(resolveSuggestMode("highlights", 4, livePrompt, "剪短剧"), "highlights");
    // 明确否定字幕（不加/不用/不要字幕）与模型 goal 自行补写“不用字幕或音乐”均不可误判 speech。
    assert.equal(resolveSuggestMode("speech", 4, "四段短剧，别剪断对白，不加字幕。", "实拍短剧"), "highlights");
    assert.equal(resolveSuggestMode("speech", 4, "这四段同场戏剪成连贯短剧，保留原声", "实拍短剧，不用字幕或音乐"), "highlights");
    assert.equal(resolveSuggestMode("speech", 4, "四段短剧，不要音乐和字幕，去掉重复动作", "短剧剪辑"), "highlights");

    // 反例 1：显式要求口播 / 字幕 / 转写 / 逐字稿，即使出现短剧也优先保留 speech。
    assert.equal(resolveSuggestMode("speech", 4, "这四段短剧请转写并生成字幕，按逐字稿剪辑", "生成字幕"), "speech");
    assert.equal(resolveSuggestMode("speech", 4, "这四段短剧不要加音乐，但要加字幕", "短剧加字幕"), "speech");
    assert.equal(resolveSuggestMode("speech", 3, "这三段口播不要加字幕，去掉停顿", "口播去停顿"), "speech");
    assert.equal(resolveSuggestMode("speech", 3, "这三段口播去掉口误和停顿，保留原声", "口播去停顿"), "speech");
    assert.equal(resolveSuggestMode("speech", 2, "同场戏两段都要加软字幕", "加软字幕"), "speech");
    assert.equal(resolveSuggestMode("speech", 4, "这四段短剧不要删字幕，按原句剪", "保留字幕"), "speech");

    // 反例 2：不能泛匹配“对白”或“停顿”误劫持口播请求（即使带“不加字幕”）。
    assert.equal(resolveSuggestMode("speech", 2, "保留两段里的对白，去掉片尾多余的停顿", "保留对白"), "speech");
    assert.equal(resolveSuggestMode("speech", 2, "保留两段里的对白，不加字幕", "保留对白"), "speech");

    // 反例 3：单段视频不触发多段同场戏纠正。
    assert.equal(resolveSuggestMode("speech", 1, "这段短剧去掉重复的动作", "短剧去重"), "speech");

    // 本地 ASR 意图检测校验。
    assert.equal(wantsHighlightsDialogue("保留完整对白和接话"), true);
    assert.equal(wantsHighlightsDialogue("挑风景高光", "这是一条短剧，前后接话要听懂"), true);
    assert.equal(wantsHighlightsDialogue("挑最稳的风景空镜"), false);
  });

  test("本地实测拖尾物理证据与句内不硬切：保护后续动作与尾词，仅低运动且持续无词切出可撤回尾镜", async () => {
    // 样本 A（15s）：0–7.15s 对白（含跨 6s 完整句），7.15–10.25s 仍有连续人物动作（帧差约 14，介于静止 1.5 与硬切 42 之间）但无新词，10.25–15.0s 静止且仅 -41dB 底噪（RMS≈0.0089），VAD 全程未关闭。
    const clipA = await makeClip(
      "real-tail-a",
      15,
      "color=c=#323232:s=320x180:r=8:d=15,drawbox=x=30:y=35:w=110:h=90:color=#686868:t=fill:enable='lt(t,10.25)*lt(mod(t,0.5),0.25)',drawbox=x=170:y=35:w=110:h=90:color=#686868:t=fill:enable='lt(t,10.25)*gte(mod(t,0.5),0.25)',drawbox=x=170:y=35:w=110:h=90:color=#686868:t=fill:enable='gte(t,10.25)'",
      "aevalsrc='0.009*sin(2*PI*180*t)+0.22*sin(2*PI*420*t)*lt(t,7.15)':s=16000:d=15",
    );
    const timingA: SpeechTiming = {
      words: [
        { text: "钥匙我放进抽屉了。", offsetMs: 300, durationMs: 2800 },
        { text: "待会你自己直接去拿就行。", offsetMs: 4900, durationMs: 2250 },
      ],
      starts: [70],
      ends: [15040],
    };
    const itemsA = await sceneChoices(clipA.file, 0, clipA.source, new Map(), new AbortController().signal, () => {}, timingA);
    assert.ok(itemsA.length >= 2, "样本 A 应独立切出低运动无词尾镜");
    // 跨 6 秒的句子（4900–7150ms）不应在 6000ms 处被硬切。
    assert.ok(!itemsA.some(c => c.endMs === 6000), `跨 6 秒句子不应硬切 6000ms，实际边界：${itemsA.map(c => `${c.startMs}-${c.endMs}`).join(",")}`);
    const tailA = itemsA.at(-1)!;
    assert.match(tailA.reason, /长静止尾镜/);
    assert.ok(tailA.startMs >= 9750 && tailA.startMs <= 11250, `应保护 7.15–10.25s 后续动作后再切尾镜，实际起切 ${tailA.startMs}ms`);
    assert.equal(tailA.dialogue, undefined, "静止空尾不应误带对白");
    assert.ok(itemsA[0]!.dialogue?.includes("钥匙我放进抽屉了"), "对白摘录保留在 candidate.dialogue");
    assert.ok(!itemsA.some(c => c.label.includes("钥匙") || c.reason.includes("钥匙")), "label 与 reason 严禁泄露本地对白原文");

    // 样本 B（15s）：9.4–14.4s 有动作无对白，14.5–14.9s 有末尾短词 -> 必须保护动作和尾词，不切空尾。
    const clipB = await makeClip(
      "real-tail-b",
      15,
      "color=c=#383838:s=320x180:r=8:d=15,drawbox=x=40:y=45:w=100:h=85:color=#707070:t=fill:enable='between(t,9.4,14.4)*lt(mod(t,0.5),0.25)',drawbox=x=160:y=45:w=100:h=85:color=#707070:t=fill:enable='between(t,9.4,14.4)*gte(mod(t,0.5),0.25)'",
      "aevalsrc='0.009*sin(2*PI*190*t)+0.2*sin(2*PI*480*t)*(lt(t,9.2)+between(t,14.5,14.9))':s=16000:d=15",
    );
    const timingB: SpeechTiming = {
      words: [
        { text: "好的我马上过去。", offsetMs: 500, durationMs: 2500 },
        { text: "等我。", offsetMs: 14500, durationMs: 400 },
      ],
      starts: [450, 14450],
      ends: [9200, 14950],
    };
    const itemsB = await sceneChoices(clipB.file, 1, clipB.source, new Map(), new AbortController().signal, () => {}, timingB);
    assert.ok(itemsB.every(c => !c.reason.includes("长静止尾镜")), "有末尾短词与前段动作时绝不能硬裁片尾");
    assert.ok(itemsB.at(-1)!.dialogue?.includes("等我"), "末尾短词应完整保留在最后候选内");
  });

  test("A+B 波形与逐帧实证：句隙后接动作上升留一次可选边界不碎切；抗微抖窗口切出空尾且仅明确去片尾空等才初筛默认移除（可恢复/守锁）", async () => {
    // A 正例（复现实测第 2 路 7.24–13.50s）：0–7.25s 第一段，7.25–13.5s 较长对白候选内 10.05s 句末、10.05–10.42s 低能量句隙、10.42s 下句、11.25s 起明显动作上升（帧差 ~16，低于 42 硬切）。
    const clip2 = await makeClip(
      "real-gap-motion-a",
      13.5,
      "color=c=#363636:s=320x180:r=8:d=13.5,drawbox=x=20:y=20:w=130:h=110:color=#686868:t=fill:enable='gte(t,11.25)*lt(mod(t,0.5),0.25)',drawbox=x=165:y=20:w=130:h=110:color=#686868:t=fill:enable='gte(t,11.25)*gte(mod(t,0.5),0.25)'",
      "aevalsrc='0.008*sin(2*PI*180*t)+0.22*sin(2*PI*420*t)*(between(t,0.3,6.8)+between(t,7.5,10.05)+between(t,10.42,12.8))':s=16000:d=13.5",
    );
    const timing2: SpeechTiming = {
      words: [
        { text: "前段先把情况说明白。", offsetMs: 300, durationMs: 6500 },
        { text: "这里交代完关键铺垫。", offsetMs: 7500, durationMs: 2550 },
        { text: "接着转身开始重复动作。", offsetMs: 10420, durationMs: 2380 },
      ],
      starts: [250, 7450, 10400],
      ends: [6850, 10050, 12850],
    };
    const items2 = await sceneChoices(clip2.file, 0, clip2.source, new Map(), new AbortController().signal, () => {}, timing2);
    const has1025Boundary = items2.some(c => c.endMs >= 10_000 && c.endMs <= 10_500);
    assert.ok(has1025Boundary, `较长对白候选遇低能量句隙后接动作上升应留 ~10.25s 可选边界，实际：${items2.map(c => `${c.startMs}-${c.endMs}`).join(",")}`);
    assert.ok(items2.length <= 4, `只应补留一次可选边界，不可普遍碎切，实际 ${items2.length} 段`);

    // A 反例：7 秒平稳对白内有两处停顿但无明显动作上升 -> 不得碎切。
    const calmTalk = await makeClip(
      "real-gap-calm",
      7,
      "color=c=#424242:s=320x180:r=8:d=7,drawbox=x=60:y=40:w=120:h=90:color=#707070:t=fill",
      "aevalsrc='0.008*sin(2*PI*180*t)+0.22*sin(2*PI*420*t)*(between(t,0.3,2.2)+between(t,2.8,4.6)+between(t,5.2,6.7))':s=16000:d=7",
    );
    const calmItems = await sceneChoices(calmTalk.file, 1, calmTalk.source, new Map(), new AbortController().signal, () => {}, {
      words: [
        { text: "第一句平稳对白。", offsetMs: 300, durationMs: 1900 },
        { text: "第二句平稳对白。", offsetMs: 2800, durationMs: 1800 },
        { text: "第三句平稳对白。", offsetMs: 5200, durationMs: 1500 },
      ],
      starts: [250, 2750, 5150],
      ends: [2250, 4650, 6750],
    });
    assert.ok(calmItems.length <= 2, `平稳对白无明显动作上升不得碎切，实际 ${calmItems.length} 段`);

    // B 正反例（复现实测第 4 路）：0–7.25s 对白，7.25–11.5s 退场动作，12–15s 全无词低底噪且偶发单帧轻微相机抖动（单帧差 ~1.7，均差 <1.6）。
    const clip4 = await makeClip(
      "real-tail-jitter-4",
      15,
      "color=c=#343434:s=320x180:r=8:d=15,drawbox=x=20:y=25:w=120:h=100:color=#787878:t=fill:enable='lt(t,11.5)*lt(mod(t,0.5),0.25)',drawbox=x=165:y=25:w=120:h=100:color=#787878:t=fill:enable='lt(t,11.5)*gte(mod(t,0.5),0.25)',drawbox=x=0:y=0:w=320:h=180:color=#363636:t=fill:enable='between(t,13.0,13.25)+between(t,14.25,14.5)'",
      "aevalsrc='0.008*sin(2*PI*180*t)+0.22*sin(2*PI*450*t)*lt(t,7.1)':s=16000:d=15",
    );
    const items4 = await sceneChoices(clip4.file, 0, clip4.source, new Map(), new AbortController().signal, () => {}, {
      words: [{ text: "说完这句我就退场离开。", offsetMs: 300, durationMs: 6800 }],
      starts: [250],
      ends: [7150],
    });
    const tail4 = items4.at(-1)!;
    assert.match(tail4.reason, /长静止尾镜/, "保守抗微抖窗口应识别 12–15s 无词低声能微抖空尾");
    assert.ok(tail4.startMs >= 11_250 && tail4.startMs <= 12_500, `应保护 7.25–11.5s 退场动作后再切空尾，实际起切 ${tail4.startMs}ms`);

    // 1) 未明确要求去片尾停顿时，预算充足下初筛保留尾镜。
    const keepTailChoice = localChoices(makeJob("highlights", [clip4.source], 120_000, "剪成连贯短剧"), structuredClone(items4), []);
    assert.ok(keepTailChoice.order.includes(tail4.id), "未明确要求去片尾空等时初筛不擅自移除尾镜");

    // 2) 明确要求“去掉片尾多余的停顿”且非锁定时，初筛默认移除尾镜但仍留在 items 可一键恢复。
    const trimTailChoice = localChoices(
      makeJob("highlights", [clip4.source], 120_000, "剪成短剧，去掉片尾多余的停顿"),
      structuredClone(items4),
      [],
    );
    assert.ok(!trimTailChoice.order.includes(tail4.id), "明确去片尾空等且非锁定时初筛应默认移除长静止尾");
    assert.ok(trimTailChoice.items.some(c => c.id === tail4.id), "被移除尾镜仍须留在候选列表供一键恢复");

    // 3) 若用户硬锁定该片尾区间（mustKeep），即使要求去片尾空等也必须保留。
    const lockedTailChoice = localChoices(
      makeJob("highlights", [clip4.source], 120_000, "剪成短剧，去掉片尾多余的停顿"),
      structuredClone(items4),
      [{ slot: 0, startMs: tail4.startMs, endMs: tail4.endMs }],
    );
    assert.ok(lockedTailChoice.order.includes(tail4.id), "用户硬锁定的片尾不可被去片尾规则移除");

    // 4) wantsTrimStaticTail 正反例：只认同一分句内明确删减意图，保留/否定及用户原话优先，默认保留。
    assert.equal(wantsTrimStaticTail("去掉重复的动作和片尾多余的停顿"), true);
    assert.equal(wantsTrimStaticTail("片尾多余停顿删掉，保留原声"), true);
    assert.equal(wantsTrimStaticTail("不要剪断对白，去掉片尾空等"), true);
    assert.equal(wantsTrimStaticTail("保留片尾停顿"), false);
    assert.equal(wantsTrimStaticTail("不要剪掉片尾的停顿"), false);
    assert.equal(wantsTrimStaticTail("去掉重复动作，片尾空等保留"), false);
    assert.equal(wantsTrimStaticTail("片尾静止镜头不要删"), false);
    assert.equal(wantsTrimStaticTail("去掉重复动作但别剪掉片尾停顿"), false);
    assert.equal(wantsTrimStaticTail("去掉片尾多余停顿", "片尾空等保留，只剪重复动作"), false);
    assert.equal(wantsTrimStaticTail("剪成短剧，保留原声"), false);
  });

  test("相同动作不同台词：本地回标双方 distinctAudio，无声精选保守护戏或预算下可定位恢复，且模型 required 不升级永久锁定", async () => {
    const fixedPicture = "color=c=#585858:s=320x180:r=8:d=4,drawbox=x=50:y=35:w=110:h=85:color=#d2d2d2:t=fill";
    const setupClip = await makeClip("drama-setup", 4, fixedPicture, "aevalsrc='0.22*sin(2*PI*360*t)*lt(t,3.4)':s=16000:d=4");
    const replyClip = await makeClip("drama-reply", 4, fixedPicture, "aevalsrc='0.22*sin(2*PI*360*t)*lt(t,3.4)':s=16000:d=4");
    const retakeClip = await makeClip("drama-retake", 4, fixedPicture, "aevalsrc='0.22*sin(2*PI*360*t)*lt(t,3.4)':s=16000:d=4");

    const sig = new Map<string, Buffer>();
    const signal = new AbortController().signal;
    const setupItems = await sceneChoices(setupClip.file, 0, setupClip.source, sig, signal, () => {}, {
      words: [{ text: "我把备用钥匙藏在门垫下面了。", offsetMs: 200, durationMs: 2600 }],
      starts: [150],
      ends: [2900],
    });
    const replyItems = await sceneChoices(replyClip.file, 1, replyClip.source, sig, signal, () => {}, {
      words: [{ text: "收到，我拿完文件立刻给你回电话。", offsetMs: 200, durationMs: 2600 }],
      starts: [150],
      ends: [2900],
    });
    const retakeItems = await sceneChoices(retakeClip.file, 2, retakeClip.source, sig, signal, () => {}, {
      words: [{ text: "我把备用钥匙藏在门垫下面了。", offsetMs: 200, durationMs: 2600 }],
      starts: [150],
      ends: [2900],
    });

    const all = [...setupItems, ...replyItems, ...retakeItems];
    assert.equal(all.length, 3);
    assert.equal(all[0]!.distinctAudio, true, "前段铺垫应回标 distinctAudio");
    assert.equal(all[1]!.distinctAudio, true, "后段接话应标 distinctAudio");
    assert.equal(all[1]!.duplicateOf, undefined, "相同动作但对白不同绝不可标 duplicateOf");
    assert.equal(all[2]!.duplicateOf, all[0]!.id, "相同动作且相同对白重拍应标 duplicateOf");
    assert.equal(all[2]!.reviewHint, "repeat");

    const local = localChoices(
      makeJob("highlights", [setupClip.source, replyClip.source, retakeClip.source], 12_000, "剪成连贯短剧，保护对白"),
      structuredClone(all),
      [],
    );
    assert.deepEqual(local.order, [all[0]!.id, all[1]!.id], "本地初筛应保留铺垫与接话，去掉同对白重拍");

    // 1. 无声精选（默认 visual_only）：模型因动作相似试图整条删光前段铺垫，但预算允许 -> 护栏保守保留铺垫、仍删去同对白重拍（不强制全留），且零对白外发。
    const binding = { providerId: "local", modelId: "vision-test", configurationRevisionId: "cfg", connectionId: "conn" };
    const jobFullBudget = makeJob(
      "highlights",
      [setupClip.source, replyClip.source, retakeClip.source],
      12_000,
      "剪成连贯短剧",
      "SECRET_SOURCE_GOAL_DO_NOT_SEND",
    );
    const visualOnlyRes = await judgeSelection(
      jobFullBudget,
      structuredClone(all),
      binding,
      async (_m, brief) => {
        assert.ok(!brief.includes("备用钥匙"), "默认无声路径严禁发送对白原文");
        assert.ok(!brief.includes("拿完文件"), "默认无声路径严禁发送对白原文");
        assert.ok(!brief.includes("SECRET_SOURCE_GOAL"), "严禁暗发 sourceGoal");
        assert.ok(!brief.includes("drama-setup.mp4"), "严禁泄露文件名");
        // 模拟模型误将铺垫（slot 0）删掉、只留接话（slot 1）并标 required=true。
        return JSON.stringify([
          { id: all[0]!.id, label: "人物站立看镜头", reason: "与第二段动作重复", keep: false, required: false, position: 0 },
          { id: all[1]!.id, label: "人物站立接话", reason: "动作完整", keep: true, required: true, position: 1 },
          { id: all[2]!.id, label: "人物站立重拍", reason: "重复", keep: false, required: false, position: 0 },
        ]);
      },
      slot => [setupClip.file, replyClip.file, retakeClip.file][slot]!,
      () => {},
      signal,
    );
    assert.equal(visualOnlyRes.semanticScope, "visual_only");
    assert.deepEqual(visualOnlyRes.order, [all[0]!.id, all[1]!.id], "无声护栏应保守保住被误删的独特对白铺垫，同时不强制保留重拍");
    assert.equal(visualOnlyRes.items[1]!.locked, false, "模型 required=true 不得升级成用户永久 locked");
    assert.equal(visualOnlyRes.items[1]!.modelRecommended, true, "模型建议保留应记入非锁定 modelRecommended");
    assert.match(visualOnlyRes.summary, /保守保留/);

    // 2. 预算紧张（仅 4s）无法同时塞下两段时：不得超预算强留，改为可定位可恢复的 fact 核对项。
    const tightRes = await judgeSelection(
      makeJob("highlights", [setupClip.source, replyClip.source, retakeClip.source], 4_000, "4 秒预告"),
      structuredClone(all),
      binding,
      async () => JSON.stringify([
        { id: all[0]!.id, label: "人物站立前段", reason: "动作相似", keep: false, required: false, position: 0 },
        { id: all[1]!.id, label: "人物站立后段", reason: "保留此段", keep: true, required: false, position: 1 },
        { id: all[2]!.id, label: "重拍", reason: "重复", keep: false, required: false, position: 0 },
      ]),
      slot => [setupClip.file, replyClip.file, retakeClip.file][slot]!,
      () => {},
      signal,
    );
    assert.deepEqual(tightRes.order, [all[1]!.id], "预算受限时不得强留超预算");
    assert.equal(tightRes.items[0]!.reviewHint, "fact", "受预算未保留的独特对白应标 fact 供界面定位与一键恢复");
    assert.match(tightRes.items[0]!.reason, /定位回听.*恢复/);

    // 3. 多批跨批去重时，前批模型自标 required=true（非用户硬锁）不反杀 compose 去重，同时用户硬锁（locked=true）仍强制保护。
    const multiItems: EditCandidate[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `v${idx < 4 ? 0 : 1}-${(idx % 4) * 1000}`,
      slot: idx < 4 ? 0 : 1,
      startMs: (idx % 4) * 1000,
      endMs: (idx % 4) * 1000 + 1000,
      frameMs: (idx % 4) * 1000 + 500,
      kind: "scene",
      label: `镜头 ${idx + 1}`,
      reason: "曝光正常",
      quality: 80,
      audioState: "ambient",
      locked: idx === 0,
      ...(idx === 0 ? { requiredRange: true } : {}),
    }));
    const multiRes = await judgeSelection(
      makeJob("highlights", [setupClip.source, replyClip.source], 6_000, "跨批去重"),
      multiItems,
      binding,
      async (_m, brief) => {
        const payload = JSON.parse(brief.split("\n").at(-1)!);
        if (payload.times) {
          // compose 保留用户硬锁 v0-0，删掉前批模型自标 required=true 的 v0-1000（非用户锁）。
          return JSON.stringify({ order: ["v0-0", "v1-0"], required: ["v0-0", "v1-0"], summary: "跨批去重保留两段" });
        }
        return JSON.stringify(
          payload.candidates.map((c: { id: string }, i: number) => ({
            id: c.id,
            label: `动作 ${c.id}`,
            reason: "局部判断",
            keep: true,
            required: c.id === "v0-0" || c.id === "v0-1000",
            position: i + 1,
          })),
        );
      },
      () => setupClip.file,
      () => {},
      signal,
    );
    assert.deepEqual(multiRes.order, ["v0-0", "v1-0"], "compose 应可去掉前批模型随手标的 required 项");
    assert.equal(multiRes.items[0]!.locked, true, "用户硬必留必须保持 locked=true");
    assert.equal(multiRes.items[4]!.locked, false, "compose 标的 required 不得把非用户锁段升级为 locked=true");
    assert.equal(multiRes.items[4]!.modelRecommended, true);
  });

  test("整源含 uncertain+非空对白被无声模型全删：原子恢复完整上下文、超预算绝不单补孤词且报告未保全；4 路已全用不退化全留", async () => {
    const clip = await makeClip("four-way-base", 15, "testsrc2=s=320x180:r=8:d=15", "sine=f=440:r=16000:d=15");
    const sources: EditSource[] = [0, 1, 2, 3].map(slot => ({
      ...clip.source,
      ref: { artifactId: `art-s${slot}`, revisionId: `rev-s${slot}` },
      name: `take_${slot + 1}.mp4`,
      blobId: `blob-s${slot}`,
      previewBlobId: `blob-s${slot}`,
      durationMs: slot === 0 ? 10_000 : 15_000,
    }));
    // 复现实测第 3 路（slot 2）：0–7.68s（uncertain + 大量真实字）、7.68–13.75s（uncertain + 大量真实字）、13.75–15.0s（明确短词）。
    const fourWayItems: EditCandidate[] = [
      { id: "v0-0", slot: 0, startMs: 0, endMs: 10_000, frameMs: 5000, kind: "scene", label: "镜头 1", reason: "本地检出对白", quality: 88, audioState: "speech", dialogue: "第一路开场对白。", locked: false },
      { id: "v1-0", slot: 1, startMs: 0, endMs: 10_000, frameMs: 5000, kind: "scene", label: "镜头 2", reason: "本地检出对白", quality: 88, audioState: "speech", dialogue: "第二路承接对白。", locked: false },
      { id: "v1-10000", slot: 1, startMs: 10_000, endMs: 15_000, frameMs: 12_500, kind: "scene", label: "镜头 3", reason: "曝光正常", quality: 75, audioState: "ambient", locked: false },
      { id: "v2-0", slot: 2, startMs: 0, endMs: 7680, frameMs: 3840, kind: "scene", label: "镜头 4", reason: "本地检出对白但部分识音存疑，请回听核对", quality: 86, audioState: "speech_unverified", reviewHint: "low_confidence", dialogue: "第三路前段铺垫有很多真实台词交代起因。", locked: false },
      { id: "v2-7680", slot: 2, startMs: 7680, endMs: 13_750, frameMs: 10_700, kind: "scene", label: "镜头 5", reason: "本地检出对白但部分识音存疑，请回听核对", quality: 86, audioState: "speech_unverified", reviewHint: "low_confidence", dialogue: "第三路中段继续解释为什么必须现在出发。", locked: false },
      { id: "v2-13750", slot: 2, startMs: 13_750, endMs: 15_000, frameMs: 14_300, kind: "scene", label: "镜头 6", reason: "本地检出对白", quality: 85, audioState: "speech", dialogue: "走吧。", locked: false },
      { id: "v3-0", slot: 3, startMs: 0, endMs: 10_000, frameMs: 5000, kind: "scene", label: "镜头 7", reason: "本地检出对白", quality: 88, audioState: "speech", dialogue: "第四路回应接话。", locked: false },
      { id: "v3-10000", slot: 3, startMs: 10_000, endMs: 15_000, frameMs: 12_500, kind: "scene", label: "尾镜 8", reason: "长静止尾镜（无明显动作与原声），待核对", quality: 25, audioState: "silent", reviewHint: "low_confidence", locked: false },
    ];
    const binding = { providerId: "local", modelId: "vision-test", configurationRevisionId: "cfg", connectionId: "conn" };
    const signal = new AbortController().signal;

    // 1. 预算足够（60s），无声模型丢弃整个第 3 路（slot 2 全删）-> 必须原子捞回第 3 路全部三段完整对白上下文，而不是只补 13.75–15s 孤词！
    //    同时第 2 路的非对白多余段 v1-10000 与第 4 路静止尾镜 v3-10000 仍保持被删，绝不退化成全留。
    const atomicRestored = await judgeSelection(
      makeJob("highlights", sources, 60_000, "剪成连贯短剧"),
      structuredClone(fourWayItems),
      binding,
      async (_m, brief) => {
        const payload = JSON.parse(brief.split("\n").at(-1)!);
        if (payload.times) {
          return JSON.stringify({
            order: ["v0-0", "v1-0", "v3-0"],
            required: [],
            summary: "去掉动作相似的来源 3 及尾镜。",
          });
        }
        return JSON.stringify(
          payload.candidates.map((c: { id: string }, i: number) => ({
            id: c.id,
            label: `镜头 ${c.id}`,
            reason: "无声画面判断",
            keep: ["v0-0", "v1-0", "v3-0"].includes(c.id),
            required: false,
            position: ["v0-0", "v1-0", "v3-0"].includes(c.id) ? i + 1 : 0,
          })),
        );
      },
      () => clip.file,
      () => {},
      signal,
    );
    assert.deepEqual(
      atomicRestored.order,
      ["v0-0", "v1-0", "v2-0", "v2-7680", "v2-13750", "v3-0"],
      "整条第 3 路被删时必须按完整对白上下文原子捞回（含 uncertain+非空文字），且不恢复多余段 v1-10000 和尾镜 v3-10000",
    );
    assert.equal(atomicRestored.items.find(c => c.id === "v2-0")!.locked, false, "保守恢复段不得锁死，用户可自选删除");
    assert.equal(atomicRestored.items.find(c => c.id === "v2-7680")!.locked, false);
    assert.equal(atomicRestored.items.find(c => c.id === "v2-13750")!.locked, false);

    // 2. 预算仅 35s（已有 30s，剩余 5s < 第 3 路完整上下文 15s，但 5s > 1.25s 尾词）->
    //    绝不可只补最后 1.25s 孤词 v2-13750！必须整组不补，明确在摘要报告来源 3 未保全，三段均标 fact 供定位恢复。
    const atomicTight = await judgeSelection(
      makeJob("highlights", sources, 35_000, "35 秒紧凑版"),
      structuredClone(fourWayItems),
      binding,
      async (_m, brief) => {
        const payload = JSON.parse(brief.split("\n").at(-1)!);
        if (payload.times) {
          return JSON.stringify({ order: ["v0-0", "v1-0", "v3-0"], required: [], summary: "仅保留三段。" });
        }
        return JSON.stringify(
          payload.candidates.map((c: { id: string }, i: number) => ({
            id: c.id,
            label: `镜头 ${c.id}`,
            reason: "无声画面判断",
            keep: ["v0-0", "v1-0", "v3-0"].includes(c.id),
            required: false,
            position: ["v0-0", "v1-0", "v3-0"].includes(c.id) ? i + 1 : 0,
          })),
        );
      },
      () => clip.file,
      () => {},
      signal,
    );
    assert.deepEqual(atomicTight.order, ["v0-0", "v1-0", "v3-0"], "完整上下文容纳不下时绝不可只补最后 1.25s 孤词 v2-13750");
    assert.match(atomicTight.summary, /来源 3 整条含对白上下文.*未能保全.*未单独补入孤立尾词/);
    for (const id of ["v2-0", "v2-7680", "v2-13750"]) {
      assert.equal(atomicTight.items.find(c => c.id === id)!.reviewHint, "fact", `${id} 应标 fact 供定位回听恢复`);
    }

    // 3. 线上模型视觉版已实际使用全部 4 路（仅主动删去部分非 distinctAudio 片段）-> 不退化成每路全保留！
    const usedAllFour = await judgeSelection(
      makeJob("highlights", sources, 60_000, "4 路精简版"),
      structuredClone(fourWayItems),
      binding,
      async (_m, brief) => {
        const payload = JSON.parse(brief.split("\n").at(-1)!);
        if (payload.times) {
          return JSON.stringify({
            order: ["v0-0", "v1-0", "v2-0", "v3-0"],
            required: [],
            summary: "4 路各取主镜，删去冗余段和尾镜。",
          });
        }
        return JSON.stringify(
          payload.candidates.map((c: { id: string }, i: number) => ({
            id: c.id,
            label: `镜头 ${c.id}`,
            reason: "无声画面判断",
            keep: ["v0-0", "v1-0", "v2-0", "v3-0"].includes(c.id),
            required: false,
            position: ["v0-0", "v1-0", "v2-0", "v3-0"].includes(c.id) ? i + 1 : 0,
          })),
        );
      },
      () => clip.file,
      () => {},
      signal,
    );
    assert.deepEqual(
      usedAllFour.order,
      ["v0-0", "v1-0", "v2-0", "v3-0"],
      "4 路均已有入选镜头时，不得因为存在其他对白段就退化成每路全保留",
    );
  });

  test("EditService 全链路：路由幂等、ASR 缓存与降级/取消/禁吞未知异常、联合精选边界/旁路防泄密/重启清授权与分割保留模型来源", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "edit-dialogue-svc-"));
    const runtime = await buildLocalRuntime(dir);
    const { service, database: db } = runtime;
    const production = runtime.production!;
    const ownerId = "local-owner";
    const now = "2026-12-13T12:00:00.000Z";
    const scope = { ownerId, conversationId: service.createConversation(ownerId, { commandId: "conv-dlg", title: "短剧对白" }).conversation.id };
    const binding = { providerId: "vision-fixture", modelId: "drama-judge", configurationRevisionId: "cfg-1", connectionId: "conn-1" };

    const seedMedia = async (id: string, durationSec: number, picture: string, audio: string) => {
      const file = path.join(dir, `${id}.mp4`);
      await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", audio, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
      const blob = await production.blobs.persistFromFileAsync(ownerId, scope.conversationId, file, "video/mp4", durationSec * 1000);
      db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',0,?,?,?)")
        .run(id, scope.conversationId, ownerId, `SECRET_FILE_${id}.mp4`, nextSeq(db, "artifacts", scope.conversationId), now, now);
      const row = insertRevision(db, now, getArtifactRow(db, ownerId, id)!, null, {
        title: `SECRET_FILE_${id}.mp4`,
        kind: "video",
        content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: durationSec * 1000 },
      }, null, "user_upload");
      return { artifactId: id, revisionId: row.id };
    };

    const newWorkReq = (text: string) => {
      const next = seedConfirmedWork(db, now, scope);
      const reqId = db.prepare("SELECT id FROM requests ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
      db.prepare("UPDATE requests SET text=?, model_binding_json=? WHERE id=?").run(text, JSON.stringify(binding), reqId);
      return { workId: next.workId, requestId: reqId };
    };

    const waitJob = async (edits: EditService, jobId: string) => {
      for (let i = 0; i < 300; i++) {
        const current = edits.read(scope, jobId);
        if (current.state === "ready" || current.state === "failed" || current.state === "cancelled") return current;
        await delay(20);
      }
      throw new Error("等待剪辑任务超时");
    };

    t.after(async () => {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    });

    const fixedPic = "color=c=#585858:s=320x180:r=8:d=4,drawbox=x=40:y=30:w=120:h=90:color=#cccccc:t=fill";
    const s1 = await seedMedia("clip1", 4, fixedPic, "aevalsrc='0.2*sin(2*PI*400*t)*lt(t,3.4)':s=16000:d=4");
    // 画面保持视觉近似（同构图），仅以轻微不同音频生成独立原件 blob（避免同文件重复选择冲突）。
    const s2 = await seedMedia("clip2", 4, fixedPic, "aevalsrc='0.2*sin(2*PI*405*t)*lt(t,3.4)':s=16000:d=4");
    const s3 = await seedMedia("clip3", 4, "color=c=#204060:s=320x180:r=8:d=4", "anullsrc=r=16000:cl=mono:d=4");

    // 1. 路由纠正 + 幂等 + 本地 ASR 复用 + 无字幕产物 + 双路径外发 + 旁路防泄密 + 分割保留模型来源。
    let transcribeCalls = 0;
    const judgeLog: Array<{ brief: string; imageCount: number }> = [];
    const edits = new EditService(
      db,
      () => now,
      new EventHub(),
      production,
      async file => {
        transcribeCalls++;
        if (file.endsWith(production.blobs.get(ownerId, (service.readRevision(ownerId, s1.artifactId, s1.revisionId).content as { blobId: string }).blobId).digest)) {
          return { words: [{ text: "秘钥放抽屉里了。", offsetMs: 200, durationMs: 2400 }], starts: [150], ends: [2700] };
        }
        if (file.endsWith(production.blobs.get(ownerId, (service.readRevision(ownerId, s2.artifactId, s2.revisionId).content as { blobId: string }).blobId).digest)) {
          return { words: [{ text: "好我拿完就回你。", offsetMs: 200, durationMs: 2400 }], starts: [150], ends: [2700] };
        }
        return { words: [], starts: [], ends: [] };
      },
      async (_model, brief, images, _signal, beforeTransfer) => {
        beforeTransfer!();
        judgeLog.push({ brief, imageCount: images.length });
        const payload = JSON.parse(brief.split("\n").at(-1)!);
        return JSON.stringify(
          payload.candidates.map((c: { id: string; dialogue?: string }, i: number) => ({
            id: c.id,
            // 故意让联合精选返回含跨区间引用的 label，用于验证后续重选更小范围及 visual_only 均会清洗 label 为中性。
            label: c.dialogue ? `带对白跨区引用_OTHER_RANGE:${c.dialogue}` : `镜头 ${i + 1}`,
            reason: "测试模型理由",
            keep: true,
            required: i === 0,
            position: i + 1,
          })),
        );
      },
    );

    try {
      const dramaUserText = "这几段是同一场戏，帮我剪成连贯短剧，去掉重复的动作和片尾多余的停顿，保留原声别剪断对白，前后接话要听懂。";
      const w1 = newWorkReq(dramaUserText);
      const created = edits.suggest(scope, w1.requestId, {
        action: "suggest",
        mode: "speech", // 模拟模型误选 speech
        workId: w1.workId,
        goal: "剪成连贯短剧，保留原声与接话",
        targetMs: 12_000,
        sources: [s1, s2, s3],
      });
      assert.equal(created.mode, "highlights", "多段同场戏短剧误选 speech 必须自动纠正为 highlights");
      // 幂等重放：相同 requestId 再次传 mode="speech" 必须返回同一任务而不报 IDEMPOTENCY_CONFLICT。
      const replayed = edits.suggest(scope, w1.requestId, {
        action: "suggest",
        mode: "speech",
        workId: w1.workId,
        goal: "剪成连贯短剧，保留原声与接话",
        targetMs: 12_000,
        sources: [s1, s2, s3],
      });
      assert.equal(replayed.id, created.id);

      const ready1 = await waitJob(edits, created.id);
      assert.equal(ready1.state, "ready", ready1.stage);
      assert.equal(ready1.decision!.captions.length, 0, "实拍模式本地 ASR 不应注册正式字幕审阅产物");
      assert.equal(ready1.decision!.asrStatus, "ready");
      assert.equal(ready1.decision!.semanticScope, "none");
      assert.equal(ready1.decision!.items[0]!.dialogue, "秘钥放抽屉里了。");
      assert.equal(ready1.decision!.items[1]!.dialogue, "好我拿完就回你。");
      assert.equal(ready1.decision!.items[2]!.dialogue, undefined);
      assert.equal(ready1.decision!.items[0]!.distinctAudio, true);
      assert.equal(ready1.decision!.items[1]!.distinctAudio, true);
      assert.equal(transcribeCalls, 3);

      // 旁路防泄密 1：edit_video(read) 绝不返回对白摘录、label、reason、summary。
      db.prepare("UPDATE requests SET state='running', delivery_closed=0 WHERE id=?").run(w1.requestId);
      const businessTools = new BusinessTools(db, () => now, () => ({} as never), undefined, production.blobs, undefined, production, undefined, false, undefined, edits);
      const reqRow = db.prepare("SELECT id, message_id, execution_epoch FROM requests WHERE id=?").get(w1.requestId) as { id: string; message_id: string; execution_epoch: number };
      const piTools = buildAgentTools({ current: {
        actorId: ownerId,
        conversationId: scope.conversationId,
        requestId: reqRow.id,
        executionEpoch: reqRow.execution_epoch,
        actionSourceMessageId: reqRow.message_id,
        target: null,
      } }, businessTools);
      const editVideoTool = piTools.find(tool => tool.name === "edit_video")!;
      const readMeta = await editVideoTool.execute("tc-1", { action: "read", jobId: ready1.id }, new AbortController().signal, undefined as never, undefined as never);
      const readText = JSON.stringify(readMeta);
      assert.ok(!readText.includes("秘钥放抽屉里了") && !readText.includes("好我拿完就回你"), "edit_video read 严禁泄露对白原文");

      // 边界校验：range 只含无对白片段时选择 visual_and_dialogue 必须拒绝且零外发。
      await assert.rejects(
        edits.command(scope, ready1.id, {
          commandId: "bad-no-dialogue-range",
          expectedRevision: ready1.revision,
          action: "analyze_content",
          plan: ready1.decision!.plan,
          captions: [],
          model: binding,
          allowTransfer: true,
          contentScope: "visual_and_dialogue",
          range: { first: 2, last: 2 },
        }),
        { code: "INVALID_INPUT" },
      );
      assert.equal(judgeLog.length, 0);

      // 1a. 旧请求（缺省不传 contentScope）必须走 visual_only，零对白外发、零 sourceGoal、零文件名。
      await edits.command(scope, ready1.id, {
        commandId: "legacy-visual-only",
        expectedRevision: ready1.revision,
        action: "analyze_content",
        plan: ready1.decision!.plan,
        captions: [],
        model: binding,
        allowTransfer: true,
      });
      const v2 = await waitJob(edits, ready1.id);
      assert.equal(v2.state, "ready", v2.stage);
      assert.equal(v2.decision!.semantic, true);
      assert.equal(v2.decision!.semanticScope, "visual_only");
      assert.equal(judgeLog.length, 1);
      assert.ok(!judgeLog[0]!.brief.includes("秘钥放抽屉里了") && !judgeLog[0]!.brief.includes("好我拿完就回你"));
      assert.ok(!judgeLog[0]!.brief.includes("SECRET_FILE_"));
      assert.ok(!judgeLog[0]!.brief.includes(dramaUserText));
      assert.equal(v2.decision!.items[0]!.locked, false, "模型 required 不升级永久 locked");
      assert.equal(v2.decision!.items[0]!.modelRecommended, true);

      // 1b. 显式授权 visual_and_dialogue（仅 range [0..0]）：只发范围内精确对白，不发范围外对白。
      await edits.command(scope, v2.id, {
        commandId: "explicit-joint-r0",
        expectedRevision: v2.revision,
        action: "analyze_content",
        plan: v2.decision!.plan,
        captions: [],
        model: binding,
        allowTransfer: true,
        contentScope: "visual_and_dialogue",
        range: { first: 0, last: 0 },
      });
      const v3 = await waitJob(edits, v2.id);
      assert.equal(v3.state, "ready", v3.stage);
      assert.equal(judgeLog.length, 2);
      assert.equal(judgeLog[1]!.imageCount, 3, "range [0..0] 只发 1 段 × 3 张图");
      assert.ok(judgeLog[1]!.brief.includes("秘钥放抽屉里了"), "范围内对白随联合授权精确发送");
      assert.ok(!judgeLog[1]!.brief.includes("好我拿完就回你"), "范围外对白绝不可外发");

      // 1c. 全范围显式授权 visual_and_dialogue 后，方案 markdown 产物不泄露模型摘要且 read_artifact 标 privateEditMedia=true。
      await edits.command(scope, v3.id, {
        commandId: "explicit-joint-all",
        expectedRevision: v3.revision,
        action: "analyze_content",
        plan: v3.decision!.plan,
        captions: [],
        model: binding,
        allowTransfer: true,
        contentScope: "visual_and_dialogue",
      });
      const v4 = await waitJob(edits, v3.id);
      assert.equal(v4.decision!.semantic, true);
      assert.equal(v4.decision!.semanticScope, "visual_and_dialogue");
      const planRev = service.readRevision(ownerId, v4.decision!.plan.artifactId, v4.decision!.plan.revisionId);
      assert.equal(planRev.content.format, "markdown");
      assert.match(planRev.content.text, /已按授权完成「画面\+对白」联合精选/);
      assert.ok(!planRev.content.text.includes("秘钥放抽屉里了"));
      const readArtifactTool = piTools.find(tool => tool.name === "read_artifact")!;
      const readRes = await readArtifactTool.execute("tc-ra", {
        artifactId: v4.decision!.plan.artifactId,
        revisionId: v4.decision!.plan.revisionId,
      }, new AbortController().signal, undefined as never, undefined as never);
      assert.equal((readRes.details as { privateEditMedia?: boolean }).privateEditMedia, true, "选段方案读回必须标记 privateEditMedia 防止历史上下文重复携带");

      // 1d-0. 旁路防泄密（项 C）：全范围联合精选 v4 后再重选更小范围 range [0..0] 联合精选，
      //       候选 label 必须同样清洗为中性镜头号，不得串带前次全范围改写的 label（如跨区引用）！
      await edits.command(scope, v4.id, {
        commandId: "narrower-joint-after-full",
        expectedRevision: v4.revision,
        action: "analyze_content",
        plan: v4.decision!.plan,
        captions: [],
        model: binding,
        allowTransfer: true,
        contentScope: "visual_and_dialogue",
        range: { first: 0, last: 0 },
      });
      const v4b = await waitJob(edits, v4.id);
      const narrowerJointPayload = JSON.parse(judgeLog.at(-1)!.brief.split("\n").at(-1)!);
      assert.equal(narrowerJointPayload.candidates.length, 1);
      assert.equal(narrowerJointPayload.candidates[0].label, "镜头 1", "联合精选重选更小范围时候选 label 也必须清洗为中性镜头号");
      assert.ok(!judgeLog.at(-1)!.brief.includes("带对白跨区引用_OTHER_RANGE"), "重选更小范围不得通过前次 label 串入其他区间信息");
      assert.ok(!judgeLog.at(-1)!.brief.includes("好我拿完就回你"), "更小范围联合精选严禁外发范围外对白");

      // 1d. 旁路防泄密 2：从联合精选切回 visual_only 时必须清洗 label，零对白外发！
      await edits.command(scope, v4b.id, {
        commandId: "downgrade-to-visual-only",
        expectedRevision: v4b.revision,
        action: "analyze_content",
        plan: v4b.decision!.plan,
        captions: [],
        model: binding,
        allowTransfer: true,
        contentScope: "visual_only",
      });
      const v5 = await waitJob(edits, v4b.id);
      assert.equal(v5.decision!.semanticScope, "visual_only");
      const lastVisualBrief = judgeLog.at(-1)!.brief;
      assert.ok(!lastVisualBrief.includes("秘钥放抽屉里了") && !lastVisualBrief.includes("好我拿完就回你"),
        "从联合精选切回仅画面精选时，前次改写过的 label 绝不能旁路带出对白");

      // 1e. 分割（#5 最小修复）：基于模型精选版分割后，semantic=false 但保留原模型 semanticScope，且分割半段清除错位 dialogue；用户自选删去恢复段仍有效。
      const v6 = await edits.command(scope, v5.id, {
        commandId: "split-after-model",
        expectedRevision: v5.revision,
        action: "split",
        candidateId: v5.decision!.items[0]!.id,
        atMs: 2000,
      });
      assert.equal(v6.decision!.semantic, false, "新分割边界未经模型分析，semantic 必须为 false");
      assert.equal(v6.decision!.semanticScope, "visual_only", "应保留原稿模型精选来源而非退回纯本地初筛");
      assert.equal(v6.decision!.items[0]!.dialogue, undefined, "人工切开的半段不误套整段对白");
      assert.equal(v6.decision!.items[1]!.dialogue, undefined);
      const v7 = await edits.command(scope, v6.id, {
        commandId: "user-drop-unpinned",
        expectedRevision: v6.revision,
        action: "revise",
        order: v6.decision!.order.filter(id => id !== v6.decision!.items[0]!.id),
        locked: [],
      });
      assert.ok(!v7.decision!.order.includes(v6.decision!.items[0]!.id), "非用户锁定的片段应允许用户自选删除");

      // 1f. 第二次同素材短剧任务复用 edit_speech 缓存，不重复调用 transcribe。
      const w2 = newWorkReq("这两段同场戏剪成短剧，保住对白");
      const cachedJob = edits.suggest(scope, w2.requestId, {
        action: "suggest",
        mode: "highlights",
        workId: w2.workId,
        goal: "同场戏短剧保护对白",
        targetMs: 10_000,
        sources: [s1, s2],
      });
      const ready2 = await waitJob(edits, cachedJob.id);
      assert.equal(ready2.state, "ready");
      assert.equal(ready2.cacheHits, 2, "同素材应复用 edit_speech 缓存");
      assert.equal(transcribeCalls, 3, "命中缓存不应再次调用 transcribe");
    } finally {
      await edits.close();
    }

    // 2. 重启恢复：在途 visual_and_dialogue 授权必须清零并升 revision，绝不自动重发。
    const wRestart = newWorkReq("两段同场戏短剧，保护对白");
    const restartEdits = new EditService(db, () => now, new EventHub(), production, async () => {
      throw new Error("命中缓存不应调用");
    }, async () => {
      throw new Error("重启后绝不自动重发");
    });
    const rJob = restartEdits.suggest(scope, wRestart.requestId, {
      action: "suggest",
      mode: "highlights",
      workId: wRestart.workId,
      goal: "短剧对白",
      targetMs: 10_000,
      sources: [s1, s2],
    });
    const rReady = await waitJob(restartEdits, rJob.id);
    await restartEdits.close();
    // 模拟已落盘 queued + contentConsent(visual_and_dialogue) 时进程崩溃重启。
    const paused = {
      ...rReady,
      state: "queued",
      stage: "等待内容判断",
      contentConsent: {
        commandId: "interrupted-cmd",
        plan: rReady.decision!.plan,
        captions: [],
        contentScope: "visual_and_dialogue",
      },
    };
    const { decision: _d, ...pausedSummary } = paused;
    db.prepare("UPDATE edit_jobs SET state='queued', job_json=? WHERE id=?").run(JSON.stringify(pausedSummary), rReady.id);
    let resentAfterRestart = 0;
    const afterRestart = new EditService(db, () => now, new EventHub(), production, undefined, async () => {
      resentAfterRestart++;
      return "[]";
    });
    try {
      afterRestart.start();
      await delay(80);
      const recovered = afterRestart.read(scope, rReady.id);
      assert.equal(recovered.state, "ready");
      assert.equal(recovered.contentConsent, undefined, "重启后必须清除挂起授权");
      assert.ok(recovered.revision > rReady.revision, "重启后应递增 revision 防止旧页误重放");
      assert.equal(resentAfterRestart, 0, "重启绝不可自动重发模型请求");
    } finally {
      await afterRestart.close();
    }

    // 3. 本地 ASR 不可用 / 并发占满降级保普通路径；未知异常绝不吞没；取消立即中止。
    const sFresh1 = await seedMedia("fresh1", 4, fixedPic, "aevalsrc='0.2*sin(2*PI*330*t)*lt(t,3.4)':s=16000:d=4");
    const sFresh2 = await seedMedia("fresh2", 4, fixedPic, "aevalsrc='0.2*sin(2*PI*550*t)*lt(t,3.4)':s=16000:d=4");

    // 3a. CAPABILITY_UNAVAILABLE 降级
    const wDegrade = newWorkReq("两段同场戏短剧，保护对白");
    const degradeEdits = new EditService(db, () => now, new EventHub(), production, async () => {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "本地识音模型尚未安装。");
    });
    try {
      const dj = degradeEdits.suggest(scope, wDegrade.requestId, {
        action: "suggest",
        mode: "highlights",
        workId: wDegrade.workId,
        goal: "短剧对白",
        targetMs: 10_000,
        sources: [sFresh1, sFresh2],
      });
      const dReady = await waitJob(degradeEdits, dj.id);
      assert.equal(dReady.state, "ready", "本地识音不可用必须保住普通画面初筛");
      assert.equal(dReady.decision!.asrStatus, "unavailable");
      assert.match(dReady.decision!.asrNote ?? "", /本地识音模型尚未安装.*无对白文字依据/);
    } finally {
      await degradeEdits.close();
    }

    // 3b. 未知异常绝不吞没
    const wBoom = newWorkReq("两段同场戏短剧，保护对白");
    const boomEdits = new EditService(db, () => now, new EventHub(), production, async () => {
      throw new TypeError("unexpected-asr-crash");
    });
    try {
      const bj = boomEdits.suggest(scope, wBoom.requestId, {
        action: "suggest",
        mode: "highlights",
        workId: wBoom.workId,
        goal: "短剧对白",
        targetMs: 10_000,
        sources: [sFresh1, sFresh2],
      });
      const bDone = await waitJob(boomEdits, bj.id);
      assert.equal(bDone.state, "failed", "未知异常绝不可被吞没成降级成功");
    } finally {
      await boomEdits.close();
    }

    // 3c. 取消立即中止正在运行的本地识音
    const wCancel = newWorkReq("两段同场戏短剧，保护对白");
    let asrAborted = false;
    let asrStartedResolve: (() => void) | null = null;
    const asrStarted = new Promise<void>(resolve => { asrStartedResolve = resolve; });
    const cancelEdits = new EditService(db, () => now, new EventHub(), production, async (_file, sig) => {
      asrStartedResolve?.();
      return await new Promise<SpeechTiming>((_resolve, reject) => {
        sig?.addEventListener("abort", () => {
          asrAborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    });
    try {
      const cj = cancelEdits.suggest(scope, wCancel.requestId, {
        action: "suggest",
        mode: "highlights",
        workId: wCancel.workId,
        goal: "短剧对白",
        targetMs: 10_000,
        sources: [sFresh1, sFresh2],
      });
      await asrStarted;
      const stopped = await cancelEdits.command(scope, cj.id, {
        action: "cancel",
        commandId: "cancel-during-asr",
        expectedRevision: cj.revision,
      });
      assert.equal(stopped.state, "cancelled");
      await delay(50);
      assert.equal(asrAborted, true, "取消分析必须立即中止在途本地识音信号");
    } finally {
      await cancelEdits.close();
    }

    // 3d. 超字数硬上限拒绝联合精选（零出站）。
    const wOver = newWorkReq("两段同场戏短剧，保护对白");
    const overEdits = new EditService(db, () => now, new EventHub(), production, async () => ({
      words: [{ text: "测试", offsetMs: 100, durationMs: 500 }],
      starts: [100],
      ends: [600],
    }), async () => {
      throw new Error("超限不应发起模型请求");
    });
    try {
      const oj = overEdits.suggest(scope, wOver.requestId, {
        action: "suggest",
        mode: "highlights",
        workId: wOver.workId,
        goal: "短剧对白",
        targetMs: 10_000,
        sources: [s1, s2],
      });
      const oReady = await waitJob(overEdits, oj.id);
      // 注入 25 段各 280 字（共 7000 > 6000）不可变快照验证服务端硬上限拒绝。
      const bigDecision = structuredClone(oReady.decision!);
      bigDecision.items = Array.from({ length: 25 }, (_, i) => ({
        ...bigDecision.items[0]!,
        id: `v0-${i * 100}`,
        startMs: i * 100,
        endMs: i * 100 + 100,
        dialogue: "字".repeat(280),
      })) as typeof bigDecision.items;
      assert.ok(25 * 280 > HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS);
      db.prepare("UPDATE edit_decisions SET decision_json=? WHERE job_id=? AND version=?")
        .run(JSON.stringify(bigDecision), oReady.id, bigDecision.revision);
      await assert.rejects(
        overEdits.command(scope, oReady.id, {
          commandId: "over-char-limit",
          expectedRevision: oReady.revision,
          action: "analyze_content",
          plan: bigDecision.plan,
          captions: [],
          model: binding,
          allowTransfer: true,
          contentScope: "visual_and_dialogue",
        }),
        /超过单次授权上限/,
      );
    } finally {
      await overEdits.close();
    }
  });

  test("审计 ①②③ 与分割缺对白回归：同场戏意图、splitScenes 首轮词时间重投影、44字分割低置信护源、>66 局部精选与改画幅透传 semanticScope", async t => {
    // 审计 ①：HIGHLIGHTS_DIALOGUE_INTENT 覆盖同一场戏/同场戏/情景剧，不误伤普通风景。
    assert.equal(wantsHighlightsDialogue("这四段是同一场戏，帮我剪连贯"), true);
    assert.equal(wantsHighlightsDialogue("同场戏多机位"), true);
    assert.equal(wantsHighlightsDialogue("情景剧剪辑"), true);
    assert.equal(wantsHighlightsDialogue("海边日落风景空镜"), false);

    // 审计 ①：整路判定允许 speech_unverified（含无 dialogue 的分割半段）；已留部分非 distinctAudio 保持可删。
    const fixedPic = "color=c=#585858:s=320x180:r=8:d=4,drawbox=x=50:y=35:w=110:h=85:color=#d2d2d2:t=fill";
    const c1 = await makeClip("audit-slot-0", 4, fixedPic, "aevalsrc='0.2*sin(2*PI*360*t)*lt(t,3.5)':s=16000:d=4");
    const c2 = await makeClip("audit-slot-1", 4, fixedPic, "aevalsrc='0.2*sin(2*PI*480*t)*lt(t,3.5)':s=16000:d=4");
    const splitItems: EditCandidate[] = [
      { id: "v0-0", slot: 0, startMs: 0, endMs: 2000, kind: "scene", label: "镜头 1", reason: "保留段", quality: 75, audioState: "ambient", frameMs: 1000, locked: false },
      { id: "v0-2000", slot: 0, startMs: 2000, endMs: 4000, kind: "scene", label: "镜头 2", reason: "同源可删波动音段", quality: 72, audioState: "speech_unverified", frameMs: 3000, locked: false },
      { id: "v1-0", slot: 1, startMs: 0, endMs: 2000, kind: "scene", label: "分割片段 · 镜头 3", reason: "原段含 44 字本地对白，人工分割后未附对白摘录，请回听核对新切点与台词完整度", quality: 74, audioState: "speech_unverified", reviewHint: "low_confidence", frameMs: 1000, locked: false },
      { id: "v1-2000", slot: 1, startMs: 2000, endMs: 4000, kind: "scene", label: "分割片段 · 镜头 3", reason: "原段含 44 字本地对白，人工分割后未附对白摘录，请回听核对新切点与台词完整度", quality: 74, audioState: "speech_unverified", reviewHint: "low_confidence", frameMs: 3000, locked: false },
    ];
    const dropSplitJudge = async () => JSON.stringify([
      { id: "v0-0", label: "来源 1 前半", reason: "保留", keep: true, required: false, position: 1 },
      { id: "v0-2000", label: "来源 1 后半", reason: "冗余", keep: false, required: false, position: 0 },
      { id: "v1-0", label: "来源 2 前半", reason: "疑似重复", keep: false, required: false, position: 0 },
      { id: "v1-2000", label: "来源 2 后半", reason: "疑似重复", keep: false, required: false, position: 0 },
    ]);
    const binding = { providerId: "vision-provider", modelId: "vision-pro", configurationRevisionId: "cfg-audit", connectionId: "conn-audit" };
    const slotFile = (slot: number) => (slot === 0 ? c1.file : c2.file);
    const rescued = await judgeSelection(
      makeJob("highlights", [c1.source, c2.source], 10_000, "同场戏剪辑"),
      structuredClone(splitItems),
      binding,
      dropSplitJudge,
      slotFile,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_only" },
    );
    assert.ok(rescued.order.includes("v1-0") && rescued.order.includes("v1-2000"), "整路被删的 speech_unverified 分割两半必须纳入原子护源");
    assert.ok(!rescued.order.includes("v0-2000"), "来源 1 已有保留段且 v0-2000 非 distinctAudio，不得退化成全保留");
    assert.equal(rescued.items.find(i => i.id === "v1-0")?.reviewHint, "low_confidence");
    assert.equal(rescued.items.find(i => i.id === "v1-0")?.locked, false);

    // 预算不足时整路不单补孤段，标 fact 且摘要点名来源 2 未保全。
    const tightRescued = await judgeSelection(
      makeJob("highlights", [c1.source, c2.source], 4_000, "同场戏剪辑"),
      structuredClone(splitItems),
      binding,
      dropSplitJudge,
      slotFile,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_only" },
    );
    assert.deepEqual(tightRescued.order, ["v0-0"]);
    assert.equal(tightRescued.items.find(i => i.id === "v1-0")?.reviewHint, "fact");
    assert.equal(tightRescued.items.find(i => i.id === "v1-2000")?.reviewHint, "fact");
    assert.match(tightRescued.summary, /来源 2.*未能保全/);

    // 审计 ②：localChoices 中 splitScenes 短目标与片内 mustKeep 按内存词时间重投影（子段不串字），无时间绝不回填。
    const longSource: EditSource = { ...c1.source, durationMs: 8000 };
    const parentScene: EditCandidate = {
      id: "v0-0",
      slot: 0,
      startMs: 0,
      endMs: 8000,
      kind: "scene",
      label: "镜头 1",
      reason: "本地检出对白",
      quality: 75,
      audioState: "speech",
      dialogue: "前半句台词后半句回应",
      frameMs: 4000,
      locked: false,
    };
    const timingMap = new Map<number, SpeechTiming>([
      [0, {
        words: [
          { text: "前半句", offsetMs: 2200, durationMs: 600 },
          { text: "台词", offsetMs: 2900, durationMs: 600 },
          { text: "后半句", offsetMs: 5400, durationMs: 600 },
          { text: "回应", offsetMs: 6100, durationMs: 600 },
        ],
        starts: [2150, 5350],
        ends: [3550, 6750],
      }],
    ]);
    // 2a. 短目标切分（8s -> 2 段 4s）：前半只含前半句、后半只含后半句，零串字。
    const shortTarget = localChoices(
      makeJob("highlights", [longSource], 4000, "同场戏"),
      [structuredClone(parentScene)],
      [],
      timingMap,
    );
    assert.equal(shortTarget.items.length, 2);
    assert.equal(shortTarget.items[0]!.dialogue, "前半句台词");
    assert.equal(shortTarget.items[0]!.audioState, "speech");
    assert.equal(shortTarget.items[1]!.dialogue, "后半句回应");
    assert.equal(shortTarget.items[1]!.audioState, "speech");

    // 2b. 片内 mustKeep [2s, 5s] 切分（0-2s 无词、2-5s 前半句、5-8s 后半句）。
    const mustKeepSplit = localChoices(
      makeJob("highlights", [longSource], 10_000, "同场戏"),
      [structuredClone(parentScene)],
      [{ slot: 0, startMs: 2000, endMs: 5000 }],
      timingMap,
    );
    assert.equal(mustKeepSplit.items.length, 3);
    assert.equal(mustKeepSplit.items[0]!.dialogue, undefined);
    assert.equal(mustKeepSplit.items[0]!.audioState, "ambient");
    assert.equal(mustKeepSplit.items[1]!.dialogue, "前半句台词");
    assert.equal(mustKeepSplit.items[1]!.locked, true);
    assert.equal(mustKeepSplit.items[2]!.dialogue, "后半句回应");

    // 2c. 横跨边界的粗粒度词不串字，标记 speech_unverified + low_confidence。
    const coarseMap = new Map<number, SpeechTiming>([
      [0, {
        words: [{ text: "跨边界的一整句长台词", offsetMs: 1000, durationMs: 6000 }],
        starts: [950],
        ends: [7050],
      }],
    ]);
    const coarseSplit = localChoices(
      makeJob("highlights", [longSource], 4000, "同场戏"),
      [structuredClone(parentScene)],
      [],
      coarseMap,
    );
    assert.ok(coarseSplit.items.every(i => i.dialogue === undefined && i.audioState === "speech_unverified" && i.reviewHint === "low_confidence"));

    // 2d. 无内存词时间（旧/直接调用）绝不回填，清空对白并标 speech_unverified + low_confidence。
    const noTimingSplit = localChoices(
      makeJob("highlights", [longSource], 4000, "同场戏"),
      [structuredClone(parentScene)],
      [],
    );
    assert.ok(noTimingSplit.items.every(i => i.dialogue === undefined && i.audioState === "speech_unverified" && i.reviewHint === "low_confidence" && i.reason.includes("未附对白摘录")));

    // Chrome 分割 44 字对白 + 审计 ③（>66 范围精选合并保留 semantic:false + semanticScope:contentScope，改画幅/刷新透传）。
    const dir = await mkdtemp(path.join(tmpdir(), "edit-dialogue-audit3-"));
    const runtime = await buildLocalRuntime(dir);
    t.after(async () => {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    });
    const { service, database: db } = runtime;
    const production = runtime.production!;
    const ownerId = "local-owner";
    let tick = Date.parse("2026-12-13T12:00:00.000Z");
    const nextIso = () => new Date((tick += 1000)).toISOString();
    const initIso = nextIso();
    const scope = {
      ownerId,
      conversationId: service.createConversation(ownerId, { commandId: "conv-audit3", title: "审计3验证" }).conversation.id,
    };
    const raw44 = "今天这场戏的关键铺垫就是钥匙早在进门前就被换成了假的那一把，所以下一段接话才会突然改口。";
    assert.equal([...raw44].length, 44);

    const seedClip = async (id: string, freq: number) => {
      const file = path.join(dir, `${id}.mp4`);
      await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", fixedPic, "-f", "lavfi", "-i", `aevalsrc='0.2*sin(2*PI*${freq}*t)*lt(t,3.5)':s=16000:d=4`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
      const blob = await production.blobs.persistFromFileAsync(ownerId, scope.conversationId, file, "video/mp4", 4000);
      db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',0,?,?,?)")
        .run(id, scope.conversationId, ownerId, `${id}.mp4`, nextSeq(db, "artifacts", scope.conversationId), initIso, initIso);
      const rev = insertRevision(db, initIso, getArtifactRow(db, ownerId, id)!, null, {
        title: `${id}.mp4`,
        kind: "video",
        content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 4000 },
      }, null, "user_upload");
      return { ref: { artifactId: id, revisionId: rev.id }, digest: blob.digest };
    };

    const srcA = await seedClip("split44-a", 340);
    const srcB = await seedClip("split44-b", 520);
    const seeded = seedConfirmedWork(db, initIso, scope);
    const req3 = db.prepare("SELECT id FROM requests ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
    db.prepare("UPDATE requests SET text=?, model_binding_json=? WHERE id=?")
      .run("四段同一场戏剪连贯", JSON.stringify(binding), req3);

    const svc = new EditService(db, nextIso, new EventHub(), production, async file => {
      // blob 按 digest 落盘，按真实 digest 路由 fake ASR（绝不依赖原文件名）。
      if (file.endsWith(srcA.digest)) {
        return { words: [{ text: raw44, offsetMs: 200, durationMs: 3000 }], starts: [180], ends: [3250] };
      }
      if (file.endsWith(srcB.digest)) {
        return { words: [{ text: "接话回应已经拿到真钥匙。", offsetMs: 200, durationMs: 3000 }], starts: [180], ends: [3250] };
      }
      return { words: [], starts: [], ends: [] };
    }, async (_m, brief, _imgs, _sig, beforeTransfer) => {
      beforeTransfer!();
      const parsed = JSON.parse(brief.split("\n").at(-1)!);
      if (Array.isArray(parsed.candidates)) {
        return JSON.stringify(parsed.candidates.map((c: { id: string }, idx: number) => ({
          id: c.id,
          label: `来源局部 ${idx + 1}`,
          reason: "局部精选判断",
          keep: idx === 0,
          required: false,
          position: idx === 0 ? 1 : 0,
        })));
      }
      return JSON.stringify({ order: [parsed.results[0].id], required: [], summary: "局部汇总" });
    });

    const waitReady = async (id: string) => {
      for (let i = 0; i < 300; i++) {
        const j = svc.read(scope, id);
        if (j.state === "ready" || j.state === "failed" || j.state === "cancelled") return j;
        await delay(20);
      }
      throw new Error("timeout");
    };

    try {
      const created = svc.suggest(scope, req3, {
        action: "suggest",
        mode: "highlights",
        workId: seeded.workId,
        goal: "同一场戏剪连贯",
        targetMs: 12_000,
        sources: [srcA.ref, srcB.ref],
      });
      const ready = await waitReady(created.id);
      assert.equal(ready.state, "ready");
      const target44 = ready.decision!.items.find(i => i.slot === 0 && i.dialogue === raw44)!;
      assert.ok(target44, "首轮同一场戏应识别出 44 字本地对白");

      // 手动分割 44 字片段：两半清错位 dialogue、保 low_confidence + 具体提示、不泄原文。
      const afterSplit = await svc.command(scope, ready.id, {
        action: "split",
        commandId: "split-44-chars",
        expectedRevision: ready.revision,
        candidateId: target44.id,
        atMs: 2000,
      });
      const halves = afterSplit.decision!.items.filter(i => i.slot === 0);
      assert.equal(halves.length, 2);
      for (const h of halves) {
        assert.equal(h.dialogue, undefined, "分割两半不可复制错位对白");
        assert.equal(h.audioState, "speech_unverified");
        assert.equal(h.reviewHint, "low_confidence");
        assert.match(h.reason, /44 字.*未附对白摘录/);
        assert.ok(!h.reason.includes("门前") && !h.label.includes("门前"), "提示严禁泄露出原始对白字句");
      }
      assert.match(afterSplit.decision!.summary, /44 字.*未附/);

      // 审计 ③：>66 候选做 range 局部联合精选，合并保留 semantic:false + semanticScope:"visual_and_dialogue"，改画幅/刷新透传来源。
      const curDecision = structuredClone(afterSplit.decision!);
      const bigItems = Array.from({ length: 70 }, (_, idx) => ({
        ...curDecision.items[0]!,
        id: `v${idx < 66 ? 0 : 1}-${(idx % 66) * 50}`,
        slot: idx < 66 ? 0 : 1,
        startMs: (idx % 66) * 50,
        endMs: (idx % 66) * 50 + 50,
        frameMs: (idx % 66) * 50 + 25,
        dialogue: idx < 6 ? `局部第 ${idx + 1} 句对白` : undefined,
        audioState: (idx < 6 ? "speech" : "ambient") as EditCandidate["audioState"],
        locked: false,
      })) as typeof curDecision.items;
      curDecision.items = bigItems;
      curDecision.order = [bigItems[0]!.id, bigItems[66]!.id];
      db.prepare("UPDATE edit_decisions SET decision_json=? WHERE job_id=? AND version=?")
        .run(JSON.stringify(curDecision), afterSplit.id, curDecision.revision);

      await svc.command(scope, afterSplit.id, {
        action: "analyze_content",
        commandId: "partial-range-joint",
        expectedRevision: afterSplit.revision,
        plan: curDecision.plan,
        captions: [],
        model: binding,
        allowTransfer: true,
        contentScope: "visual_and_dialogue",
        range: { first: 0, last: 5 },
      });
      const partialReady = await waitReady(afterSplit.id);
      assert.equal(partialReady.state, "ready");
      assert.equal(partialReady.decision!.semantic, false, "局部范围合并必须保留 semantic:false");
      assert.equal(partialReady.decision!.semanticScope, "visual_and_dialogue", "局部范围合并必须保留实拍 semanticScope:contentScope");
      assert.match(partialReady.decision!.summary, /本次只分析第 1–6 项/);
      const planRevRow = db.prepare("SELECT content_json FROM artifact_revisions WHERE id=?")
        .get(partialReady.decision!.plan.revisionId) as { content_json: string };
      assert.ok(!planRevRow.content_json.includes("局部第 1 句对白"), "局部联合精选的方案稿须保持中性，不泄露对白");

      // 改画幅必须透传 semanticScope（不可掉回 none）且保持 semantic:false。
      const afterCanvas = await svc.command(scope, partialReady.id, {
        action: "canvas",
        commandId: "canvas-after-partial",
        expectedRevision: partialReady.revision,
        plan: partialReady.decision!.plan,
        captions: [],
        canvas: "portrait",
      });
      assert.equal(afterCanvas.decision!.semantic, false);
      assert.equal(afterCanvas.decision!.semanticScope, "visual_and_dialogue", "改画幅必须透传 semanticScope");

      // 刷新（choose refresh）同样必须透传 semanticScope。
      const afterRefresh = await svc.command(scope, afterCanvas.id, {
        action: "choose",
        variant: "refresh",
        commandId: "refresh-after-partial",
        expectedRevision: afterCanvas.revision,
        plan: afterCanvas.decision!.plan,
        captions: [],
      });
      assert.equal(afterRefresh.decision!.semantic, false);
      assert.equal(afterRefresh.decision!.semanticScope, "visual_and_dialogue", "刷新必须透传 semanticScope");
    } finally {
      await svc.close();
    }
  });

  test("G1 长无词间隙句尾留白可选边界：动作早于句尾仍可保留问句并独立删中间动作、不丢尾句；严守连续高能量/无ASR/无声/无动作反例", async () => {
    const questionTiming: SpeechTiming = {
      words: [
        { text: "前段先交代完整背景情况。", offsetMs: 300, durationMs: 7100 },
        { text: "那件东西", offsetMs: 7780, durationMs: 720 },
        { text: "你放在哪了？", offsetMs: 8550, durationMs: 730 },
        { text: "我先过去看一眼。", offsetMs: 14410, durationMs: 490 },
      ],
      starts: [250, 7750, 14380],
      ends: [7450, 9390, 14950],
    };

    // 正例 1：15s 合成片（0–7.7 对白、7.78–9.39 关键问句且末词 9.28、8.8–13.75 动作已早于句尾起身并持续离场拿道具、9.5–13.75 低底噪 ~-41dB 对比前句 ~-18dB、14.41 尾句）。
    const motionFilter =
      "color=c=#363636:s=320x180:r=8:d=15,"
      + "drawbox=x=24:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,8.8,13.75)*lt(mod(t,0.5),0.25)',"
      + "drawbox=x=168:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,8.8,13.75)*gte(mod(t,0.5),0.25)'";
    const quietGapAudio =
      "aevalsrc='0.012*sin(2*PI*180*t)+0.18*sin(2*PI*420*t)*(between(t,0.3,7.4)+between(t,7.78,9.35)+between(t,14.41,14.95))':s=16000:d=15";
    const posClip = await makeClip("g1-long-gap-pos", 15, motionFilter, quietGapAudio);
    const posItems = await sceneChoices(
      posClip.file,
      0,
      posClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
      questionTiming,
    );

    const questionSeg = posItems.find(c => c.dialogue?.includes("你放在哪了"));
    assert.ok(questionSeg, `应完整保留关键问句，实际分段：${posItems.map(c => `${c.startMs}-${c.endMs}:${c.dialogue ?? ""}`).join(" | ")}`);
    assert.equal(
      questionSeg.endMs,
      9500,
      `真实 9390ms VAD cue 应精确保持 9500ms 切点，实际问句段：${questionSeg.startMs}-${questionSeg.endMs}`,
    );

    // 边界用例 ①：VAD ends[1] 由 9390 紧贴到 9400 时，不被 hasSpokenWordNear(100) 包含式拦截，自动避开至 9750ms。
    const edge9400Items = await sceneChoices(
      posClip.file,
      0,
      posClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
      { ...questionTiming, ends: [7450, 9400, 14950] },
    );
    const edge9400Q = edge9400Items.find(c => c.dialogue?.includes("你放在哪了"));
    assert.equal(
      edge9400Q?.endMs,
      9750,
      `VAD 尾 9400ms 须避开 hasSpokenWordNear(100) 包含式边界并落在 9750ms，实际：${edge9400Items.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );
    const actionSeg = posItems.find(c => c.startMs === questionSeg.endMs);
    assert.ok(actionSeg, "问句后应有独立的中间动作候选段");
    assert.equal(actionSeg.dialogue, undefined, "中间无词动作段不应串入问句或尾句对白");
    assert.ok(actionSeg.endMs - actionSeg.startMs >= 3500, `中间动作段应覆盖剩余无词动作区间，实际 ${actionSeg.startMs}-${actionSeg.endMs}`);
    const trailingSeg = posItems.find(c => c.dialogue?.includes("我先过去看一眼"));
    assert.ok(trailingSeg, "14.41s 明确尾句绝不可丢失");
    assert.ok(posItems.length <= 5, `谨慎控制分段，不可普遍碎切，实际 ${posItems.length} 段`);

    // 初筛绝不自动删去中间动作段，仅提供可选边界。
    const localInit = localChoices(makeJob("highlights", [posClip.source], 120_000, "同场戏短剧，去掉重复动作"), structuredClone(posItems), []);
    assert.ok(localInit.order.includes(actionSeg.id), "长无词动作段仅为可选边界，初筛不得自动删去");

    // 联合精选模型可保留前段+问句+尾句并独立删除中间动作段。
    const binding = { providerId: "vision-provider", modelId: "vision-pro", configurationRevisionId: "cfg-g1", connectionId: "conn-g1" };
    const jointPicked = await judgeSelection(
      makeJob("highlights", [posClip.source], 120_000, "同场戏短剧，保问句和尾句，删中间重复动作"),
      structuredClone(posItems),
      binding,
      async (_m, brief) => {
        const parsed = JSON.parse(brief.split("\n").at(-1)!);
        let pos = 0;
        return JSON.stringify(parsed.candidates.map((c: { id: string }) => {
          const keep = c.id !== actionSeg.id;
          return {
            id: c.id,
            label: keep ? "保留对白段" : "中间无词重复动作",
            reason: keep ? "保留完整问答与尾句" : "删去无对白重复动作",
            keep,
            required: false,
            position: keep ? ++pos : 0,
          };
        }));
      },
      () => posClip.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue" },
    );
    assert.ok(jointPicked.order.includes(questionSeg.id), "联合精选可保留完整问句");
    assert.ok(jointPicked.order.includes(trailingSeg.id), "联合精选可保留明确尾句");
    assert.ok(!jointPicked.order.includes(actionSeg.id), "联合精选可独立删除中间无词重复动作");

    // 正例 2：段内唯一末句（无 nextCue）后接 >=2s 低音量无词动作，同样在句尾留白处补留边界。
    const singleCueClip = await makeClip(
      "g1-tail-action-single-cue",
      10,
      "color=c=#363636:s=320x180:r=8:d=10,drawbox=x=24:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,2.8,9.5)*lt(mod(t,0.5),0.25)',drawbox=x=168:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,2.8,9.5)*gte(mod(t,0.5),0.25)'",
      "aevalsrc='0.012*sin(2*PI*180*t)+0.18*sin(2*PI*420*t)*between(t,0.5,3.2)':s=16000:d=10",
    );
    const singleCueItems = await sceneChoices(
      singleCueClip.file,
      0,
      singleCueClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
      {
        words: [{ text: "这句话说完我再起身离开。", offsetMs: 500, durationMs: 2700 }],
        starts: [450],
        ends: [3250],
      },
    );
    const singleCueTalk = singleCueItems.find(c => c.dialogue?.includes("这句话说完"));
    assert.ok(singleCueTalk, "应保留唯一末句");
    assert.ok(
      singleCueTalk.endMs >= 3350 && singleCueTalk.endMs <= 3750,
      `无 nextCue 的末句后长无词动作应在句尾留白切出边界，实际：${singleCueItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );

    // 反例 1：连续高能量无词（如 ASR 漏词或持续高音量原声）-> 必须保护原声，禁止在 ~9.5s 切开。
    const loudGapAudio =
      "aevalsrc='0.012*sin(2*PI*180*t)+0.18*sin(2*PI*420*t)*(between(t,0.3,7.4)+between(t,7.78,13.75)+between(t,14.41,14.95))':s=16000:d=15";
    const loudGapClip = await makeClip("g1-loud-wordless-neg", 15, motionFilter, loudGapAudio);
    const loudGapItems = await sceneChoices(
      loudGapClip.file,
      0,
      loudGapClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
      questionTiming,
    );
    assert.ok(
      !loudGapItems.some(c => c.endMs >= 9400 && c.endMs <= 9800),
      `连续高能量无词区间不得在 ~9.5s 误切，实际：${loudGapItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );

    // 反例 2：无 ASR（speechTiming = undefined）-> 不触发长无词句尾切分。
    const noAsrItems = await sceneChoices(
      posClip.file,
      0,
      posClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
    );
    assert.ok(
      !noAsrItems.some(c => c.endMs >= 9400 && c.endMs <= 9800),
      `无 ASR 时不得凭空在 ~9.5s 切分，实际：${noAsrItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );

    // 反例 3：无声视频（无音轨，无法证实音量下降）-> 不触发长无词切分。
    const silentFile = path.join(root, "g1-silent-neg.mp4");
    await run("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", motionFilter,
      "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      silentFile,
    ]);
    const silentSource: EditSource = {
      ...posClip.source,
      name: "g1-silent-neg.mp4",
      hasAudio: false,
    };
    const silentItems = await sceneChoices(
      silentFile,
      0,
      silentSource,
      new Map(),
      new AbortController().signal,
      () => {},
      questionTiming,
    );
    assert.ok(
      !silentItems.some(c => c.endMs >= 9400 && c.endMs <= 9800),
      `无声原片无音量下降依据，不得触发长无词切分，实际：${silentItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );

    // 反例 4：无真实动作（仅静态画面/微抖的安静停顿）-> 不碎切。
    const calmClip = await makeClip(
      "g1-calm-pause-neg",
      15,
      "color=c=#363636:s=320x180:r=8:d=15,drawbox=x=60:y=40:w=120:h=90:color=#686868:t=fill",
      quietGapAudio,
    );
    const calmItems = await sceneChoices(
      calmClip.file,
      0,
      calmClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
      questionTiming,
    );
    assert.ok(
      !calmItems.some(c => c.endMs >= 9400 && c.endMs <= 9800),
      `无真实动作证据的安静停顿不得碎切，实际：${calmItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );

    // 反例 5：单帧亮闪（帧差 ~33，低于 42 硬切线确保进入 refinedCuts；4fps 下仅闪 1 帧产生 2 个高差值，峰值 ~33 且均值 ~4.1>=2.2 但非持续动作）-> 必须拦截，不得在 ~9.5s 误切。
    const flashClip = await makeClip(
      "g1-single-frame-flash-neg",
      15,
      "color=c=#363636:s=320x180:r=8:d=15,drawbox=x=60:y=30:w=200:h=120:color=#868686:t=fill:enable='between(t,11.0,11.15)'",
      quietGapAudio,
    );
    const flashItems = await sceneChoices(
      flashClip.file,
      0,
      flashClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
      questionTiming,
    );
    assert.ok(
      !flashItems.some(c => c.endMs >= 10_750 && c.endMs <= 11_500),
      `测试夹具闪帧差值须低于 42 硬切线以真正覆盖 refinedCuts，实际：${flashItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );
    assert.ok(
      !flashItems.some(c => c.endMs >= 9400 && c.endMs <= 9800),
      `单帧亮闪只产生至多 2 个高帧差，不得被当作持续动作切分，实际：${flashItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );

    // 正例 3（项 ②）：8s 单镜内 0.3–2.0s 问句 + 低声能持续动作到 5.6s + 5.6–7.2s 尾句同在初切段内 -> 补右边界把中间动作单独分段，可删动作保两头且初筛不自动删。
    const singleShot8s = await makeClip(
      "g1-in-segment-both-bounds-8s",
      8,
      "color=c=#363636:s=320x180:r=8:d=8,"
        + "drawbox=x=24:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,1.8,5.5)*lt(mod(t,0.5),0.25)',"
        + "drawbox=x=168:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,1.8,5.5)*gte(mod(t,0.5),0.25)'",
      "aevalsrc='0.012*sin(2*PI*180*t)+0.18*sin(2*PI*420*t)*(between(t,0.3,2.0)+between(t,5.6,7.2))':s=16000:d=8",
    );
    const timing8s: SpeechTiming = {
      words: [
        { text: "这份文件你放哪了？", offsetMs: 300, durationMs: 1700 },
        { text: "原来就在桌角这边。", offsetMs: 5600, durationMs: 1600 },
      ],
      starts: [260, 5560],
      ends: [2040, 7240],
    };
    const items8s = await sceneChoices(
      singleShot8s.file,
      0,
      singleShot8s.source,
      new Map(),
      new AbortController().signal,
      () => {},
      timing8s,
    );
    const q8s = items8s.find(c => c.dialogue?.includes("你放哪了"));
    const tail8s = items8s.find(c => c.dialogue?.includes("桌角这边"));
    assert.ok(q8s && tail8s, `8s 单镜两头对白均须完整保留，实际：${items8s.map(c => `${c.startMs}-${c.endMs}:${c.dialogue ?? ""}`).join(" | ")}`);
    const mid8s = items8s.find(c => c.startMs === q8s.endMs && c.endMs === tail8s.startMs);
    assert.ok(mid8s, `下句同在初切段内时应补右边界将中间动作单独分段，实际：${items8s.map(c => `${c.startMs}-${c.endMs}`).join(",")}`);
    assert.equal(mid8s.dialogue, undefined, "孤立出的中间动作段不得携带两头对白");
    assert.ok(q8s.endMs - q8s.startMs >= 1500 && mid8s.endMs - mid8s.startMs >= 1500 && tail8s.endMs - tail8s.startMs >= 1500, "左/中/右三段均须 >=1.5s");
    assert.ok(items8s.length <= 4, `同段仅针对一组长间隔补双边，不可碎切，实际 ${items8s.length} 段`);

    const local8s = localChoices(makeJob("highlights", [singleShot8s.source], 120_000, "同场戏去重复动作"), structuredClone(items8s), []);
    assert.ok(local8s.order.includes(mid8s.id), "初筛不得自动删去孤立出的中间动作段");

    const joint8s = await judgeSelection(
      makeJob("highlights", [singleShot8s.source], 120_000, "保问句和尾句，删中间重复动作"),
      structuredClone(items8s),
      binding,
      async (_m, brief) => {
        const parsed = JSON.parse(brief.split("\n").at(-1)!);
        let pos = 0;
        return JSON.stringify(parsed.candidates.map((c: { id: string }) => {
          const keep = c.id !== mid8s.id;
          return {
            id: c.id,
            label: keep ? "保留对白" : "中间重复动作",
            reason: keep ? "保留两头完整对白" : "删去无词动作",
            keep,
            required: false,
            position: keep ? ++pos : 0,
          };
        }));
      },
      () => singleShot8s.file,
      () => {},
      new AbortController().signal,
      { contentScope: "visual_and_dialogue" },
    );
    assert.ok(joint8s.order.includes(q8s.id) && joint8s.order.includes(tail8s.id) && !joint8s.order.includes(mid8s.id), "联合精选应能删去中间动作并同时保住两头对白");

    // 反例 6（项 ②）：下句为很短尾句（右边界后不足 1.5s）-> 保守不补右边界，绝不切出短尾碎片或切断对白。
    const shortTailClip = await makeClip(
      "g1-short-tail-cue-neg",
      6.2,
      "color=c=#363636:s=320x180:r=8:d=6.2,"
        + "drawbox=x=24:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,1.8,5.5)*lt(mod(t,0.5),0.25)',"
        + "drawbox=x=168:y=24:w=120:h=105:color=#707070:t=fill:enable='between(t,1.8,5.5)*gte(mod(t,0.5),0.25)'",
      "aevalsrc='0.012*sin(2*PI*180*t)+0.18*sin(2*PI*420*t)*(between(t,0.3,2.0)+between(t,5.6,6.1))':s=16000:d=6.2",
    );
    const shortTailItems = await sceneChoices(
      shortTailClip.file,
      0,
      shortTailClip.source,
      new Map(),
      new AbortController().signal,
      () => {},
      {
        words: [
          { text: "这份文件你放哪了？", offsetMs: 300, durationMs: 1700 },
          { text: "在这。", offsetMs: 5600, durationMs: 500 },
        ],
        starts: [260, 5560],
        ends: [2040, 6120],
      },
    );
    assert.ok(shortTailItems.some(c => c.dialogue?.includes("在这")), "短尾句必须完整保留，不可丢失或切断");
    assert.ok(
      !shortTailItems.some(c => c.startMs >= 5000 && c.startMs <= 5500),
      `右侧不足 1.5s 的很短尾句不得补右边界切成碎片，实际：${shortTailItems.map(c => `${c.startMs}-${c.endMs}`).join(",")}`,
    );
  });

  test("J1 联合精选提示（单批与多批）：姿态/物件简写、统筹连续性取舍与诚实摘要，零新增字段且不扰动仅画面/口播路径", async () => {
    const clip = await makeClip(
      "j1-prompt-check",
      2,
      "color=c=#4a4a4a:s=320x180:r=8:d=2,drawbox=x=30:y=30:w=100:h=80:color=#c0c0c0:t=fill",
      "aevalsrc='0.18*sin(2*PI*400*t)*lt(t,1.5)':s=16000:d=2",
    );
    const source: EditSource = { ...clip.source, name: "SECRET_FILE_J1.mp4" };
    const binding = { providerId: "vision-provider", modelId: "vision-pro", configurationRevisionId: "cfg-j1", connectionId: "conn-j1" };
    const items8: EditCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      id: `v${i < 4 ? 0 : 1}-${(i % 4) * 500}`,
      slot: i < 4 ? 0 : 1,
      startMs: (i % 4) * 500,
      endMs: (i % 4) * 500 + 500,
      kind: "scene",
      label: `镜头 ${i + 1}`,
      reason: "本地初筛",
      quality: 75,
      audioState: i % 2 === 0 ? "speech" : "ambient",
      ...(i === 0 ? { dialogue: "SECRET_LINE_J1" } : i % 2 === 0 ? { dialogue: `对白句 ${i}` } : {}),
      frameMs: (i % 4) * 500 + 250,
      locked: i === 0,
    }));
    const job = makeJob("highlights", [source, source], 120_000, "连贯剪辑短剧，去重复动作", "SECRET_SOURCE_GOAL_J1");

    const runWithCapture = async (
      targetJob: EditJob,
      candidates: EditCandidate[],
      options?: { contentScope?: "visual_only" | "visual_and_dialogue" },
    ) => {
      const captured: Array<{ head: string; payload: Record<string, unknown>; imageCount: number }> = [];
      await judgeSelection(
        targetJob,
        structuredClone(candidates),
        binding,
        async (_m, brief, images) => {
          const splitAt = brief.lastIndexOf("\n");
          const head = brief.slice(0, splitAt);
          const payload = JSON.parse(brief.slice(splitAt + 1)) as Record<string, unknown>;
          captured.push({ head, payload, imageCount: images.length });
          if (Array.isArray(payload.candidates)) {
            return JSON.stringify(
              (payload.candidates as Array<{ id: string }>).map((c, idx) => ({
                id: c.id,
                label: `镜头摘要 ${idx + 1}`,
                reason: "起止姿态与剧情依据",
                keep: true,
                required: idx === 0,
                position: idx + 1,
              })),
            );
          }
          return JSON.stringify({
            order: (payload.times as Array<{ id: string }>).map(t => t.id),
            required: [candidates[0]!.id],
            summary: "已核对来源 1 与来源 2 衔接风险。",
          });
        },
        () => clip.file,
        () => {},
        new AbortController().signal,
        options,
      );
      return captured;
    };

    // 1) 多批联合精选（8 段 -> 2 批 + 1 次统筹，共 3 次调用，零额外调用与新字段）。
    const multiJoint = await runWithCapture(job, items8, { contentScope: "visual_and_dialogue" });
    assert.equal(multiJoint.length, 3);
    for (const batchCall of multiJoint.slice(0, 2)) {
      assert.match(batchCall.head, /reason 中简写该段开始与结束时的姿态.*关键物件变化/);
      assert.match(batchCall.head, /不编造未见画面/);
      assert.match(batchCall.head, /同源中间删段缺口.*跨素材重复动作/);
      assert.match(batchCall.head, /必留（locked）.*关键问答/);
      assert.match(batchCall.head, /非关键短尾句.*画面连续性/);
      assert.match(batchCall.head, /仅在确实存在.*无法判断时.*片段时段.*待核对.*无冲突时不虚报/);
      assert.match(batchCall.head, /不得宣称重复动作已全部去掉/);
      assert.match(batchCall.head, /不要逐字抄录原始对白/);
      assert.ok(!JSON.stringify(batchCall.payload).includes("SECRET_FILE_J1.mp4"));
      assert.ok(!JSON.stringify(batchCall.payload).includes("SECRET_SOURCE_GOAL_J1"));
      assert.deepEqual(Object.keys(batchCall.payload).sort(), ["batches", "candidates", "goal", "targetMs"]);
    }
    const batch0CandKeys = Object.keys((multiJoint[0]!.payload.candidates as Array<Record<string, unknown>>)[0]!).sort();
    assert.deepEqual(batch0CandKeys, ["audioState", "dialogue", "durationMs", "endMs", "hasAudio", "id", "kind", "label", "locked", "quality", "slot", "sourceIndex", "startMs"]);
    assert.equal((multiJoint[0]!.payload.candidates as Array<{ durationMs: number; startMs: number; endMs: number }>)[0]!.durationMs, 500);
    assert.equal(multiJoint[0]!.imageCount, 18);
    assert.equal(multiJoint[1]!.imageCount, 6);

    const composeCall = multiJoint[2]!;
    assert.equal(composeCall.imageCount, 0);
    assert.equal((composeCall.payload.times as Array<{ durationMs: number }>)[0]!.durationMs, 500);
    assert.match(composeCall.head, /起止姿态.*同源中间删段.*跨素材重复动作/);
    assert.match(composeCall.head, /必留（locked）.*关键问答/);
    assert.match(composeCall.head, /非关键尾句.*画面连续性/);
    assert.match(composeCall.head, /仅在确实存在.*无法判断时.*summary 如实提示风险与对应片段时段.*未知处明确标为待核对.*无冲突时不虚报/);
    assert.match(composeCall.head, /严禁宣称「重复动作已全部去掉」/);
    assert.ok(!/来源\s*2\s*·\s*10/.test(composeCall.head), "统筹提示不得放具体样片来源时码举例");
    assert.match(composeCall.head, /不编造未见画面/);
    assert.match(composeCall.head, /不要逐字抄录原始对白/);
    assert.deepEqual(Object.keys(composeCall.payload).sort(), ["goal", "results", "targetMs", "times"]);
    assert.ok(!JSON.stringify(composeCall.payload).includes("SECRET_FILE_J1.mp4"));
    assert.ok(!JSON.stringify(composeCall.payload).includes("SECRET_SOURCE_GOAL_J1"));

    // 2) 单批联合精选（3 段 -> 仅 1 次调用），同样覆盖姿态/连续性/诚实风险规则。
    const singleJoint = await runWithCapture(job, items8.slice(0, 3), { contentScope: "visual_and_dialogue" });
    assert.equal(singleJoint.length, 1);
    assert.equal(singleJoint[0]!.imageCount, 9);
    assert.match(singleJoint[0]!.head, /开始与结束时的姿态.*关键物件变化/);
    assert.match(singleJoint[0]!.head, /非关键短尾句.*画面连续性/);
    assert.match(singleJoint[0]!.head, /不得宣称重复动作已全部去掉/);

    // 3) 仅画面路径与口播路径完全不受联合提示扰动，且仅画面零对白外发。
    const visualOnly = await runWithCapture(job, items8, { contentScope: "visual_only" });
    assert.equal(visualOnly.length, 3);
    for (const call of visualOnly) {
      assert.ok(!call.head.includes("手中关键物件变化"), "仅画面路径不得混入联合模式提示");
      assert.ok(!call.head.includes("重复动作已全部去掉"), "仅画面路径不得混入联合模式提示");
      assert.ok(!JSON.stringify(call.payload).includes("SECRET_LINE_J1"), "仅画面路径严禁外发对白");
    }

    const speechJob = makeJob("speech", [source], 120_000, "保留关键信息");
    const speechItems: EditCandidate[] = [
      { id: "s0-0", slot: 0, startMs: 0, endMs: 1000, kind: "speech", label: "第一句。", reason: "原声", locked: true },
      { id: "s0-1000", slot: 0, startMs: 1000, endMs: 2000, kind: "speech", label: "第二句。", reason: "原声", locked: false },
    ];
    const speechCalls = await runWithCapture(speechJob, speechItems);
    assert.equal(speechCalls.length, 1);
    assert.equal(speechCalls[0]!.imageCount, 0);
    assert.ok(!speechCalls[0]!.head.includes("手中关键物件变化"), "口播路径不得混入联合提示");
    assert.ok(!speechCalls[0]!.head.includes("代理帧"), "口播路径不得混入实拍视觉提示");
  });

  test("多源单批与跨批统筹：显式 durationMs、硬时长约束与跨来源穿插指引，零额外调用/泄密且不放松验证与整句保护", async () => {
    const clipA = await makeClip(
      "multi-src-a",
      4,
      "color=c=#3d5a3d:s=320x180:r=8:d=4,drawbox=x=20:y=20:w=80:h=60:color=#c8c8c8:t=fill",
      "aevalsrc='0.06*sin(2*PI*220*t)':s=16000:d=4",
    );
    const clipB = await makeClip(
      "multi-src-b",
      4,
      "color=c=#284b6e:s=320x180:r=8:d=4,drawbox=x=120:y=40:w=90:h=70:color=#d8e8f8:t=fill",
      "aevalsrc='0.06*sin(2*PI*330*t)':s=16000:d=4",
    );
    const srcA: EditSource = { ...clipA.source, name: "SECRET_SRC_A.mp4", durationMs: 17_551 };
    const srcB: EditSource = { ...clipB.source, name: "SECRET_SRC_B.webm", durationMs: 11_445 };
    const binding = { providerId: "vision-provider", modelId: "vision-pro", configurationRevisionId: "cfg-m", connectionId: "conn-m" };
    const signal = new AbortController().signal;

    // 1) 多源多批（8 段：来源 1 占 5 段、来源 2 占 3 段 -> 2 批 + 1 次统筹，共 3 次调用）：
    const realMulti8: EditCandidate[] = [
      { id: "v0-0", slot: 0, startMs: 0, endMs: 3900, frameMs: 1950, kind: "scene", label: "镜头 1", reason: "曝光正常", quality: 82, audioState: "ambient", locked: false },
      { id: "v0-100", slot: 0, startMs: 100, endMs: 3900, frameMs: 2000, kind: "scene", label: "镜头 2", reason: "曝光正常", quality: 80, audioState: "ambient", locked: false },
      { id: "v0-200", slot: 0, startMs: 200, endMs: 3751, frameMs: 1975, kind: "scene", label: "镜头 3", reason: "曝光正常", quality: 85, audioState: "ambient", locked: false },
      { id: "v0-300", slot: 0, startMs: 300, endMs: 3600, frameMs: 1950, kind: "scene", label: "镜头 4", reason: "曝光正常", quality: 78, audioState: "ambient", locked: false },
      { id: "v0-400", slot: 0, startMs: 400, endMs: 3800, frameMs: 2100, kind: "scene", label: "镜头 5", reason: "曝光正常", quality: 79, audioState: "ambient", locked: false },
      { id: "v1-0", slot: 1, startMs: 0, endMs: 3900, frameMs: 1950, kind: "scene", label: "镜头 6", reason: "曝光正常", quality: 84, audioState: "ambient", locked: false },
      { id: "v1-100", slot: 1, startMs: 100, endMs: 3900, frameMs: 2000, kind: "scene", label: "镜头 7", reason: "曝光正常", quality: 81, audioState: "ambient", locked: false },
      { id: "v1-200", slot: 1, startMs: 200, endMs: 3645, frameMs: 1920, kind: "scene", label: "镜头 8", reason: "曝光正常", quality: 83, audioState: "ambient", locked: false },
    ];

    const multiCalls: Array<{ head: string; payload: Record<string, unknown>; imageCount: number }> = [];
    const multiResult = await judgeSelection(
      makeJob("highlights", [srcA, srcB], 12_000, "约 12 秒横屏短片，先呈现主体开场，中段切到环境过渡，结尾回到主体呼应，保留原声", "SECRET_SOURCE_GOAL_MULTI"),
      structuredClone(realMulti8),
      binding,
      async (_m, brief, images) => {
        const splitAt = brief.lastIndexOf("\n");
        const head = brief.slice(0, splitAt);
        const payload = JSON.parse(brief.slice(splitAt + 1)) as Record<string, unknown>;
        multiCalls.push({ head, payload, imageCount: images.length });
        if (Array.isArray(payload.candidates)) {
          return JSON.stringify(
            (payload.candidates as Array<{ id: string }>).map((c, idx) => ({
              id: c.id,
              label: `画面 ${c.id}`,
              reason: "主体清晰，适合叙事穿插",
              keep: true,
              required: false,
              position: idx + 1,
            })),
          );
        }
        // 统筹按目标跨来源穿插 A -> B -> A'，总长 3900 + 3900 + 3551 = 11351ms <= 12000ms。
        return JSON.stringify({
          order: ["v0-0", "v1-0", "v0-200"],
          required: [],
          summary: "按目标跨来源编排：来源 1 开场、来源 2 过渡、来源 1 收尾呼应。",
        });
      },
      slot => (slot === 0 ? clipA.file : clipB.file),
      () => {},
      signal,
      { contentScope: "visual_only" },
    );

    assert.equal(multiCalls.length, 3, "8 段多批必须保持 2 批 + 1 次统筹，零额外调用");
    assert.equal(multiCalls[0]!.imageCount, 18);
    assert.equal(multiCalls[1]!.imageCount, 6);
    assert.equal(multiCalls[2]!.imageCount, 0);
    assert.deepEqual(multiResult.order, ["v0-0", "v1-0", "v0-200"]);

    for (const batchCall of multiCalls.slice(0, 2)) {
      assert.deepEqual(Object.keys(batchCall.payload).sort(), ["batches", "candidates", "goal", "targetMs"]);
      const cands = batchCall.payload.candidates as Array<{ startMs: number; endMs: number; durationMs: number; sourceIndex: number }>;
      for (const c of cands) {
        assert.equal(c.durationMs, c.endMs - c.startMs, "单批每条候选必须带精确 durationMs");
      }
      assert.match(batchCall.head, /durationMs.*硬上限/);
      assert.match(batchCall.head, /严禁截半句话/);
      assert.match(batchCall.head, /跨来源.*首尾呼应/);
      assert.ok(!JSON.stringify(batchCall.payload).includes("SECRET_SRC_"));
      assert.ok(!JSON.stringify(batchCall.payload).includes("SECRET_SOURCE_GOAL_MULTI"));
    }

    const composeCall = multiCalls[2]!;
    assert.deepEqual(Object.keys(composeCall.payload).sort(), ["goal", "results", "targetMs", "times"]);
    const times = composeCall.payload.times as Array<{ startMs: number; endMs: number; durationMs: number; sourceIndex: number }>;
    assert.equal(times.length, 8);
    for (const t of times) {
      assert.equal(t.durationMs, t.endMs - t.startMs, "跨批统筹 times 每条必须带精确 durationMs");
    }
    assert.match(composeCall.head, /durationMs 之和必须严格不超过 targetMs/);
    assert.doesNotMatch(composeCall.head, /尽量不超过 targetMs/, "统筹不得再弱化为「尽量不超过」");
    assert.match(composeCall.head, /严禁通过截半句话、拆分 together 组/);
    assert.match(composeCall.head, /多来源叙事编排.*跨来源穿插或首尾回扣/);

    // 2) 多源单批（<=6 段 -> 仅 1 次调用）：直接提示单批硬时长约束与跨来源 position 穿插编排。
    const singleMultiItems = realMulti8.slice(0, 4).concat(realMulti8.slice(5, 7)); // 6 段跨 2 来源
    const singleMultiCalls: Array<{ head: string; payload: Record<string, unknown>; imageCount: number }> = [];
    const singleMultiRes = await judgeSelection(
      makeJob("highlights", [srcA, srcB], 12_000, "约 12 秒横屏短片，先来源 1、再来源 2、最后回到来源 1"),
      structuredClone(singleMultiItems),
      binding,
      async (_m, brief, images) => {
        const splitAt = brief.lastIndexOf("\n");
        const head = brief.slice(0, splitAt);
        const payload = JSON.parse(brief.slice(splitAt + 1)) as Record<string, unknown>;
        singleMultiCalls.push({ head, payload, imageCount: images.length });
        const picked = new Map<string, number>([["v0-0", 1], ["v1-0", 2], ["v0-200", 3]]);
        return JSON.stringify(
          (payload.candidates as Array<{ id: string }>).map(c => ({
            id: c.id,
            label: `单批画面 ${c.id}`,
            reason: "按目标穿插编排且不超 12 秒",
            keep: picked.has(c.id),
            required: false,
            position: picked.get(c.id) ?? 0,
          })),
        );
      },
      slot => (slot === 0 ? clipA.file : clipB.file),
      () => {},
      signal,
      { contentScope: "visual_only" },
    );
    assert.equal(singleMultiCalls.length, 1, "6 段单批必须仅调用 1 次");
    assert.equal(singleMultiCalls[0]!.imageCount, 18);
    assert.match(singleMultiCalls[0]!.head, /硬时长约束：本批包含全部候选.*durationMs 之和必须严格不超过 targetMs/);
    assert.match(singleMultiCalls[0]!.head, /多来源叙事编排.*跨来源穿插或首尾呼应/);
    assert.deepEqual(singleMultiRes.order, ["v0-0", "v1-0", "v0-200"]);

    // 3) 单源单批与口播不剪半句保护：单源不注入多来源穿插噪声；拆半句仍被服务端硬拒绝。
    const singleSourceCalls: string[] = [];
    const speechItems: EditCandidate[] = [
      { id: "s0-0", slot: 0, startMs: 0, endMs: 1200, kind: "speech", label: "这件事并不", reason: "前句", locked: false },
      { id: "s0-1200", slot: 0, startMs: 1200, endMs: 2500, kind: "speech", label: "建议立刻上线。", reason: "后句", locked: false },
    ];
    await assert.rejects(
      judgeSelection(
        makeJob("speech", [srcA], 2000, "讲清结论"),
        structuredClone(speechItems),
        binding,
        async (_m, brief) => {
          singleSourceCalls.push(brief);
          const payload = JSON.parse(brief.slice(brief.lastIndexOf("\n") + 1)) as {
            candidates: Array<{ id: string; startMs: number; endMs: number; durationMs: number }>;
            together?: string[][];
          };
          assert.deepEqual(payload.candidates.map(c => c.durationMs), [1200, 1300]);
          assert.deepEqual(payload.together, [["s0-0", "s0-1200"]]);
          // 试图为凑时长删前半句、只留后半句 -> 必须被服务端硬拒绝。
          return JSON.stringify([
            { id: "s0-0", label: "这件事并不", reason: "超时尝试删去前半句", keep: false, required: false, position: 0 },
            { id: "s0-1200", label: "建议立刻上线。", reason: "只留后半句", keep: true, required: false, position: 1 },
          ]);
        },
        () => { throw new Error("口播不得抽帧"); },
        () => {},
        signal,
      ),
      /未完句|同句/,
    );
    assert.equal(singleSourceCalls.length, 1);
    assert.ok(!singleSourceCalls[0]!.includes("多来源叙事编排"), "单源请求不应注入多余的多来源穿插提示");
  });
});
