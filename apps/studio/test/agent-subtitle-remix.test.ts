import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type {
  RenderParameters,
  RevisionRef,
  SubtitleReceipt,
  RemixTimeline,
  LocalCreationReceipt,
  MediaContent,
} from "../src/shared/agent/generated/contracts.js";
import {
  getArtifactRow,
  insertRevision,
} from "../src/server/agent/artifact-store.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import {
  emptyReferences,
  insertMessage,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import {
  parseCreationState,
  recordReviewConfirmation,
  requireWork,
} from "../src/server/agent/creative-work.js";
import { reviewedNarration } from "../src/server/agent/subtitle-service.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { runRow, snapshotFor } from "../src/server/agent/production-store.js";
import {
  inspectSubtitleLayout,
  projectCues,
  speechCues,
  subtitleAss,
  subtitleText,
  validateCues,
} from "../src/server/agent/subtitle-track.js";
import { digestOf, newAgentId } from "../src/server/agent/util.js";
import {
  finalVideoTarget,
  seedConfirmedWork,
} from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { admitLocalIntent } from "./helpers/tool-args.js";

const command = promisify(execFile);
test("CAP-03 字幕保留数字原稿、真实停顿、重复镜头的剪点和双语字符", () => {
  const words = [
    { text: "今天有", offsetMs: 50, durationMs: 380 },
    { text: "十二", offsetMs: 440, durationMs: 200 },
    { text: "位嘉宾", offsetMs: 650, durationMs: 450 },
  ];
  const track = speechCues(
    { words, starts: [], ends: [] },
    1400,
    "今天有 12 位嘉宾！",
  );
  assert.deepEqual(track, [
    { id: "cue-1", startMs: 50, endMs: 1100, text: "今天有 12 位嘉宾！" },
  ]);
  const p: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
    assembly: "mixed_concat",
    format: "mp4",
    width: 720,
    height: 1280,
    fps: 30,
    segmentIds: ["a", "b"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 200, durationMs: 600 },
      { kind: "video", inputSlot: 0, startMs: 800, durationMs: 400 },
    ],
  };
  const tail = projectCues(track, "dry", { ...p, segments: [p.segments[0], { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 200 }] }, new Map([[0, "dry"]]), words);
  // 原来 1000–1100 ms 只剩最后一个词的尾音，不能第二次显示整句。
  assert.deepEqual(tail.map(c => [c.startMs, c.endMs, c.text]), [[0, 600, "今天有 12"]]);
  const projected = projectCues(track, "dry", p, new Map([[0, "dry"]]), words);
  assert.deepEqual(projected.map(c => c.text), ["今天有 12", "位嘉宾！"]);
  assert.deepEqual(
    projected.map((c) => [c.startMs, c.endMs]),
    [
      [0, 600],
      [600, 900],
    ],
  );
  assert.match(
    subtitleText(projected, "vtt"),
    /00:00:00\.600 --> 00:00:00\.900/,
  );
  for (const style of [
    "clean_bottom",
    "cinema_bilingual",
    "social_pop_center",
  ] as const)
    for (const [w, h] of [
      [1280, 720],
      [720, 1280],
    ] as const) {
      const ass = subtitleAss(
        [
          {
            ...track[0],
            text: "电影 Frame 的中英混排与引号，".repeat(9) + "{定位}",
          },
        ],
        style,
        w,
        h,
      );
      assert.ok(
        ass.includes("Noto Sans CJK SC") &&
          ass.includes("\\N") &&
          ass.replaceAll("\\N", "").includes("\\{定位\\}"),
      );
    }
  assert.throws(() => validateCues([...track, ...track], 1300), {
    code: "INVALID_INPUT",
  });
});

