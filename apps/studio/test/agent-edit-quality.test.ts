import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { localChoices, sceneChoices, speechChoices } from "../src/server/agent/edit-analysis.js";
import { judgeSelection } from "../src/server/agent/edit-judgment.js";
import { speechSelection } from "../src/server/agent/speech-selection.js";
import { projectCues, subtitleAss, subtitleText } from "../src/server/agent/subtitle-track.js";
import { captionRows, sentenceIssue } from "../src/shared/agent/edit-captions.js";
import { coverageFor, dependencyIssue, dependsOn, risksFor } from "../src/shared/agent/edit-evidence.js";
import type { EditCandidate, EditJob, EditSource, SubtitleCues } from "../src/shared/agent/generated/contracts.js";

const run = promisify(execFile);

let root = "";

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "frame-e3b-quality-"));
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

function makeJob(mode: EditJob["mode"], sources: EditSource[], targetMs: number, goal = "保留有效内容"): EditJob {
  return {
    id: "edit-e3b",
    workId: "work-e3b",
    sources: sources as EditJob["sources"],
    goal,
    mode,
    targetMs,
    state: "queued",
    revision: 1,
    stage: "分析中",
    createdAt: "2026-12-13T12:00:00.000Z",
    updatedAt: "2026-12-13T12:00:00.000Z",
  };
}

describe("E3b · 实拍选段正反例对照（本地合成与规则回归）", () => {
  test("对照 1：固定机位但台词/声音不同不得自动删整段；反例相同静默画面标为可能重复待核对", async () => {
    const fixedPicture = "color=c=#646464:s=320x180:r=8:d=4,drawbox=x=40:y=30:w=120:h=90:color=#c8c8c8:t=fill";
    const talkA = await makeClip(
      "fixed-talk-a",
      4,
      fixedPicture,
      "aevalsrc='0.3*sin(2*PI*360*t)*lt(t,2)':s=16000:d=4",
    );
    const talkB = await makeClip(
      "fixed-talk-b",
      4,
      fixedPicture,
      "aevalsrc='0.3*sin(2*PI*740*t)*gt(t,2)':s=16000:d=4",
    );
    const sigPos = new Map<string, Buffer>();
    const signal = new AbortController().signal;
    const itemsPos = [
      ...(await sceneChoices(talkA.file, 0, talkA.source, sigPos, signal, () => {})),
      ...(await sceneChoices(talkB.file, 1, talkB.source, sigPos, signal, () => {})),
    ];
    assert.equal(itemsPos.length, 2);
    assert.equal(itemsPos[1]!.duplicateOf, undefined, "声音显著不同时绝不能按画面相似标为重复");
    assert.match(itemsPos[1]!.reason, /画面近似但声音不同，不按重复自动删去/);
    assert.doesNotMatch(itemsPos[1]!.reason, /已保留/, "候选级理由不得提前断言已保留，避免后续淘汰后与查看删减矛盾");
    const choicePos = localChoices(makeJob("highlights", [talkA.source, talkB.source], 120000), itemsPos, []);
    assert.deepEqual(choicePos.order, [itemsPos[0]!.id, itemsPos[1]!.id]);
    assert.match(choicePos.summary, /初筛全部保留/);

    // 反例：完全相同的固定机位 + 相同静默，标为可能重复待核对。
    const silentA = await makeClip("fixed-silent-a", 4, fixedPicture, "anullsrc=r=16000:cl=mono:d=4");
    const silentB = await makeClip("fixed-silent-b", 4, fixedPicture, "anullsrc=r=16000:cl=mono:d=4");
    const sigNeg = new Map<string, Buffer>();
    const itemsNeg = [
      ...(await sceneChoices(silentA.file, 0, silentA.source, sigNeg, signal, () => {})),
      ...(await sceneChoices(silentB.file, 1, silentB.source, sigNeg, signal, () => {})),
    ];
    assert.equal(itemsNeg[1]!.duplicateOf, itemsNeg[0]!.id);
    assert.equal(itemsNeg[1]!.reviewHint, "repeat");
    assert.match(itemsNeg[1]!.reason, /可能重复，待核对/);
  });

  test("对照 2：同构图（首中尾一致）但中间动作不同保留原段；反例同构图无动作标为可能重复", async () => {
    const base = "color=c=#505050:s=320x180:r=8:d=4";
    // 首(0s)、中(2s)、尾(4s) 画面一致，仅在 0.75–1.5s 与 2.75–3.5s 出现同镜主体动作（帧差约 22 < 42，不触发硬切）。
    const motion = "color=c=#505050:s=320x180:r=8:d=4,drawbox=x=100:y=50:w=120:h=80:color=#d8d8d8:t=fill:enable='between(t,0.75,1.5)+between(t,2.75,3.5)'";
    const stillA = await makeClip("same-frame-still", 4, base, "anullsrc=r=16000:cl=mono:d=4");
    const moveB = await makeClip("same-frame-move", 4, motion, "anullsrc=r=16000:cl=mono:d=4");
    const stillC = await makeClip("same-frame-still-dup", 4, base, "anullsrc=r=16000:cl=mono:d=4");
    const sig = new Map<string, Buffer>();
    const signal = new AbortController().signal;
    const items = [
      ...(await sceneChoices(stillA.file, 0, stillA.source, sig, signal, () => {})),
      ...(await sceneChoices(moveB.file, 1, moveB.source, sig, signal, () => {})),
      ...(await sceneChoices(stillC.file, 2, stillC.source, sig, signal, () => {})),
    ];
    assert.equal(items.length, 3);
    assert.equal(items[1]!.duplicateOf, undefined, "同构图但动作不同不得误判为重复");
    assert.match(items[1]!.reason, /构图接近但动作变化不同，不按重复自动删去/);
    assert.doesNotMatch(items[1]!.reason, /已保留/);
    assert.equal(items[2]!.duplicateOf, items[0]!.id, "反例同构图且无动作应标为可能重复");
    assert.equal(items[2]!.reviewHint, "repeat");
    const choice = localChoices(makeJob("highlights", [stillA.source, moveB.source, stillC.source], 120000), items, []);
    assert.deepEqual(choice.order, [items[0]!.id, items[1]!.id]);
  });

  test("对照 3：不同源同场景按声画依据区分保留与待核对，理由给出可读来源时间", async () => {
    const scenePic = "testsrc2=s=320x180:r=8:d=4";
    const srcA = await makeClip("cross-src-a", 4, scenePic, "sine=f=350:r=16000:d=4");
    const srcB = await makeClip("cross-src-b", 4, scenePic, "sine=f=700:r=16000:d=4");
    const srcC = await makeClip("cross-src-c", 4, scenePic, "sine=f=350:r=16000:d=4");
    const sig = new Map<string, Buffer>();
    const signal = new AbortController().signal;
    const items = [
      ...(await sceneChoices(srcA.file, 0, srcA.source, sig, signal, () => {})),
      ...(await sceneChoices(srcB.file, 1, srcB.source, sig, signal, () => {})),
      ...(await sceneChoices(srcC.file, 2, srcC.source, sig, signal, () => {})),
    ];
    // 来源 2 声音不同 -> 保留；来源 3 声画均一致 -> 标为可能重复待核对并定位来源 1。
    assert.equal(items[1]!.duplicateOf, undefined);
    assert.equal(items[2]!.duplicateOf, items[0]!.id);
    assert.equal(items[2]!.reviewHint, "repeat");
    assert.match(items[2]!.reason, /来源 1 · 0–4 秒.*可能重复，待核对/);
  });

  test("对照 4：低反差有效信息（局部边缘/人声）不被判为空镜，反例纯灰静默空镜降权", async () => {
    // 浅灰底 + 低反差文字/表格边缘 + 持续讲解声（全局反差低，但有局部边缘与语音）。
    const lowContrastInfo = await makeClip(
      "low-contrast-info",
      4,
      "color=c=#d6d6d6:s=320x180:r=8:d=4,drawbox=x=30:y=40:w=260:h=24:color=#bdbdbd:t=fill,drawbox=x=30:y=90:w=200:h=24:color=#bdbdbd:t=fill",
      "aevalsrc='0.25*sin(2*PI*420*t)*gt(sin(2*PI*2*t),0)':s=16000:d=4",
    );
    const lowContrastSlideSilent = await makeClip(
      "low-contrast-slide-silent",
      4,
      "color=c=#d6d6d6:s=320x180:r=8:d=4,drawbox=x=30:y=40:w=260:h=24:color=#bdbdbd:t=fill,drawbox=x=30:y=90:w=200:h=24:color=#bdbdbd:t=fill",
      "anullsrc=r=16000:cl=mono:d=4",
    );
    const emptyFiller = await makeClip(
      "empty-filler",
      4,
      "color=c=#808080:s=320x180:r=8:d=4",
      "anullsrc=r=16000:cl=mono:d=4",
    );
    const sig = new Map<string, Buffer>();
    const signal = new AbortController().signal;
    const infoItems = await sceneChoices(lowContrastInfo.file, 0, lowContrastInfo.source, sig, signal, () => {});
    const slideItems = await sceneChoices(lowContrastSlideSilent.file, 1, lowContrastSlideSilent.source, new Map(), signal, () => {});
    const fillerItems = await sceneChoices(emptyFiller.file, 2, emptyFiller.source, sig, signal, () => {});
    assert.ok(infoItems[0]!.quality! >= 66, `低反差有效信息画质分应 >=66，实际 ${infoItems[0]!.quality}`);
    assert.ok(slideItems[0]!.quality! >= 66, `无声但含局部边缘的低反差页面画质分应 >=66，实际 ${slideItems[0]!.quality}`);
    assert.doesNotMatch(infoItems[0]!.reason, /可能是空镜/);
    assert.doesNotMatch(slideItems[0]!.reason, /可能是空镜/);
    assert.match(fillerItems[0]!.reason, /可能是空镜/);
    assert.ok(fillerItems[0]!.quality! <= 34, `纯灰静默空镜画质分应降权至 <=34，实际 ${fillerItems[0]!.quality}`);
    assert.ok(infoItems[0]!.quality! > fillerItems[0]!.quality!);
  });

  test("对照 5：跨 6 秒说完的否定句优先对齐停顿边界；无停顿时标 low_confidence 提醒回听原声", async () => {
    // 5a：0–4s 有声，4.2–4.6s 停顿，4.8–6.8s 跨 6 秒发声，6.8–7.6s 停顿，7.8–10s 有声 -> 应吸附停顿而非硬切 6.0s。
    const withPause = await makeClip(
      "cross-6s-pause",
      10,
      "testsrc2=s=320x180:r=8:d=10",
      "aevalsrc='0.3*sin(2*PI*460*t)*(lt(t,4.0)+between(t,4.8,6.8)+gt(t,7.8))':s=16000:d=10",
    );
    const signal = new AbortController().signal;
    const snapped = await sceneChoices(withPause.file, 0, withPause.source, new Map(), signal, () => {});
    assert.ok(snapped.length >= 2);
    const firstCut = snapped[0]!.endMs;
    assert.notEqual(firstCut, 6000, "跨 6 秒发声且邻近有真实停顿时，不应硬切在 6.0 秒中间");
    assert.ok((firstCut >= 4250 && firstCut <= 4750) || (firstCut >= 6750 && firstCut <= 7750), `切点 ${firstCut}ms 应落在真实停顿区`);

    // 5b：1.5–10s 持续起伏人声（相位调制保持在语音频带内，6s 附近无停顿可对齐），切在 6s 时两侧均应标注 low_confidence 与原声定位。
    const continuousSpeech = await makeClip(
      "cross-6s-continuous",
      10,
      "testsrc2=s=320x180:r=8:d=10",
      "aevalsrc='(0.24+0.08*sin(2*PI*3*t))*sin(2*PI*420*t+25*sin(2*PI*1.5*t))*gt(t,1.5)':s=16000:d=10",
    );
    const flagged = await sceneChoices(continuousSpeech.file, 0, continuousSpeech.source, new Map(), signal, () => {});
    assert.equal(flagged[0]!.endMs, 6000);
    assert.equal(flagged[0]!.reviewHint, "low_confidence");
    assert.equal(flagged[1]!.reviewHint, "low_confidence");
    assert.match(flagged[0]!.reason, /音频连续，切点待核对.*来源 1/);
    assert.doesNotMatch(flagged[0]!.reason, /识音|含人声|断句/, "无 ASR 实拍场景不得误报识音或人声结论");
  });

  test("对照 6：长静止静默尾镜独立切出待核对且不挤占有效片段；反例活跃结尾不被误判为尾镜", async () => {
    // 0–5s 有运动和声音，5–9s 静止且静默。
    const staticTail = await makeClip(
      "static-tail",
      9,
      "color=c=#303030:s=320x180:r=8:d=9,drawbox=x='if(lt(t,5),mod(t*60,220),0)':y=50:w=80:h=80:color=white:t=fill:enable='lt(t,5)'",
      "aevalsrc='0.3*sin(2*PI*500*t)*lt(t,5)':s=16000:d=9",
    );
    const signal = new AbortController().signal;
    const tailItems = await sceneChoices(staticTail.file, 0, staticTail.source, new Map(), signal, () => {});
    assert.ok(tailItems.length >= 2, "应将长静止尾镜独立切分");
    const last = tailItems.at(-1)!;
    assert.match(last.reason, /长静止尾镜/);
    assert.equal(last.reviewHint, "low_confidence");
    assert.ok(tailItems[0]!.quality! > last.quality!);
    const tightChoice = localChoices(makeJob("highlights", [staticTail.source], 6000), tailItems, []);
    assert.ok(tightChoice.order.includes(tailItems[0]!.id));
    assert.ok(!tightChoice.order.includes(last.id), "预算紧张时应优先保前段有效画面而非静止尾镜");

    // 反例：全程活跃声音与画面 -> 不应标为长静止尾镜。
    const activeEnd = await makeClip("active-end", 9, "testsrc2=s=320x180:r=8:d=9", "sine=f=500:r=16000:d=9");
    const activeItems = await sceneChoices(activeEnd.file, 0, activeEnd.source, new Map(), signal, () => {});
    assert.ok(activeItems.every(item => !item.reason.includes("长静止尾镜")));
  });

  test("对照 7 & 8：快速转场与无音轨素材稳定分段，不崩溃且不强制裁半", async () => {
    // 对照 7：3.0s 处 250ms 闪白转场（黑 -> 白闪 -> 灰）。
    const flash = await makeClip(
      "fast-transition",
      8,
      "color=c=black:s=320x180:r=8:d=8,drawbox=x=0:y=0:w=320:h=180:color=white:t=fill:enable='between(t,3.0,3.25)',drawbox=x=0:y=0:w=320:h=180:color=#707070:t=fill:enable='gte(t,3.25)'",
      "sine=f=440:r=16000:d=8",
    );
    const signal = new AbortController().signal;
    const flashItems = await sceneChoices(flash.file, 0, flash.source, new Map(), signal, () => {});
    assert.ok(flashItems.length >= 2);
    assert.ok(flashItems.every(c => c.endMs - c.startMs >= 500), "快速转场不得切出不可用碎段");

    // 对照 8：无音轨视频（-an, hasAudio=false）。
    const noAudio = await makeClip("silent-track", 8, "testsrc2=s=320x180:r=8:d=8", null);
    const noAudioItems = await sceneChoices(noAudio.file, 0, noAudio.source, new Map(), signal, () => {});
    assert.ok(noAudioItems.length === 2);
    assert.ok(noAudioItems.every(c => c.reason.includes("无音轨")));
  });

  test("对照 9：实拍跨批同一动作由跨批整理识别去重，外发严格禁带原声/转写/私有文件名且禁称已听清对白", async () => {
    const clip = await makeClip("batch-motion", 4, "testsrc2=s=320x180:r=8:d=4", "sine=f=440:r=16000:d=4");
    const sources: EditSource[] = [
      { ...clip.source, name: "PRIVATE_SECRET_FILENAME_01.mp4" },
      { ...clip.source, ref: { artifactId: "art-2", revisionId: "rev-2" }, name: "PRIVATE_SECRET_FILENAME_02.mp4" },
    ];
    // highlights 批大小为 6，构造 8 个候选触发 2 批 + 1 次跨批整理。
    const items: EditCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      id: `v${i < 4 ? 0 : 1}-${(i % 4) * 1000}`,
      slot: i < 4 ? 0 : 1,
      startMs: (i % 4) * 1000,
      endMs: (i % 4) * 1000 + 1000,
      frameMs: (i % 4) * 1000 + 500,
      kind: "scene",
      label: `镜头 ${i + 1}`,
      reason: i === 6 ? "与来源 1 · 0–1 秒画面接近，可能重复，待核对" : "曝光正常",
      quality: 80,
      locked: i === 0,
      ...(i === 6 ? { duplicateOf: "v0-0", reviewHint: "repeat" as const } : {}),
    }));
    const job = makeJob("highlights", sources, 6000, "保留完整动作，去掉重复动作");
    const binding = { providerId: "local", modelId: "fixture", configurationRevisionId: "cfg", connectionId: "conn" };
    const seenPrompts: string[] = [];

    const result = await judgeSelection(
      job,
      items,
      binding,
      async (_model, prompt, images) => {
        seenPrompts.push(prompt);
        assert.ok(!prompt.includes("PRIVATE_SECRET_FILENAME"), "外发提示不得泄露原文件名");
        assert.match(prompt, /未附原声或转写，严禁声称已听清对白/);
        assert.match(prompt, /不要(?:写入|输出) v2-12000/);
        const payload = JSON.parse(prompt.split("\n").at(-1)!);
        if (payload.times) {
          assert.equal(images.length, 0);
          assert.equal(payload.times[6].duplicateOf, "v0-0");
          assert.equal(payload.times[6].sourceIndex, 2);
          // 跨批去掉第 2 批里与第 1 批重复的动作 v1-2000。
          return JSON.stringify({
            order: ["v0-0", "v0-1000", "v0-2000", "v1-0", "v1-1000"],
            required: ["v0-0"],
            summary: "去掉来源 2 · 2–3 秒的跨批重复举杯动作，其余保留。",
          });
        }
        assert.equal(images.length, payload.candidates.length * 3);
        return JSON.stringify(
          payload.candidates.map((c: { id: string }, idx: number) => ({
            id: c.id,
            label: c.id === "v0-0" || c.id === "v1-2000" ? "中景人物举杯动作" : `动作 ${idx + 1}`,
            reason: "依据无声代理帧动作判断",
            keep: true,
            required: c.id === "v0-0",
            position: idx + 1,
          })),
        );
      },
      () => clip.file,
      () => {},
      new AbortController().signal,
    );

    assert.equal(seenPrompts.length, 3); // 2 批局部 + 1 次跨批整理
    assert.ok(!result.order.includes("v1-2000"), "跨批重复动作应被去掉");
    assert.equal(result.items[6]!.reviewHint, "repeat", "模型返回后应保留原有待核对标记");
  });
});