test("CAP-03 带原稿逐词字幕：长句优先自然标点均衡切分，保护数字单位与无极短尾，保持短句/无稿/缩写/超长稳健", () => {
  const buildWords = (
    items: Array<readonly [string, number]>,
    startMs = 0,
    gapMs = 10,
  ) => {
    let cursor = startMs;
    return items.map(([text, durationMs]) => {
      const word = { text, offsetMs: cursor, durationMs };
      cursor += durationMs + gapMs;
      return word;
    });
  };

  // 1) 三类虚构同形长句（>5.2s 且含句内逗号）：必须优先在逗号切分，绝不跨逗号硬切到词中或留极短尾。
  {
    // 形态一：“…品牌，经典｜产品…”
    const script = "作为深耕工艺二十余年的匠心品牌，经典手作点心一直深受各地食客喜爱。";
    const words = buildWords([
      ["作为", 380], ["深耕", 420], ["工艺", 420], ["二十", 420], ["余年", 420],
      ["的", 200], ["匠心", 480], ["品牌", 520],
      ["经典", 520], ["手作", 520], ["点心", 520], ["一直", 420], ["深受", 420],
      ["各地", 420], ["食客", 420], ["喜爱", 460],
    ], 100);
    const duration = words.at(-1)!.offsetMs + words.at(-1)!.durationMs + 120;
    const cues = speechCues({ words, starts: [], ends: [] }, duration, script);
    assert.deepEqual(
      cues.map((c) => c.text),
      ["作为深耕工艺二十余年的匠心品牌，", "经典手作点心一直深受各地食客喜爱。"],
    );
    assert.equal(cues[0]!.startMs, words[0]!.offsetMs);
    assert.equal(cues[0]!.endMs, words[7]!.offsetMs + words[7]!.durationMs);
    assert.equal(cues[1]!.startMs, words[8]!.offsetMs);
    assert.equal(cues[1]!.endMs, words.at(-1)!.offsetMs + words.at(-1)!.durationMs);
    assert.equal(cues.map((c) => c.text).join(""), script);
  }

  {
    // 形态二：“我们通过…，把…发展成现代化｜食品工业。”
    const script = "我们通过全链路温控与标准烘焙工艺，把传统手工作坊发展成现代化食品园区。";
    const words = buildWords([
      ["我们", 340], ["通过", 360], ["全链路", 520], ["温控", 420], ["与", 180],
      ["标准", 420], ["烘焙", 420], ["工艺", 460],
      ["把", 180], ["传统", 400], ["手工", 400], ["作坊", 420], ["发展成", 500],
      ["现代化", 500], ["食品", 380], ["园区", 420],
    ], 0);
    const duration = words.at(-1)!.offsetMs + words.at(-1)!.durationMs + 100;
    const cues = speechCues({ words, starts: [], ends: [] }, duration, script);
    assert.deepEqual(
      cues.map((c) => c.text),
      ["我们通过全链路温控与标准烘焙工艺，", "把传统手工作坊发展成现代化食品园区。"],
    );
    assert.equal(cues.map((c) => c.text).join(""), script);
  }

  {
    // 形态三：“…基地，全球｜11座…”且原稿数字由口语多词 ["十", "一"] 映射。
    const script = "目前园区已在国内外建成原料生态基地，全球11座智能工厂同步协同运转。";
    const words = buildWords([
      ["目前", 400], ["园区", 420], ["已在", 380], ["国内外", 540], ["建成", 420],
      ["原料", 420], ["生态", 420], ["基地", 480],
      ["全球", 460], ["十", 240], ["一", 260], ["座", 280], ["智能", 420],
      ["工厂", 420], ["同步", 420], ["协同", 420], ["运转", 460],
    ], 50);
    const duration = words.at(-1)!.offsetMs + words.at(-1)!.durationMs + 100;
    const cues = speechCues({ words, starts: [], ends: [] }, duration, script);
    assert.deepEqual(
      cues.map((c) => c.text),
      ["目前园区已在国内外建成原料生态基地，", "全球11座智能工厂同步协同运转。"],
    );
    assert.equal(cues[1]!.startMs, words[8]!.offsetMs);
    assert.equal(cues.map((c) => c.text).join(""), script);
  }

  // 2) 短句不碎；含顿号与逗号的长句优先在逗号切分，避免拆散顿号并列短语。
  {
    const shortScript = "经过三道清选，颗粒更加饱满，香气也更醇厚。";
    const shortWords = buildWords([
      ["经过", 320], ["三道", 360], ["清选", 420], ["颗粒", 380],
      ["更加", 340], ["饱满", 420], ["香气", 380], ["也更", 340], ["醇厚", 440],
    ], 120);
    const shortDur = shortWords.at(-1)!.offsetMs + shortWords.at(-1)!.durationMs + 100;
    const shortCues = speechCues(
      { words: shortWords, starts: [100], ends: [shortDur - 80] },
      shortDur,
      shortScript,
    );
    assert.deepEqual(shortCues, [
      { id: "cue-1", startMs: 100, endMs: shortDur - 80, text: shortScript },
    ]);

    const listScript = "我们先后建成了原料基地、烘焙车间、品控中心，打造出覆盖全国的现代供应链体系。";
    const listWords = buildWords([
      ["我们", 340], ["先后", 340], ["建成了", 460], ["原料", 420], ["基地", 420],
      ["烘焙", 420], ["车间", 440], ["品控", 440], ["中心", 460],
      ["打造出", 480], ["覆盖", 400], ["全国", 400], ["的", 180], ["现代", 420],
      ["供应链", 520], ["体系", 440],
    ], 0);
    const listDur = listWords.at(-1)!.offsetMs + listWords.at(-1)!.durationMs + 100;
    const listCues = speechCues({ words: listWords, starts: [], ends: [] }, listDur, listScript);
    assert.deepEqual(
      listCues.map((c) => c.text),
      ["我们先后建成了原料基地、烘焙车间、品控中心，", "打造出覆盖全国的现代供应链体系。"],
    );
  }

  // 3) 无标点长句：绝不割断“数字+单位”（11座 / 2018年 / 3.5 km / 98.5%），不留极短尾，保留原稿全字。
  {
    const noPunctScript =
      "如今这套自主研发的柔性装配系统已经稳定服务全球11座主力园区和2018年投产的精密车间。";
    const words = buildWords([
      ["如今", 340], ["这套", 340], ["自主", 360], ["研发", 360], ["的", 180],
      ["柔性", 360], ["装配", 360], ["系统", 360], ["已经", 340], ["稳定", 340],
      ["服务", 340], ["全球", 340], ["十", 180], ["一", 180], ["座", 260],
      ["主力", 360], ["园区", 360], ["和", 180], ["二零一八", 480], ["年", 240],
      ["投产", 360], ["的", 180], ["精密", 360], ["车间", 400],
    ], 0);
    const duration = words.at(-1)!.offsetMs + words.at(-1)!.durationMs + 100;
    const cues = speechCues({ words, starts: [], ends: [] }, duration, noPunctScript);
    assert.equal(cues.length, 2);
    assert.equal(cues.map((c) => c.text).join(""), noPunctScript);
    for (const cue of cues) {
      assert.doesNotMatch(cue.text, /(?:11|2018)$/);
      assert.doesNotMatch(cue.text, /^[座年]/);
      assert.ok(cue.text.replace(/[^\p{L}\p{N}]/gu, "").length >= 6, cue.text);
    }
  }

  {
    // 英文小数+单位无标点超长句：three point five -> "3.5 "，绝不在 "3.5" 和 "km" 或 "98.5" 和 "%" 之间割断。
    const enUnitScript =
      "Our automated delivery line runs across 3.5 km of closed rails with 98.5% stability every single morning.";
    const words = buildWords([
      ["Our", 280], ["automated", 460], ["delivery", 460], ["line", 360], ["runs", 360],
      ["across", 420], ["three", 240], ["point", 220], ["five", 260], ["km", 360],
      ["of", 200], ["closed", 400], ["rails", 420], ["with", 280], ["ninety", 240],
      ["eight", 220], ["point", 220], ["five", 240], ["percent", 320],
      ["stability", 480], ["every", 360], ["single", 380], ["morning", 460],
    ], 0);
    const duration = words.at(-1)!.offsetMs + words.at(-1)!.durationMs + 100;
    const cues = speechCues({ words, starts: [], ends: [] }, duration, enUnitScript);
    assert.equal(cues.length, 2);
    assert.equal(cues.map((c) => c.text).join(" "), enUnitScript);
    for (const cue of cues) {
      assert.doesNotMatch(cue.text, /3\.5$/);
      assert.doesNotMatch(cue.text, /^km\b/i);
      assert.doesNotMatch(cue.text, /98\.5$/);
      assert.doesNotMatch(cue.text, /^%/);
    }
  }

  // 4) 无稿（script === undefined）保持原 ASR/贪心切分与 nearest 时码吸附，丝毫不受新逻辑影响。
  {
    const words = buildWords([
      ["作为", 500], ["深耕", 500], ["工艺", 500], ["品牌，", 500],
      ["经典", 500], ["手作", 500], ["点心", 500], ["一直", 500],
      ["深受", 500], ["各地", 500], ["食客", 500], ["喜爱。", 500],
    ], 100, 10);
    const duration = words.at(-1)!.offsetMs + words.at(-1)!.durationMs + 100;
    const starts = [80, 5715];
    const ends = [5700, 6220];
    const asrCues = speechCues({ words, starts, ends }, duration);
    assert.equal(asrCues.length, 2);
    // 无稿仍按原 5200ms 贪心在 11 词（5600ms）处切，不在第 4 词逗号处提前切，且保留 nearest 吸附。
    assert.equal(asrCues[0]!.text, "作为深耕工艺品牌，经典手作点心一直深受各地食客");
    assert.equal(asrCues[0]!.startMs, 80);
    assert.equal(asrCues[0]!.endMs, 5700);
    assert.equal(asrCues[1]!.text, "喜爱。");
    assert.equal(asrCues[1]!.startMs, 5715);
    assert.equal(asrCues[1]!.endMs, 6220);
  }

  // 5) 英文缩写（Dr. / Ms. / U.S.）与小数点不误断句；超长时在自然逗号切分。
  {
    const abbrevShort = "Dr. Lin and Ms. Wu inspected 3.5 km of the U.S. test track today.";
    const words = buildWords([
      ["Dr", 240], ["Lin", 260], ["and", 180], ["Ms", 240], ["Wu", 240],
      ["inspected", 440], ["three", 200], ["point", 180], ["five", 220], ["km", 280],
      ["of", 160], ["the", 160], ["U", 160], ["S", 180], ["test", 300],
      ["track", 300], ["today", 360],
    ], 0);
    const duration = words.at(-1)!.offsetMs + words.at(-1)!.durationMs + 100;
    const cues = speechCues({ words, starts: [], ends: [] }, duration, abbrevShort);
    assert.deepEqual(cues.map((c) => c.text), [abbrevShort]);

    const abbrevLong =
      "Dr. Lin and Prof. Chen reviewed the U.S. lab data, and they confirmed stable output across every unit.";
    const longWords = buildWords([
      ["Dr", 260], ["Lin", 300], ["and", 200], ["Prof", 280], ["Chen", 320],
      ["reviewed", 440], ["the", 200], ["U", 180], ["S", 200], ["lab", 320],
      ["data", 420], ["and", 240], ["they", 260], ["confirmed", 480],
      ["stable", 420], ["output", 420], ["across", 400], ["every", 380], ["unit", 420],
    ], 0);
    const longDur = longWords.at(-1)!.offsetMs + longWords.at(-1)!.durationMs + 100;
    const longCues = speechCues({ words: longWords, starts: [], ends: [] }, longDur, abbrevLong);
    assert.deepEqual(longCues.map((c) => c.text), [
      "Dr. Lin and Prof. Chen reviewed the U.S. lab data,",
      "and they confirmed stable output across every unit.",
    ]);
  }

  // 6) 超长无标点大段（2400 词）：无递归、线性完成、全字不漏、无数字单位割断、无极短尾。
  {
    const tokenPairs: Array<readonly [string, number]> = [];
    const scriptParts: string[] = [];
    for (let i = 0; i < 800; i++) {
      if (i % 10 === 5) {
        tokenPairs.push(["十二", 120], ["座", 100], ["车间", 120]);
        scriptParts.push("12座车间");
      } else {
        tokenPairs.push(["智能", 120], ["温控", 110], ["工序", 110]);
        scriptParts.push("智能温控工序");
      }
    }
    const hugeScript = scriptParts.join("");
    const hugeWords = buildWords(tokenPairs, 0, 5);
    const hugeDur = hugeWords.at(-1)!.offsetMs + hugeWords.at(-1)!.durationMs + 100;
    const t0 = performance.now();
    const hugeCues = speechCues({ words: hugeWords, starts: [], ends: [] }, hugeDur, hugeScript);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `2400 词无标点段落切分耗时过长: ${elapsedMs.toFixed(1)}ms`);
    validateCues(hugeCues, hugeDur);
    assert.equal(hugeCues.map((c) => c.text).join(""), hugeScript);
    for (const cue of hugeCues) {
      assert.ok(cue.endMs - cue.startMs < 5200, `单条超长: ${cue.endMs - cue.startMs}ms`);
      assert.ok(cue.text.length < 66, `单条超字数: ${cue.text.length}`);
      assert.doesNotMatch(cue.text, /12$/);
      assert.doesNotMatch(cue.text, /^座/);
    }
    assert.ok(hugeCues.at(-1)!.text.length >= 6, `末尾出现极短尾: ${hugeCues.at(-1)!.text}`);
  }

  // 7) 边界：短句分号不碎、时长未到 5.2s 但字符数 >= 66 在逗号切、句末数字口语多词保留断句。
  {
    const semiShort = "左侧负责分选；右侧负责包装。";
    const semiWords = buildWords([
      ["左侧", 320], ["负责", 320], ["分选", 400], ["右侧", 320], ["负责", 320], ["包装", 400],
    ], 0);
    const semiDur = semiWords.at(-1)!.offsetMs + semiWords.at(-1)!.durationMs + 100;
    assert.deepEqual(
      speechCues({ words: semiWords, starts: [], ends: [] }, semiDur, semiShort).map((c) => c.text),
      [semiShort],
    );

    const fastCharScript =
      "Every workshop updates real-time telemetry across thirty stations, and local monitors log steady thermal curves.";
    const fastWords = buildWords([
      ["Every", 180], ["workshop", 220], ["updates", 220], ["real", 160], ["time", 160],
      ["telemetry", 260], ["across", 200], ["thirty", 200], ["stations", 240],
      ["and", 140], ["local", 180], ["monitors", 240], ["log", 160], ["steady", 200],
      ["thermal", 220], ["curves", 240],
    ], 0);
    const fastDur = fastWords.at(-1)!.offsetMs + fastWords.at(-1)!.durationMs + 100;
    assert.ok(fastDur < 5200);
    const fastCues = speechCues({ words: fastWords, starts: [], ends: [] }, fastDur, fastCharScript);
    assert.deepEqual(fastCues.map((c) => c.text), [
      "Every workshop updates real-time telemetry across thirty stations,",
      "and local monitors log steady thermal curves.",
    ]);

    const numEndScript = "本次检测共完成12。下一阶段立即启动。";
    const numEndWords = buildWords([
      ["本次", 320], ["检测", 320], ["共", 180], ["完成", 340], ["十", 200], ["二", 220],
      ["下一", 320], ["阶段", 340], ["立即", 320], ["启动", 360],
    ], 0);
    const numEndDur = numEndWords.at(-1)!.offsetMs + numEndWords.at(-1)!.durationMs + 100;
    const numEndCues = speechCues({ words: numEndWords, starts: [], ends: [] }, numEndDur, numEndScript);
    assert.deepEqual(numEndCues.map((c) => c.text), ["本次检测共完成12。", "下一阶段立即启动。"]);
    assert.equal(numEndCues[0]!.endMs, numEndWords[5]!.offsetMs + numEndWords[5]!.durationMs);
    assert.equal(numEndCues[1]!.startMs, numEndWords[6]!.offsetMs);
  }
});