describe("E3b · 口播事实保全、听不清校字、字幕投影与 B0 夹具保护", () => {
  test("10 秒保留三项硬事实，缺项与跨分值批准冲突均定位原声并输出保全候选差异", () => {
    const baseSource: EditSource = {
      ref: { artifactId: "art-s", revisionId: "rev-s" },
      name: "talk.mp4",
      blobId: "b-s",
      previewBlobId: "b-s",
      digest: "b".repeat(64),
      durationMs: 24000,
      hasAudio: true,
    };
    const job = makeJob("speech", [baseSource], 10000, "10 秒内一定要保留最终金额、付款批准状态和结论");
    const items: EditCandidate[] = [
      { id: "c0", slot: 0, startMs: 0, endMs: 3000, kind: "speech", label: "开场寒暄。", reason: "原声", locked: false },
      { id: "c1", slot: 0, startMs: 3000, endMs: 6000, kind: "speech", label: "最终金额是 1280 元。", reason: "原声", locked: false },
      { id: "c2", slot: 0, startMs: 6000, endMs: 9000, kind: "speech", label: "已经批准付款。", reason: "原声", locked: false },
      { id: "c3", slot: 0, startMs: 9000, endMs: 12000, kind: "speech", label: "但财务说没有付款。", reason: "原声", locked: false },
      { id: "c4", slot: 0, startMs: 12000, endMs: 15000, kind: "speech", label: "最后结论是先内部试用，不能直接上线。", reason: "原声", locked: false },
    ];
    // 冲突场景："已经批准付款" 与 "没有付款" 均应命中 conflict，并在保全候选（12s > 10s）同时保留给用户回听。
    const conflictPlan = speechSelection(job, structuredClone(items));
    const approvalCov = conflictPlan.coverage?.find(c => c.requirement === "付款批准状态");
    assert.equal(approvalCov?.state, "conflict");
    assert.deepEqual(approvalCov?.candidates, ["c2", "c3"]);
    assert.deepEqual(conflictPlan.complete, { order: ["c1", "c2", "c3", "c4"], durationMs: 12000 });
    assert.ok(conflictPlan.order.reduce((s, id) => {
      const it = conflictPlan.items.find(x => x.id === id)!;
      return s + it.endMs - it.startMs;
    }, 0) <= 10000);

    // 清晰无冲突时，10 秒内三项硬事实（9s）全部保留，硬必留漏项为零。
    const cleanItems = items.filter(it => it.id !== "c3");
    const cleanPlan = speechSelection(job, structuredClone(cleanItems));
    assert.deepEqual(cleanPlan.order, ["c1", "c2", "c4"]);
    assert.ok(cleanPlan.coverage?.every(c => c.state === "review"));
  });

  test("跨 6 秒否定/条件从句依赖不被拆开；听不清不编造，先校字再更新依据与软/烧录字幕", () => {
    const source: EditSource = {
      ref: { artifactId: "art-sp", revisionId: "rev-sp" },
      name: "speech.mp4",
      blobId: "b-sp",
      previewBlobId: "b-sp",
      digest: "c".repeat(64),
      durationMs: 12000,
      hasAudio: true,
    };
    // 跨 6 秒的否定与条件从句：
    const negA: EditCandidate = { id: "n1", slot: 0, startMs: 4500, endMs: 6000, kind: "speech", label: "目前还没有", reason: "原声", locked: false };
    const negB: EditCandidate = { id: "n2", slot: 0, startMs: 6200, endMs: 8000, kind: "speech", label: "批准付款，", reason: "原声", locked: false };
    const negC: EditCandidate = { id: "n3", slot: 0, startMs: 9200, endMs: 11000, kind: "speech", label: "必须复核后才能付款。", reason: "原声", locked: false };
    assert.equal(dependsOn(negA, negB), true);
    assert.equal(dependsOn(negB, negC), true);
    assert.match(dependencyIssue([negA, negB, negC], ["n2", "n3"]) ?? "", /未完句/);
    assert.equal(dependencyIssue([negA, negB, negC], ["n1", "n2", "n3"]), null);

    // 听不清时不编造，标 low_confidence + 原声定位；先校字（captionRows）后再重算依据。
    const unclear = speechChoices(0, source, {
      words: [
        { text: "[听不清]", offsetMs: 1000, durationMs: 1200 },
        { text: "结论是先小范围试用。", offsetMs: 4000, durationMs: 1800 },
      ],
      starts: [1000, 4000],
      ends: [2200, 5800],
      uncertainMs: [1200],
    });
    const unclearRow = unclear.items.find(c => c.kind === "speech" && c.label === "[听不清]")!;
    assert.equal(unclearRow.reviewHint, "low_confidence");
    assert.match(unclearRow.reason, /来源 1 · 1–2\.2 秒.*未编造/);
    assert.ok(risksFor(unclearRow).includes("low_confidence"));

    const job = makeJob("speech", [source], 10000, "讲清最终金额和结论");
    const beforeCorrection = speechSelection(job, structuredClone(unclear.items));
    assert.equal(beforeCorrection.coverage?.find(c => c.requirement === "最终金额")?.state, "missing");

    // 用户回听原声后把 "[听不清]" 校字为 "最终金额是 1280 元。" -> 重新投影并刷新依据。
    const editedCues: SubtitleCues = [
      { id: "cue-1", startMs: unclearRow.startMs, endMs: unclearRow.endMs, text: "最终金额是 1280 元。" },
      { id: "cue-2", startMs: 3820, endMs: 5800, text: "结论是先小范围试用。" },
    ];
    const projected = captionRows(unclear.items, [{ cues: editedCues }]);
    assert.equal(projected.issue, null);
    const correctedRow = projected.rows.find(c => c.id === unclearRow.id)!;
    assert.equal(correctedRow.label, "最终金额是 1280 元。");
    assert.equal(correctedRow.reviewHint, undefined, "校字为清晰正文后应清除过期 low_confidence");
    const afterCorrection = speechSelection(job, projected.rows);
    assert.equal(afterCorrection.coverage?.find(c => c.requirement === "最终金额")?.state, "review");
    assert.equal(sentenceIssue(afterCorrection.items, afterCorrection.order), null);

    // 软字幕（SRT/VTT）与烧录字幕（ASS）投影回归，且原声片段保持默认 gain=1、无强加淡化。
    const timelineCues = projectCues(
      editedCues,
      source.blobId,
      {
        assembly: "mixed_concat",
        segments: [
          { kind: "video", inputSlot: 0, startMs: unclearRow.startMs, durationMs: unclearRow.endMs - unclearRow.startMs, originalGain: 1 },
          { kind: "video", inputSlot: 0, startMs: 3820, durationMs: 1980, originalGain: 1 },
        ],
      },
      new Map([[0, source.blobId]]),
    );
    assert.equal(timelineCues.length, 2);
    const srtText = subtitleText(timelineCues, "srt");
    const vttText = subtitleText(timelineCues, "vtt");
    const assText = subtitleAss(timelineCues, "clean_bottom", 640, 360);
    assert.match(srtText, /最终金额是 1280 元。/);
    assert.match(vttText, /^WEBVTT[\s\S]*结论是先小范围试用。/);
    assert.match(assText, /Dialogue:.*最终金额是 1280 元。/);
  });

  test("软字幕封装（mov_text）与真实 ASS 烧录字幕渲染像素校验（原声保持 gain=1）", async (t) => {
    const resolveAssFfmpeg = async (): Promise<string | null> => {
      const candidates = [
        "ffmpeg",
        path.resolve(import.meta.dirname, "../../../.local/edits/full-ffmpeg/bin/ffmpeg"),
      ];
      for (const bin of candidates) {
        try {
          if (bin !== "ffmpeg") await access(bin);
          const { stdout } = await run(bin, ["-hide_banner", "-filters"]);
          if (/\bass\b/.test(stdout)) return bin;
        } catch {
          // 当前候选不可用时继续尝试仓库本地完整 FFmpeg。
        }
      }
      return null;
    };

    const cues: SubtitleCues = [
      { id: "c1", startMs: 0, endMs: 1800, text: "最终金额 1280 元" },
      { id: "c2", startMs: 1900, endMs: 3600, text: "先内部试用不直接上线" },
    ];
    const baseClip = await makeClip("sub-base", 4, "color=c=#101010:s=640x360:r=12:d=4", "sine=f=440:r=16000:d=4");
    const srtPath = path.join(root, "track.srt");
    const assPath = path.join(root, "track.ass");
    const softOut = path.join(root, "soft-sub.mp4");
    const burnOut = path.join(root, "burn-sub.mp4");
    await writeFile(srtPath, subtitleText(cues, "srt"), "utf8");
    await writeFile(assPath, subtitleAss(cues, "clean_bottom", 640, 360), "utf8");

    // 1. 软字幕（mov_text）真实封装校验。
    await run("ffmpeg", [
      "-y", "-v", "error", "-i", baseClip.file, "-f", "srt", "-i", srtPath,
      "-map", "0:v:0", "-map", "0:a:0", "-map", "1:s:0",
      "-c:v", "copy", "-c:a", "copy", "-c:s", "mov_text", "-metadata:s:s:0", "title=Frame",
      softOut,
    ]);
    const softProbe = JSON.parse((await run("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name", "-of", "json", softOut,
    ])).stdout) as { streams: Array<{ codec_name: string }> };
    const softCodecs = softProbe.streams.map(s => s.codec_name);
    assert.ok(softCodecs.includes("h264") && softCodecs.includes("aac") && softCodecs.includes("mov_text"));

    // 2. 烧录字幕（ass=filename=track.ass）真实渲染与底部字幕像素校验。
    const assFfmpeg = await resolveAssFfmpeg();
    if (!assFfmpeg) {
      t.skip("当前环境未找到含 libass 的 ffmpeg，跳过真实 ASS 烧录渲染");
      return;
    }
    await run(assFfmpeg, [
      "-y", "-v", "error", "-i", baseClip.file,
      "-filter_complex", "[0:v]ass=filename=track.ass[vsub]",
      "-map", "[vsub]", "-map", "0:a:0",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "copy",
      burnOut,
    ], { cwd: root });
    const burnProbe = JSON.parse((await run("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name", "-of", "json", burnOut,
    ])).stdout) as { streams: Array<{ codec_name: string }> };
    const burnCodecs = burnProbe.streams.map(s => s.codec_name);
    assert.ok(burnCodecs.includes("h264") && burnCodecs.includes("aac"));
    assert.ok(!burnCodecs.includes("mov_text"), "烧录模式不应输出软字幕轨");

    // 对比 t=0.6s 处底部字幕带（y∈[240,360]）亮度，确认 ASS 字幕已真实烧入画面像素。
    const extractBottomBand = async (mp4: string): Promise<Buffer> => {
      const { stdout } = await run(assFfmpeg, [
        "-v", "error", "-ss", "0.6", "-i", mp4,
        "-frames:v", "1", "-vf", "crop=640:120:0:240,format=gray", "-f", "rawvideo", "pipe:1",
      ], { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 });
      return stdout;
    };
    const plainBand = await extractBottomBand(baseClip.file);
    const burnedBand = await extractBottomBand(burnOut);
    assert.equal(plainBand.length, 640 * 120);
    assert.equal(burnedBand.length, 640 * 120);
    let plainBright = 0;
    let burnedBright = 0;
    let burnedMax = 0;
    for (let i = 0; i < plainBand.length; i++) {
      if (plainBand[i]! >= 140) plainBright++;
      if (burnedBand[i]! >= 140) burnedBright++;
      if (burnedBand[i]! > burnedMax) burnedMax = burnedBand[i]!;
    }
    assert.equal(plainBright, 0, "纯暗底原片底部不应存在高亮字幕像素");
    assert.ok(burnedMax >= 180 && burnedBright >= 80, `ASS 烧录后底部应出现明显字形亮像素（max=${burnedMax}, count=${burnedBright}）`);
  });

  test("B0 11 候选固定决定夹具保护：四条不同音高源片均保留 11 候选、不误删异声源、手选 7 段精确 37 秒", async () => {
    const specs: Array<[string, number, number]> = [
      ["b0-s1", 10, 330],
      ["b0-s2", 15, 440],
      ["b0-s3", 15, 550],
      ["b0-s4", 15, 660],
    ];
    const clips = [];
    for (const [name, dur, hz] of specs) {
      clips.push(await makeClip(name, dur, `testsrc2=s=320x180:r=8:d=${dur}`, `sine=f=${hz}:r=16000:d=${dur}`));
    }
    const sig = new Map<string, Buffer>();
    const signal = new AbortController().signal;
    const items: EditCandidate[] = [];
    for (const [slot, clip] of clips.entries()) {
      items.push(...(await sceneChoices(clip.file, slot, clip.source, sig, signal, () => {})));
    }
    // 保留旧 11 段固定候选布局（2 + 3 + 3 + 3 = 11），且平稳纯音不得批量误标 low_confidence 或识音存疑。
    assert.equal(items.length, 11);
    assert.equal(items.filter(it => it.reviewHint === "low_confidence").length, 0, "未调制纯音切点不应刷屏标为 low_confidence");
    assert.ok(items.every(it => !/识音|含人声|音频连续，切点待核对/.test(it.reason)), "非 ASR 平稳纯音不得输出识音或动态音频切点告警");
    const manualOrder = items.filter(it => it.slot < 2 || (it.slot === 3 && it.endMs <= 12000));
    assert.equal(manualOrder.length, 7);
    assert.equal(manualOrder.reduce((ms, it) => ms + it.endMs - it.startMs, 0), 37000);

    // 初筛应覆盖全部 4 个异声源，而不是把其中一个异声源当成画面重复删掉。
    const initial = localChoices(makeJob("highlights", clips.map(c => c.source), 120000), structuredClone(items), []);
    const selectedSlots = new Set(initial.items.filter(it => initial.order.includes(it.id)).map(it => it.slot));
    assert.deepEqual([...selectedSlots].sort(), [0, 1, 2, 3]);
  });
});