test("CAP-03 无原稿 ASR 停顿与标点分句：不单拆首短语、三句自然换气、保护小数缩写与真实短尾", () => {
  // 1) 首短语（4字 840ms）后有 380ms 逗号停顿，绝不单独拆出；后续两个 ~300ms 逗号+换气停顿拆为自然三句且不压字无重叠。
  {
    const words = [
      { text: "清", offsetMs: 0, durationMs: 160 },
      { text: "晨", offsetMs: 160, durationMs: 220 },
      { text: "6", offsetMs: 380, durationMs: 180 },
      { text: "点,", offsetMs: 560, durationMs: 280 },
      { text: "山", offsetMs: 1220, durationMs: 160 },
      { text: "间", offsetMs: 1380, durationMs: 200 },
      { text: "的", offsetMs: 1580, durationMs: 160 },
      { text: "小", offsetMs: 1740, durationMs: 200 },
      { text: "店", offsetMs: 1940, durationMs: 180 },
      { text: "打", offsetMs: 2120, durationMs: 260 },
      { text: "开", offsetMs: 2380, durationMs: 200 },
      { text: "了", offsetMs: 2580, durationMs: 200 },
      { text: "木", offsetMs: 2780, durationMs: 160 },
      { text: "窗,", offsetMs: 2940, durationMs: 260 },
      { text: "第一", offsetMs: 3500, durationMs: 260 },
      { text: "杯", offsetMs: 3760, durationMs: 180 },
      { text: "咖", offsetMs: 3940, durationMs: 240 },
      { text: "啡", offsetMs: 4180, durationMs: 180 },
      { text: "刚", offsetMs: 4360, durationMs: 220 },
      { text: "刚", offsetMs: 4580, durationMs: 240 },
      { text: "冲", offsetMs: 4820, durationMs: 180 },
      { text: "好,", offsetMs: 5000, durationMs: 320 },
      { text: "街", offsetMs: 5640, durationMs: 140 },
      { text: "上", offsetMs: 5780, durationMs: 200 },
      { text: "的人", offsetMs: 5980, durationMs: 240 },
      { text: "也", offsetMs: 6220, durationMs: 280 },
      { text: "多", offsetMs: 6500, durationMs: 160 },
      { text: "了", offsetMs: 6660, durationMs: 160 },
      { text: "起", offsetMs: 6820, durationMs: 220 },
      { text: "来。", offsetMs: 7040, durationMs: 160 },
    ];
    const cues = speechCues(
      { words, starts: [20, 1230, 3540, 5680], ends: [930, 3310, 5380, 7320] },
      7357,
    );
    assert.deepEqual(cues, [
      { id: "cue-1", startMs: 20, endMs: 3310, text: "清晨6点,山间的小店打开了木窗," },
      { id: "cue-2", startMs: 3540, endMs: 5380, text: "第一杯咖啡刚刚冲好," },
      { id: "cue-3", startMs: 5680, endMs: 7320, text: "街上的人也多了起来。" },
    ]);
    assert.equal(inspectSubtitleLayout(cues, "clean_bottom", undefined, 1920, 1080, 7357).ok, true);
    assert.equal(inspectSubtitleLayout(cues, "clean_bottom", { safeArea: "mobile_vertical" }, 720, 1280, 7357).ok, true);
  }

  // 2) 小数点（8. + 5）与千分位逗号（1, + 200）及缩写（Prof. / U.S.）绝不误断句，逗号停顿按意群分句。
  {
    const words = [
      { text: "第一", offsetMs: 0, durationMs: 240 },
      { text: "趟", offsetMs: 240, durationMs: 260 },
      { text: "车", offsetMs: 500, durationMs: 260 },
      { text: "8.", offsetMs: 760, durationMs: 200 },
      { text: "5", offsetMs: 1220, durationMs: 180 },
      { text: "发", offsetMs: 1400, durationMs: 300 },
      { text: "车,", offsetMs: 1700, durationMs: 300 },
      { text: "票", offsetMs: 2380, durationMs: 180 },
      { text: "价", offsetMs: 2560, durationMs: 340 },
      { text: "25", offsetMs: 2900, durationMs: 380 },
      { text: "元,", offsetMs: 3280, durationMs: 420 },
      { text: "请", offsetMs: 4020, durationMs: 240 },
      { text: "提", offsetMs: 4260, durationMs: 200 },
      { text: "前", offsetMs: 4460, durationMs: 320 },
      { text: "10", offsetMs: 4780, durationMs: 240 },
      { text: "分", offsetMs: 5020, durationMs: 240 },
      { text: "钟", offsetMs: 5260, durationMs: 220 },
      { text: "到", offsetMs: 5480, durationMs: 180 },
      { text: "站。", offsetMs: 5660, durationMs: 260 },
    ];
    const cues = speechCues({ words, starts: [10, 2410, 4050], ends: [2100, 3790, 6010] }, 6065);
    assert.deepEqual(cues, [
      { id: "cue-1", startMs: 10, endMs: 2100, text: "第一趟车8.5发车," },
      { id: "cue-2", startMs: 2410, endMs: 3790, text: "票价25元," },
      { id: "cue-3", startMs: 4050, endMs: 6010, text: "请提前10分钟到站。" },
    ]);

    const enAbbrevWords = [
      { text: " Prof.", offsetMs: 0, durationMs: 260 },
      { text: " Chen", offsetMs: 270, durationMs: 260 },
      { text: " checked", offsetMs: 540, durationMs: 280 },
      { text: " 1,", offsetMs: 830, durationMs: 180 },
      { text: "200", offsetMs: 1120, durationMs: 220 },
      { text: " U.", offsetMs: 1360, durationMs: 160 },
      { text: "S.", offsetMs: 1530, durationMs: 160 },
      { text: " samples.", offsetMs: 1700, durationMs: 340 },
    ];
    assert.deepEqual(
      speechCues({ words: enAbbrevWords, starts: [], ends: [] }, 2200).map((c) => c.text),
      ["Prof. Chen checked 1,200 U.S. samples."],
    );
  }

  // 3) 真实短尾答复保留为独立句；英文短句逗号后的极短尾词不孤立拆碎；较短换气静音窗（200ms）配合逗号亦可分句。
  {
    const answerWords = [
      { text: "会议结束以后,", offsetMs: 0, durationMs: 900 },
      { text: "请把资料发给我。", offsetMs: 1200, durationMs: 1140 },
      { text: "好。", offsetMs: 2760, durationMs: 360 },
    ];
    const answerCues = speechCues({ words: answerWords, starts: [40, 1220, 3030], ends: [970, 2470, 3210] }, 3247);
    assert.deepEqual(answerCues, [
      { id: "cue-1", startMs: 40, endMs: 2470, text: "会议结束以后,请把资料发给我。" },
      { id: "cue-2", startMs: 3030, endMs: 3210, text: "好。" },
    ]);

    const enWords = [
      { text: " The", offsetMs: 0, durationMs: 100 },
      { text: " shop", offsetMs: 100, durationMs: 220 },
      { text: " opens", offsetMs: 320, durationMs: 360 },
      { text: " at", offsetMs: 680, durationMs: 220 },
      { text: " 8,", offsetMs: 900, durationMs: 260 },
      { text: " yes.", offsetMs: 1440, durationMs: 240 },
    ];
    assert.deepEqual(
      speechCues({ words: enWords, starts: [10, 1480], ends: [1180, 1820] }, 1963),
      [{ id: "cue-1", startMs: 10, endMs: 1820, text: "The shop opens at 8, yes." }],
    );

    const breathWords = [
      { text: "今天我们整理完第一批素材，", offsetMs: 0, durationMs: 1800 },
      { text: "接下来继续看第二段画面。", offsetMs: 2010, durationMs: 1700 },
    ];
    const breathCues = speechCues({ words: breathWords, starts: [20, 2020], ends: [1810, 3720] }, 3800);
    assert.deepEqual(breathCues.map((c) => c.text), [
      "今天我们整理完第一批素材，",
      "接下来继续看第二段画面。",
    ]);
  }
});

test("CAP-03/05 字幕校对和认可后，不经 Pi、报价与授权，直接重合成同一事项", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-remix-"));
  const ffmpeg = process.env.FRAME_TEST_CAPTION_FFMPEG;
  const runtime = await buildLocalRuntime(
    dir,
    (blobs, db) =>
      new LocalRenderPort(db, blobs, () => new Date().toISOString(), {
        workRoot: path.join(dir, "media-work"),
        ...(ffmpeg ? { ffmpegPath: ffmpeg } : {}),
      }),
  );
  const service = runtime.service,
    owner = "editor",
    origin = "http://frame-remix.test";
  const app = buildFrameApp({
    agent: { service, uiOrigin: origin, resolveOwner: () => owner },
  });
  t.after(async () => {
    await app.close();
    await runtime.close();
    await rm(dir, { force: true, recursive: true });
  });
  const root = "/api/agent/v1",
    now = new Date().toISOString();
  const conversationId = service.createConversation(owner, {
    commandId: "room",
    title: "双语短片",
  }).conversation.id;
  const scope = { ownerId: owner, conversationId },
    db = runtime.database;
  const work = seedConfirmedWork(db, now, scope),
    current = () => requireWork(db, owner, conversationId, work.workId);
  assert.ok(work.content.kind === "artifact_revision");
  const approved = service.readRevision(
    owner,
    work.content.artifactId,
    work.content.revisionId,
  );
  assert.ok(approved.content.format === "markdown");
  assert.equal(
    reviewedNarration(
      db,
      current(),
      approved.content.text.replace(/[^\p{L}\p{N}]+/gu, ""),
    ),
    approved.content.text,
  );
  const audio = path.join(dir, "audio.wav"),
    vid = path.join(dir, "video.mp4"),
    musicFile = path.join(dir, "music.wav");
  const asrAudio = process.env.FRAME_TEST_CAPTION_AUDIO,
    duration = asrAudio ? 30000 : 3000,
    clickLimit = 8000;
  if (asrAudio) await copyFile(asrAudio, audio);
  else
    await command("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=1",
      audio,
    ]);
  const source = process.env.FRAME_TEST_CAPTION_VIDEO;
  await command("ffmpeg", [
    "-loglevel",
    "error",
    ...(source
      ? ["-stream_loop", "-1", "-i", source]
      : ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=24"]),
    "-an",
    "-t",
    String(duration / 1000 + 1),
    "-vf",
    "scale=640:360",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    vid,
  ]);
  await command("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=300:duration=2",
    musicFile,
  ]);
  const media = async (
    id: string,
    file: string,
    type: "audio/wav" | "video/mp4" | "image/png",
    ms: number | null,
    extras: Partial<MediaContent> = {},
  ) => {
    const blob = await runtime.production!.blobs.persistFromFileAsync(
      owner,
      conversationId,
      file,
      type,
      ms,
    );
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(
      id,
      conversationId,
      owner,
      id,
      type.split("/")[0]!,
      nextSeq(db, "artifacts", conversationId),
      now,
      now,
    );
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, owner, id)!,
      null,
      {
        title: id,
        kind: type.split("/")[0]!,
        content: {
          format: "media",
          blobId: blob.id,
          mimeType: type,
          durationMs: ms,
          ...extras,
        },
      },
      null,
      "user_upload",
    );
    return {
      kind: "artifact_revision" as const,
      artifactId: id,
      revisionId: row.id,
      digest: row.digest,
    };
  };
  const visual = await media("source-video", vid, "video/mp4", duration + 1000);
  const voice = await media(
    "source-voice",
    audio,
    "audio/wav",
    asrAudio ? 30000 : 1000,
    asrAudio
      ? {}
      : {
          dub: {
            text: "开场，Frame。",
            voice: "zh-CN",
            rate: "+0%",
            granularity: "word",
            boundaries: [
              { text: "开场", offsetMs: 90, durationMs: 280 },
              { text: "Frame", offsetMs: 400, durationMs: 420 },
            ],
          },
        },
  );
  const music = await media("instrumental", musicFile, "audio/wav", 2000);
  const ref = (r: RevisionRef) => ({
    artifactId: r.artifactId,
    revisionId: r.revisionId,
  });
  const headers = { origin, "x-video-factory-request": "studio" };
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url: root + url, headers, payload });
  const create = {
    commandId: "write-track",
    expectedRevision: current().revision,
    source: ref(voice),
    stylePreset: "clean_bottom",
  };
  const generated = await post(
    "/works/" + work.workId + "/subtitle-tracks",
    create,
  );
  assert.equal(generated.statusCode, 201, generated.body);
  const sr: SubtitleReceipt = generated.json(),
    v1 = service.readRevision(
      owner,
      sr.artifact.artifactId,
      sr.artifact.revisionId,
    );
  assert.ok(v1.content.format === "subtitles");
  t.diagnostic(
    JSON.stringify({ alignment: v1.content.alignment, cues: v1.content.cues }),
  );
  assert.deepEqual(
    (await post("/works/" + work.workId + "/subtitle-tracks", create)).json(),
    sr,
  );
  assert.equal(
    (
      await post("/works/" + work.workId + "/subtitle-tracks", {
        ...create,
        commandId: "stale",
      })
    ).statusCode,
    409,
  );
  assert.throws(
    () => service.readRevision("another-user", v1.artifactId, v1.revisionId),
    { code: "NOT_FOUND" },
  );
  const edit = {
    commandId: "correct-text",
    expectedRevision: 1,
    baseRevisionId: v1.revisionId,
    cues: v1.content.cues.map((c) => ({
      ...c,
      text: "镜头里的地球 Earth from orbit，字幕校对完毕。",
    })),
    stylePreset: "cinema_bilingual",
  };
  const editUrl = "/artifacts/" + v1.artifactId + "/subtitle-revisions";
  const saved = await post(editUrl, edit);
  assert.equal(saved.statusCode, 201, saved.body);
  const v2: SubtitleReceipt = saved.json();
  assert.deepEqual((await post(editUrl, edit)).json(), v2);
  assert.equal(
    (await post(editUrl, { ...edit, commandId: "conflict" })).statusCode,
    409,
  );
  const download = (r: RevisionRef, fmt: string) =>
    app.inject({
      url:
        root +
        "/artifacts/" +
        r.artifactId +
        "/revisions/" +
        r.revisionId +
        "/subtitles?format=" +
        fmt,
    });
  const before = await download(sr.artifact, "srt");
  assert.ok(before.body.includes(v1.content.cues[0].text));
  const vtt = await download(v2.artifact, "vtt");
  assert.ok(
    vtt.body.startsWith("WEBVTT") && vtt.body.includes("Earth from orbit"),
  );
  for (const response of [before, vtt]) {
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["cache-control"], "private, no-store");
  }
  service.accounts.bootstrap(owner,"local-fixture-owner");
  service.accounts.saveBudget(owner,{commandId:"no-paid-media",scope:"user",subjectId:owner,expectedRevision:0,conversationLimitMinor:0,dayLimitMinor:0,monthLimitMinor:0});
  const observed = await admitLocalIntent(runtime, scope, {
    workId: work.workId,
    title: "地球",
    scope: "原始素材",
    purpose: "draft",
    inputSources: [visual, voice, music],
    reviewInputs: [work.reviewInput],
    outputTarget: finalVideoTarget(),
    operations: [
      {
        operationId: "mix",
        outputSlot: "video",
        kind: "render",
        model: null,
        maxCreateAttempts: 1,
        inputs: [visual, voice, music],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 1280,
          height: 720,
          fps: 24,
          segments: [
            {
              kind: "video",
              inputSlot: 0,
              startMs: 0,
              durationMs: duration / 2,
            },
            {
              kind: "video",
              inputSlot: 0,
              startMs: duration / 2,
              durationMs: duration / 2,
            },
          ],
          segmentIds: ["first", "last"],
          narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
          music: {
            inputSlot: 2,
            sourceStartMs: 0,
            sourceDurationMs: 2000,
            timelineStartMs: 0,
            playDurationMs: duration,
            repeat: true,
            gain: 0.35,
            fadeInMs: 30,
            fadeOutMs: 90,
            duckUnderNarration: false,
          },
        },
      },
    ],
    finalOutput: { operationId: "mix", outputSlot: "video" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  });
  async function playable(id: string) {
    for (
      let i = 0;
      i < 8 && service.getRun(owner, id).state !== "succeeded";
      i++
    )
      await runtime.worker!.pollOnce();
    const run = service.getRun(owner, id);
    assert.equal(run.state, "succeeded", JSON.stringify(run.issue));
    return run.outputRevisions.at(-1)!;
  }
  const parent = observed.run.id,
    base = await playable(parent);
  const url = "/runs/" + parent,
    timeline: RemixTimeline = (
      await app.inject({
        url: root + url + "/remix-timeline?revisionId=" + base.revisionId,
      })
    ).json();
  assert.ok(timeline.available && timeline.musicGain === 0.35);
  const cuts = {
    commandId: "cut",
    expectedRevision: timeline.revision,
    baseRevisionId: base.revisionId,
    segments: [...timeline.segments].reverse().map((s) => ({
      id: s.id,
      startMs: s.startMs + 100,
      durationMs: s.durationMs,
    })),
    originalGain: 0.2,
    musicGain: 0.18,
    narrationGain: 0.92,
    duckUnderNarration: true,
    subtitles: {
      track: v2.artifact,
      mode: process.env.FRAME_TEST_CAPTION_MODE ?? "soft",
    },
  };
  const counts = () =>
    ["proposals", "authorizations", "user_actions", "tool_invocations"].map(
      (table) =>
        db
          .prepare("SELECT count(*) FROM " + table)
          .pluck()
          .get(),
    );
  const beforeCounts = counts();
  const unapproved = await post(url + "/remix-proposals", cuts);
  assert.equal(unapproved.statusCode, 400, unapproved.body);
  const group = parseCreationState(current()).groups.find((g) =>
    g.items.some(
      (i) =>
        i.draft?.kind === "artifact_revision" &&
        i.draft.revisionId === v2.artifact.revisionId,
    ),
  )!;
  const item = group.items.find((i) => i.role === "subtitle")!,
    messageId = newAgentId("msg");
  insertMessage(db, now, {
    id: messageId,
    ...scope,
    requestId: null,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "认可校对后的字幕。",
    target: null,
    createdSeq: nextSeq(db, "messages", conversationId),
    references: { ...emptyReferences(), artifacts: [v2.artifact] },
  });
  recordReviewConfirmation(
    db,
    now,
    scope,
    {
      workId: work.workId,
      groupId: group.id,
      items: [{ itemId: item.id, source: item.draft! }],
      action: "approve",
    },
    { kind: "user_message", messageId },
  );
  const began = performance.now();
  const responses = await Promise.all([
    post(url + "/remix-proposals", cuts),
    post(url + "/remix-proposals", cuts),
  ]);
  assert.equal(responses[0]!.statusCode, 201, responses[0]!.body);
  assert.deepEqual(responses[0]!.json(), responses[1]!.json());
  const receipt: LocalCreationReceipt = responses[0]!.json();
  assert.equal(receipt.run.remixOf, parent);
  assert.equal(receipt.run.finance, null);
  const after = await playable(receipt.run.id);
  const output = service.readRevision(
    owner,
    after.artifactId,
    after.revisionId,
  );
  assert.equal(after.artifactId, base.artifactId);
  assert.equal(output.baseRevisionId, base.revisionId);
  assert.ok(output.content.format === "media" && output.content.subtitles);
  const outputBlobId = output.content.blobId;
  const playing = await app.inject({
    url: root + "/blobs/" + output.content.blobId + "/content",
    headers: { range: "bytes=0-31" },
  });
  assert.equal(playing.statusCode, 206, playing.body.slice(0, 40));
  const elapsed = Math.round(performance.now() - began);
  const file = runtime.service.readBlob(owner, output.content.blobId).path;
  const probe = await command("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name",
    "-of",
    "json",
    file,
  ]);
  const codecs = JSON.parse(probe.stdout).streams.map(
    (s: { codec_name: string }) => s.codec_name,
  );
  assert.ok(codecs.includes("h264") && codecs.includes("aac"));
  assert.equal(codecs.includes("mov_text"), cuts.subtitles.mode === "soft");
  assert.deepEqual(counts(), beforeCounts);
  assert.match((await download(after, "srt")).body, /Earth from orbit/);
  assert.deepEqual(
    service.readRevision(owner, base.artifactId, base.revisionId).revisionId,
    base.revisionId,
  );
  assert.equal(
    (await post(url + "/remix-proposals", { ...cuts, commandId: "obsolete" }))
      .statusCode,
    409,
  );
  t.diagnostic(
    JSON.stringify({
      duration,
      clickToPlayableMs: elapsed,
      codecs,
      modelToolCalls: 0,
      providerCharges: 0,
      parent,
      remix: receipt.run.id,
    }),
  );
  if (asrAudio)
    assert.ok(elapsed < clickLimit, `30s 720p 重新合成 ${elapsed}ms`);
  // 从刚确认的具体修订导出，和实际提交的剪辑参数逐条比较。
  const verifier=fileURLToPath(new URL("./helpers/inspect-edit-archive.py",import.meta.url));
  for(const format of ["fcpxml","otio","jianying"]){
    const exported=await app.inject({url:root+"/runs/"+receipt.run.id+"/export?format="+format+"&revisionId="+after.revisionId});
    assert.equal(exported.statusCode,200,exported.statusCode===200?format:exported.body);
    assert.equal(exported.headers["x-content-type-options"],"nosniff");
    assert.equal(exported.headers["cache-control"],"private, no-store");
    assert.match(String(exported.headers["content-disposition"]),/attachment/);
    const archive=path.join(dir,format+".zip");await writeFile(archive,exported.rawPayload);
    const inspected=await command(process.env.FRAME_TEST_NLE_PYTHON ?? "python3",[verifier,archive,format,String(duration),String(asrAudio?30000:1000),...(process.env.FRAME_TEST_NLE_PYTHON?["--native"]:[])]);
    t.diagnostic(inspected.stdout.trim());
    if(process.env.FRAME_TEST_EXPORT_DIR)await copyFile(archive,path.join(process.env.FRAME_TEST_EXPORT_DIR,format+".zip"));
  }
  assert.deepEqual(counts(),beforeCounts);

  // 导出兼容旧工程的边界样本，沿用真实 24 fps 成片，再用独立源文件冻结带尾音的旧时间线。
  const mixedVideo = path.join(dir, "source-30fps.mp4"), still = path.join(dir, "still.png");
  await command("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30", "-frames:v", "31", "-c:v", "libx264", "-preset", "ultrafast", mixedVideo]);
  await command("ffmpeg", ["-v", "error", "-i", mixedVideo, "-frames:v", "1", still]);
  const mixedSource = await media("视频源-30fps", mixedVideo, "video/mp4", 1033);
  const stillSource = await media("静帧源", still, "image/png", null);
  const exportedRun = runRow(db, receipt.run.id), snapshot = snapshotFor(db, exportedRun);
  const render = snapshot.spec.operations.find(op => op.operationId === snapshot.spec.finalOutput.operationId);
  assert.ok(render?.kind === "render" && render.parameters.assembly === "mixed_concat");
  render.inputs = [mixedSource, stillSource, voice, music];
  render.parameters = {
    assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
    segmentIds: ["mixed-video", "mixed-still"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 900 },
      { kind: "image", inputSlot: 1, durationMs: duration - 1200, kenBurns: "zoom_in" },
    ],
    narration: { inputSlot: 2, timelineStartMs: duration - 200, gain: 1 },
    music: { inputSlot: 3, timelineStartMs: duration - 250, playDurationMs: 250,
      sourceStartMs: 0, sourceDurationMs: 125, gain: 0.1, repeat: true, fadeInMs: 0, fadeOutMs: 60, duckUnderNarration: false },
  };
  const olderSnapshot = newAgentId("snap"), olderRun = newAgentId("run");
  db.transaction(() => {
    db.prepare("INSERT INTO production_snapshots VALUES(?,?,?,?)").run(olderSnapshot, JSON.stringify(snapshot.spec), digestOf(snapshot.spec), now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,title,state,created_seq,created_at,updated_at) " +
      "SELECT ?,owner_id,conversation_id,work_id,?,title,'succeeded',created_seq+1,created_at,updated_at FROM production_runs WHERE id=?")
      .run(olderRun, olderSnapshot, receipt.run.id);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES(?,?,?,'succeeded',?)")
      .run(olderRun, render.operationId, JSON.stringify(render), outputBlobId);
  })();
  const mixed = await app.inject({ url: root + "/runs/" + olderRun + "/export?format=fcpxml" });
  assert.equal(mixed.statusCode, 200, mixed.statusCode === 200 ? "" : mixed.body);
  const mixedArchive = path.join(dir, "mixed-rate.zip");
  await writeFile(mixedArchive, mixed.rawPayload);
  const boundary = await command(process.env.FRAME_TEST_NLE_PYTHON ?? "python3", [verifier, mixedArchive, "fcpxml", String(duration), "200", "--mixed-rate"]);
  t.diagnostic(boundary.stdout.trim());
  if (process.env.FRAME_TEST_CAPTION_COPY)
    await copyFile(file, process.env.FRAME_TEST_CAPTION_COPY);
});
