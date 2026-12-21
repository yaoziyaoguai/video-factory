import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type {
  CreateSubtitleTrack,
  MediaContent,
  OperationSpec,
  ProductionSpec,
  RevisionRef,
  SpeechBoundary,
  SubtitleTrack,
} from "../src/shared/agent/generated/contracts.js";
import { getArtifactRow, getRevisionRow, insertRevision, rowToArtifactRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordWorkReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import {
  calibratePaidSpeechSubtitles,
  canonicalizeSpeechForCalibration,
  SPEECH_CALIBRATION_NOTICE_PREFIX,
} from "../src/server/agent/speech-subtitle-calibration.js";
import {
  createSubtitle,
  editSubtitles,
  registerSubtitle,
  resolvedSubtitle,
} from "../src/server/agent/subtitle-service.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const STUB_ASR_PYTHON = `#!/bin/sh
echo "$$ $4" >> "$FRAME_TEST_SPEECH_CAL_DIR/calls.log"
cat "$FRAME_TEST_SPEECH_CAL_DIR/timing.json"
`;

/** 将文本按单字或指定短词切分为带真实递增时间戳的模拟 ASR 词边界。 */
function synthesizeAsrTiming(
  segments: ReadonlyArray<{ tokens: readonly string[]; startMs: number; stepMs: number }>,
): SpeechTiming {
  const words: SpeechBoundary[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (const seg of segments) {
    let cursor = seg.startMs;
    starts.push(cursor);
    for (const tok of seg.tokens) {
      const durationMs = Math.max(120, Math.round(seg.stepMs * Math.max(1, tok.length)));
      words.push({ text: tok, offsetMs: cursor, durationMs });
      cursor += durationMs + 10;
    }
    ends.push(cursor - 10);
  }
  return { words, starts, ends };
}

// 100% 虚构的长篇商业导览旁白（20 句、约 370 字、约 80.352 秒），覆盖专名、年份、大数、小数、百分数、否定与结尾长句。
const SYNTHETIC_LONG_SENTENCES: readonly string[] = [
  "大家好，我是星岚光电的虚拟讲解员云禾儿。",
  "欢迎来到位于青禾新区的星岚智能观测中心。",
  "星岚光电创立于2001年，至今深耕精密光学制造。",
  "自2011年起，我们全面升级自动化检测产线。",
  "整座核心展厅总面积达13500平方米。",
  "展厅内共有150台全自动光学分选设备。",
  "新产线让年度综合检测效率提升35%。",
  "在恒温22.5度的无尘车间里，工作人员不需要人工接触原料。",
  "这套系统搭载星岚自研的璇玑双光谱工艺，兼顾高速扫描与微米级复检。",
  "每一批镜片出厂前都会经历12道全流程品质核验。",
  "2026年投入运行的二期厂区预计年产能突破1.2万套。",
  "在低温负15度的耐候实验室里，器件同样保持稳定运行。",
  "研发团队坚持自主设计，所有核心算法从未依赖外部黑盒模块。",
  "通过云端数字孪生看板，工程师可以实时追踪每条产线的能耗指标。",
  "过去五年，单位产值综合能耗累计下降18.4%。",
  "园区屋顶铺设了分布式光伏阵列，实现绿色低碳生产。",
  "访客还能在互动体验区近距离观察光学棱镜的折射原理。",
  "我们的质检档案全程留痕，确保每一件产品都可追溯来源。",
  "感谢各位嘉宾今天莅临青禾观测中心参观指导。",
  "期待未来与更多合作伙伴携手同行，一起见证精密光学点亮更多日常场景的崭新篇章。",
];

const SYNTHETIC_LONG_SCRIPT = SYNTHETIC_LONG_SENTENCES.join("");

// 模拟真实 Whisper ASR 在上述 80.352 秒配音上的典型混合误差（含同音、繁简混写、跨句单字、口语数字、200 1、2021、13 50. 及结尾长句）。
function buildRealisticSyntheticAsrTiming(): SpeechTiming {
  const asrTexts: readonly string[][] = [
    // 1) 首句自我介绍：品牌同音错、4 处错字且漏 1 个儿化字
    Array.from("大家好我是新蓝光店的虚拟讲解员云和"),
    // 2) 繁简混写 + 专名同音
    ["歡迎", "來到", "位於", "清河", "新區", "的", "星藍", "智能", "觀測", "中心"],
    // 3) 成立日期中间断开 "200" + "1" + 品牌同音
    ["新蓝", "光店", "创立于", "200", "1", "年", "至今", "深耕", "精密", "光学", "制造"],
    // 4) 严重年份数字冲突 2011 -> 2021
    ["自", "2021", "年", "起", "我们", "全面", "升级", "自动化", "检测", "产线"],
    // 5) 严重大数拆碎冲突 13500 -> "13" + "50."
    ["整座", "核心", "展厅", "总面积", "达", "13", "50.", "平方米"],
    // 6) 口语数字 一百五十 -> 150
    ["展厅", "内", "共有", "一百", "五十", "台", "全自动", "光学", "分选", "设备"],
    // 7) 口语百分数 百分之三十五 -> 35%（跨词拆分）
    ["新", "产线", "让", "年度", "综合", "检测", "效率", "提升", "百分之", "三十五"],
    // 8) 繁体無塵 + 小数口语 二十二点五 -> 22.5 + 保留否定“不需要”
    ["在", "恆溫", "二十二", "點五", "度", "的", "無塵", "車間", "裡", "工作人員", "不需要", "人工", "接觸", "原料"],
    // 9) 密集专名/同音/繁体工艺句（~25字里多处专名与同音/繁体）
    Array.from("這套系統搭載新藍自研的玄機雙光譜工藝兼顧高速掃描與微米級複檢"),
    // 10) 口语数字 十二 -> 12
    ["每", "一批", "镜片", "出厂", "前", "都会", "经历", "十二", "道", "全流程", "品质", "核验"],
    // 11) 口语年份 二零二六 -> 2026 + 一万两千 -> 1.2万
    ["二零", "二六", "年", "投入", "运行", "的", "二期", "厂区", "预计", "年产能", "突破", "一万", "两千", "套"],
    // 12) 繁体負十五 -> 负15
    ["在", "低温", "負", "十五", "度", "的", "耐候", "实验室", "里", "器件", "同样", "保持", "稳定", "运行"],
    // 13) 保留否定“从未”
    ["研发", "团队", "坚持", "自主", "设计", "所有", "核心", "算法", "从未", "依赖", "外部", "黑盒", "模块"],
    // 14) 繁简混写
    ["通過", "雲端", "數字", "孿生", "看板", "工程師", "可以", "實時", "追蹤", "每條", "產線", "的", "能耗", "指標"],
    // 15) 口语小数 十八点四% -> 18.4%
    ["过去", "五年", "单位", "产值", "综合", "能耗", "累计", "下降", "百分之", "十八点四"],
    // 16) 正常
    ["园区", "屋顶", "铺设", "了", "分布式", "光伏", "阵列", "实现", "绿色", "低碳", "生产"],
    // 17) 跨句单字
    Array.from("访客还能在互动体验区近距离观察光学棱镜的折射原理"),
    // 18) 正常
    ["我们", "的", "质检", "档案", "全程", "留痕", "确保", "每", "一件", "产品", "都", "可", "追溯", "来源"],
    // 19) 专名同音
    ["感谢", "各位", "嘉宾", "今天", "莅临", "清河", "观测", "中心", "参观", "指导"],
    // 20) 结尾超 5.2s 长句（单字流约 5.5s，若硬卡 5200ms 会把末尾“章”切成孤立 1 字 180ms！）
    Array.from("期待未来与更多合作伙伴携手同行一起见证精密光学点亮更多日常场景的崭新篇章"),
  ];

  const words: SpeechBoundary[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 120;
  for (let s = 0; s < asrTexts.length; s++) {
    const tokens = asrTexts[s]!;
    starts.push(cursor);
    const isEndingLong = s === asrTexts.length - 1;
    for (const tok of tokens) {
      const durationMs = isEndingLong ? 140 : Math.max(130, tok.length * 160);
      words.push({ text: tok, offsetMs: cursor, durationMs });
      cursor += durationMs + (isEndingLong ? 15 : 20);
    }
    ends.push(cursor - 20);
    // 句间真实停顿（部分句间无大停顿，模拟连续跨句单字衔接）
    cursor += s === 16 ? 80 : 480;
  }
  return { words, starts, ends };
}

test("canonicalizeSpeechForCalibration 通用处理繁简混写、口语数字、百分比与负号边界", () => {
  const cases: Array<[string, string[]]> = [
    ["一百五十台", ["150"]],
    ["一百零五台", ["105"]],
    ["一百五台", ["150"]],
    ["百分之三十五", ["35%"]],
    ["35%", ["35%"]],
    ["二零二六年", ["2026"]],
    ["一點二萬套", ["12000"]],
    ["1.2万套", ["12000"]],
    ["13,500平方米", ["13500"]],
    ["負十五度", ["-15"]],
    ["-15度", ["-15"]],
    ["2026-12-16", ["2026", "12", "16"]],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(canonicalizeSpeechForCalibration(input).numbers, expected, `数字归一失败: ${input}`);
  }
  // 繁体否定字“無/沒”归一为“无/没”，避免无尘/無塵误报否定反转
  assert.deepEqual(canonicalizeSpeechForCalibration("無塵車間沒有污染").negations, ["无", "没"]);
});

test("calibratePaidSpeechSubtitles：80s 370字虚构长稿支持繁简/同音/单字/数字校准、防孤立单字尾与防拆数字单位，并输出数字重点核听提示", () => {
  const timing = buildRealisticSyntheticAsrTiming();
  const durationMs = Math.max(80352, (timing.ends.at(-1) ?? 79000) + 400);
  const result = calibratePaidSpeechSubtitles(timing, durationMs, SYNTHETIC_LONG_SCRIPT);

  assert.equal(result.calibrated, true);
  const fullText = result.cues.map((c) => c.text).join("");
  // 完整冻结原稿保留：首句儿化字与专名、2001年公司名、2011、13500、150、35%、22.5、璇玑工艺、1.2万、负15、18.4% 全部准确映射
  assert.equal(fullText, SYNTHETIC_LONG_SCRIPT);

  // 结尾长句应提前在自然逗号处断开，绝不硬切成孤立 1–2 字超短尾
  const lastCue = result.cues.at(-1)!;
  assert.ok(lastCue.text.replace(/[^\p{L}\p{N}]/gu, "").length >= 4, `结尾字幕不得被硬切成孤立单字尾: ${lastCue.text}`);
  assert.ok(lastCue.endMs - lastCue.startMs >= 500, `结尾字幕时长过短: ${lastCue.endMs - lastCue.startMs}ms`);

  // 数字与紧邻量词单位（2001年、2011年、13500平方米、150台、22.5度、1.2万套）不得跨 cue 拆断
  for (const token of ["2001年", "2011年", "13500平方米", "150台", "22.5度", "1.2万套"]) {
    assert.ok(
      result.cues.some((cue) => cue.text.includes(token)),
      `数字与单位不应跨句拆开: ${token}`,
    );
  }

  // 明确给出数字重点核听提示（含句位、时间段、转写↔原稿短对照），绝不声称已听辨或自动认可
  assert.ok(result.reviewNotice, "存在局部 ASR 数字冲突时必须返回明确重点核听提示");
  assert.ok(result.reviewNotice.startsWith(SPEECH_CALIBRATION_NOTICE_PREFIX));
  assert.match(result.reviewNotice, /转写「200 1」↔ 原稿「2001」/);
  assert.match(result.reviewNotice, /转写「2021」↔ 原稿「2011」/);
  assert.match(result.reviewNotice, /转写「13 50\.」↔ 原稿「13500」/);
  assert.match(result.reviewNotice, /系统未核听|请试听/);
  assert.match(result.reviewNotice, /尚未认可/);
});

test("calibratePaidSpeechSubtitles：缺段漏读、首尾截断、否定反转与无关音频严格保守保留真实转写", () => {
  // 1) 中段漏读一整句：绝不伪造/塞入未读原稿，整轨保守保留真实 ASR + 明确提示
  const fiveSentences = SYNTHETIC_LONG_SENTENCES.slice(0, 6);
  const fullScript = fiveSentences.join("");
  const skippedTiming = synthesizeAsrTiming([
    { tokens: ["大家好", "我是", "星岚", "光电", "的", "虚拟", "讲解员", "云禾儿"], startMs: 100, stepMs: 150 },
    { tokens: ["欢迎", "来到", "位于", "青禾", "新区", "的", "星岚", "智能", "观测", "中心"], startMs: 2800, stepMs: 150 },
    // 跳过第 3、4 句！
    { tokens: ["整座", "核心", "展厅", "总面积", "达", "13500", "平方米"], startMs: 5600, stepMs: 150 },
    { tokens: ["展厅", "内", "共有", "150", "台", "全自动", "光学", "分选", "设备"], startMs: 8200, stepMs: 150 },
  ]);
  const skippedRes = calibratePaidSpeechSubtitles(skippedTiming, 12000, fullScript);
  assert.equal(skippedRes.calibrated, false);
  assert.ok(!skippedRes.cues.map((c) => c.text).join("").includes("2001"), "漏读原稿绝不能被塞进字幕");
  assert.ok(!skippedRes.cues.map((c) => c.text).join("").includes("2011"), "漏读原稿绝不能被塞进字幕");
  assert.match(skippedRes.reviewNotice ?? "", /漏读|缺段/);

  // 2) 首段截断：片头整句缺失 -> 保守保留真实转写
  const headCutTiming = synthesizeAsrTiming([
    { tokens: ["欢迎", "来到", "位于", "青禾", "新区", "的", "星岚", "智能", "观测", "中心"], startMs: 100, stepMs: 150 },
    { tokens: ["星岚", "光电", "创立于", "2001", "年", "至今", "深耕", "精密", "光学", "制造"], startMs: 2900, stepMs: 150 },
    { tokens: ["自", "2011", "年", "起", "我们", "全面", "升级", "自动化", "检测", "产线"], startMs: 5900, stepMs: 150 },
  ]);
  const headCutRes = calibratePaidSpeechSubtitles(
    headCutTiming,
    10000,
    SYNTHETIC_LONG_SENTENCES.slice(0, 4).join(""),
  );
  assert.equal(headCutRes.calibrated, false);
  assert.match(headCutRes.reviewNotice ?? "", /截断|漏读|缺段/);

  // 3) 否定反转（“不需要人工接触”被识成“需要人工接触”）：该句严格保留真实转写，绝不静默改回否定句
  const negScript = [
    "欢迎来到星岚智能观测中心。",
    "这里共有150台全自动光学分选设备。",
    "在恒温22.5度的无尘车间里，工作人员不需要人工接触原料。",
    "园区屋顶铺设了分布式光伏阵列，实现绿色低碳生产。",
    "感谢各位嘉宾今天莅临青禾观测中心参观指导。",
  ].join("");
  const negTiming = synthesizeAsrTiming([
    { tokens: ["欢迎", "来到", "星蓝", "智能", "观测", "中心"], startMs: 100, stepMs: 160 },
    { tokens: ["这里", "共有", "一百五十", "台", "全自动", "光学", "分选", "设备"], startMs: 2500, stepMs: 160 },
    { tokens: ["在", "恒温", "22.5", "度", "的", "无尘", "车间", "里", "工作", "人员", "需要", "人工", "接触", "原料"], startMs: 5500, stepMs: 150 },
    { tokens: ["园区", "屋顶", "铺设", "了", "分布式", "光伏", "阵列", "实现", "绿色", "低碳", "生产"], startMs: 9200, stepMs: 150 },
    { tokens: ["感谢", "各位", "嘉宾", "今天", "莅临", "清河", "观测", "中心", "参观", "指导"], startMs: 12800, stepMs: 150 },
  ]);
  const negRes = calibratePaidSpeechSubtitles(negTiming, 17000, negScript);
  const negJoined = negRes.cues.map((c) => c.text).join("");
  assert.ok(!negJoined.includes("不需要人工接触"), "否定偏离句绝不能静默改写回冻结原稿");
  assert.ok(negJoined.includes("需要人工接触"), "否定偏离句必须保留真实 ASR 转写");
  assert.ok(negJoined.includes("星岚智能观测中心"), "其余一致段落仍可正常校准");
  assert.match(negRes.reviewNotice ?? "", /否定词偏差/);

  // 4) 完全无关音频：整轨保守保留真实转写
  const unrelatedTiming = synthesizeAsrTiming([
    { tokens: ["清晨", "的", "港口", "吹过", "一阵", "海风", "渡轮", "缓缓", "离岸"], startMs: 100, stepMs: 160 },
    { tokens: ["远方", "灯塔", "闪烁", "着", "微弱", "信号", "照亮", "航道"], startMs: 3200, stepMs: 160 },
  ]);
  const unrelatedRes = calibratePaidSpeechSubtitles(unrelatedTiming, 7000, SYNTHETIC_LONG_SENTENCES.slice(0, 2).join(""));
  assert.equal(unrelatedRes.calibrated, false);
  assert.ok(unrelatedRes.cues.map((c) => c.text).join("").includes("港口"));
  assert.ok(unrelatedRes.reviewNotice);
});

async function setupPaidSpeechEnv(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "frame-speech-cal-"));
  const asrHome = path.join(root, "asr-home");
  const records = path.join(root, "records");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"));
  await mkdir(records);
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  await writeFile(path.join(asrHome, "bin", "python"), STUB_ASR_PYTHON, { mode: 0o755 });
  const saved = {
    FRAME_ASR_HOME: process.env.FRAME_ASR_HOME,
    FRAME_TEST_SPEECH_CAL_DIR: process.env.FRAME_TEST_SPEECH_CAL_DIR,
  };
  Object.assign(process.env, { FRAME_ASR_HOME: asrHome, FRAME_TEST_SPEECH_CAL_DIR: records });
  const runtime = await buildLocalRuntime(root);
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "owner-cal";
  let tick = 0;
  const clock = () => `2026-12-17T08:${String(Math.floor(tick / 60)).padStart(2, "0")}:${String((tick++) % 60).padStart(2, "0")}.000Z`;
  const conversationId = runtime.service.createConversation(owner, { commandId: "conv-cal", title: "付费配音校准" }).conversation.id;
  const scope = { ownerId: owner, conversationId };
  const workId = seedConfirmedWork(db, clock(), scope).workId;

  const setTiming = (timing: SpeechTiming) =>
    writeFile(path.join(records, "timing.json"), JSON.stringify(timing));

  const callCount = async () => {
    try {
      return (await readFile(path.join(records, "calls.log"), "utf8")).split("\n").filter(Boolean).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };

  /** 在真实 SQLite 中写入一条已完成（无 dub、未建 voice 项）的非 Edge 付费 speech 运行与产物。 */
  const seedPaidSpeechOutput = async (options: {
    tag: string;
    targetWorkId?: string;
    targetConversationId?: string;
    targetOwnerId?: string;
    durationMs?: number;
    opState?: "succeeded" | "failed" | "cancelled";
    standaloneFinal?: boolean;
    scriptInput: { kind: "text"; text: string } | { kind: "markdown"; narrationText: string; bodyText?: string };
    mismatchedOpBlob?: boolean;
  }): Promise<{ ref: RevisionRef; blobId: string; runId: string }> => {
    const oId = options.targetOwnerId ?? owner;
    const cId = options.targetConversationId ?? conversationId;
    const wId = options.targetWorkId ?? workId;
    const durationMs = options.durationMs ?? 80352;
    const now = clock();

    let opInput: OperationSpec["inputs"][number];
    if (options.scriptInput.kind === "text") {
      opInput = { kind: "text", text: options.scriptInput.text };
    } else {
      const mdArtId = newAgentId("art");
      db.prepare(
        "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'script',?,0,?,?,?)",
      ).run(mdArtId, cId, oId, `旁白脚本 ${options.tag}`, wId, nextSeq(db, "artifacts", cId), now, now);
      const mdRev = insertRevision(
        db,
        now,
        getArtifactRow(db, oId, mdArtId)!,
        null,
        {
          kind: "script",
          title: `旁白脚本 ${options.tag}`,
          content: {
            format: "markdown",
            text: options.scriptInput.bodyText ?? "镜头说明（不得被当成旁白朗读）。",
            narrationText: options.scriptInput.narrationText,
          },
        },
        null,
        "delivered",
      );
      opInput = { kind: "artifact_revision", artifactId: mdArtId, revisionId: mdRev.id, digest: mdRev.digest };
    }

    const opId = `speech-${options.tag}`;
    const speechOp: OperationSpec = {
      operationId: opId,
      kind: "speech",
      outputSlot: "audio",
      model: {
        providerId: "minimax",
        modelId: "speech-2.6-hd",
        connectionId: "conn-minimax",
        configurationRevisionId: "cfg-minimax-speech-1",
      },
      inputs: [opInput],
      parameters: { voiceId: "presenter_cn_1", format: "mp3" },
      quotePerAttempt: { currency: "CNY", amountMinor: 120 },
      priceKind: "estimate",
      maxCreateAttempts: 1,
    };
    const renderOpId = `render-${options.tag}`;
    const operations: [OperationSpec, ...OperationSpec[]] = options.standaloneFinal === false
      ? [
          speechOp,
          {
            operationId: renderOpId,
            kind: "render",
            outputSlot: "video",
            model: { providerId: "local", modelId: "ffmpeg", connectionId: "local", configurationRevisionId: "local-1" },
            inputs: [{ kind: "operation_output", producerOperationId: opId, outputSlot: "audio" }],
            parameters: {
              assembly: "narrated_concat",
              videoInputSlots: [],
              narrationInputSlot: 0,
              width: 1280,
              height: 720,
              fps: 24,
            },
            quotePerAttempt: { currency: "CNY", amountMinor: 0 },
            maxCreateAttempts: 1,
          } as unknown as OperationSpec,
        ]
      : [speechOp];

    const spec: ProductionSpec = {
      type: "paid_production",
      workId: wId,
      title: `商业导览配音 ${options.tag}`,
      requestSource: { requestId: newAgentId("req"), messageId: newAgentId("msg") },
      scope: "单条 MiniMax 付费配音",
      purpose: "production",
      inputSources: [],
      reviewInputs: [],
      maxSpend: { currency: "CNY", amountMinor: 120 },
      operations,
      finalOutput: {
        operationId: options.standaloneFinal === false ? renderOpId : opId,
        outputSlot: options.standaloneFinal === false ? "video" : "audio",
      },
    };
    const specJson = canonicalJson(spec);
    const snapshotId = newAgentId("snap");
    const proposalId = newAgentId("prop");
    const runId = newAgentId("run");
    db.prepare(
      "INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)",
    ).run(snapshotId, specJson, digestOf(spec), now);
    db.prepare(
      "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','预计 ¥1.20',?,?,1,?,?,?)",
    ).run(proposalId, cId, oId, digestOf(spec), specJson, "2026-12-18T00:00:00.000Z", runId, nextSeq(db, "proposals", cId), now, now);
    const nextRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 FROM production_runs WHERE conversation_id = ?").pluck().get(cId) as number);
    db.prepare(
      "INSERT INTO production_runs(id,conversation_id,owner_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)",
    ).run(runId, cId, oId, wId, snapshotId, proposalId, spec.title, nextRunSeq, now, now);

    const file = path.join(root, `paid-${options.tag}.mp3`);
    await writeFile(file, `ID3-paid-${options.tag}`);
    const blob = await blobs.persistFromFileAsync(oId, cId, file, "audio/mpeg", durationMs);
    const artId = newAgentId("art");
    const revId = newAgentId("rev");
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType: "audio/mpeg",
      durationMs,
    };
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,?,1,?,?,?)",
    ).run(artId, cId, oId, spec.title, wId, revId, nextSeq(db, "artifacts", cId), now, now);
    db.prepare(
      "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,?,'production_output',?,?,NULL,?)",
    ).run(revId, artId, runId, digestOf(content), canonicalJson(content), now);
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);

    let opBlobId = blob.id;
    if (options.mismatchedOpBlob) {
      const otherFile = path.join(root, `other-blob-${options.tag}.mp3`);
      await writeFile(otherFile, `ID3-other-${options.tag}`);
      opBlobId = (await blobs.persistFromFileAsync(oId, cId, otherFile, "audio/mpeg", durationMs)).id;
    }
    db.prepare(
      "INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,?,?,?)",
    ).run(runId, opId, canonicalJson(speechOp), options.opState ?? "succeeded", opBlobId, revId);

    return { ref: { artifactId: artId, revisionId: revId }, blobId: blob.id, runId };
  };

  const seedNonPaidAudio = async (
    tag: string,
    origin: "user_upload" | "library_import",
    durationMs: number,
    targetWorkId: string | null = workId,
  ): Promise<RevisionRef> => {
    const now = clock();
    const file = path.join(root, `${origin}-${tag}.mp3`);
    await writeFile(file, `ID3-${origin}-${tag}`);
    const blob = await blobs.persistFromFileAsync(owner, conversationId, file, "audio/mpeg", durationMs);
    const artId = newAgentId("art");
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,0,?,?,?)",
    ).run(artId, conversationId, owner, `${origin}-${tag}`, targetWorkId, nextSeq(db, "artifacts", conversationId), now, now);
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType: "audio/mpeg",
      durationMs,
      ...(origin === "user_upload"
        ? { upload: { fileName: `${tag}.mp3`, sizeBytes: 2048, rights: "owned_or_licensed" as const } }
        : {}),
    };
    const rev = insertRevision(db, now, getArtifactRow(db, owner, artId)!, null, { title: `${origin}-${tag}`, kind: "audio", content }, null, origin);
    return { artifactId: artId, revisionId: rev.id };
  };

  const readTrack = (ref: RevisionRef): SubtitleTrack => {
    const row = getRevisionRow(db, ref.artifactId, ref.revisionId);
    assert.ok(row);
    const parsed = rowToArtifactRevision(row).content;
    assert.equal(parsed.format, "subtitles");
    return parsed;
  };

  const makeInput = (commandId: string, source: RevisionRef, targetWorkId = workId): CreateSubtitleTrack => ({
    commandId,
    expectedRevision: requireWork(db, owner, conversationId, targetWorkId).revision,
    source,
    stylePreset: "clean_bottom",
  });

  return {
    runtime,
    db,
    blobs,
    owner,
    conversationId,
    scope,
    workId,
    clock,
    setTiming,
    callCount,
    seedPaidSpeechOutput,
    seedNonPaidAudio,
    readTrack,
    makeInput,
  };
}

test("createSubtitle 端到端：非 Edge 付费配音校准、配音与字幕同组审阅、不改 dub、认可门禁与升级后复用旧配音 track.words 重校", async (t) => {
  const fx = await setupPaidSpeechEnv(t);
  const timing = buildRealisticSyntheticAsrTiming();
  const durationMs = Math.max(80352, (timing.ends.at(-1) ?? 79000) + 400);
  await fx.setTiming(timing);

  // 1) 首次对已完成但未建 voice 项的付费 MiniMax 配音生成字幕（inline text 冻结原稿）
  const paid1 = await fx.seedPaidSpeechOutput({
    tag: "minimax-1",
    durationMs,
    scriptInput: { kind: "text", text: SYNTHETIC_LONG_SCRIPT },
  });
  const r1 = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-paid-1", paid1.ref),
    { id: "req-paid-1", check: () => {} },
  );
  assert.equal(await fx.callCount(), 1);
  const track1 = fx.readTrack(r1.artifact);
  assert.equal(track1.alignment, "local_asr");
  assert.equal(track1.words?.length, timing.words.length);
  assert.equal(track1.cues.map((c) => c.text).join(""), SYNTHETIC_LONG_SCRIPT);

  // 配音原修订 content.dub 绝不被改写，且 voice + subtitle 已一起进入「配音与字幕」审阅组（均未认可、不设 required）
  const voiceRevRow1 = getRevisionRow(fx.db, paid1.ref.artifactId, paid1.ref.revisionId)!;
  const voiceContent1 = rowToArtifactRevision(voiceRevRow1).content;
  assert.equal(voiceContent1.format, "media");
  assert.equal(voiceContent1.dub, undefined, "绝不伪造或改写非 Edge 配音的 dub 字段");
  assert.ok(voiceRevRow1.creation_binding_json, "独立付费配音应自动写入审阅组 binding");

  const work1 = requireWork(fx.db, fx.owner, fx.conversationId, fx.workId);
  const jointGroup = parseCreationState(work1).groups.find((g) => g.title === "配音与字幕")!;
  assert.ok(jointGroup, "已有非 Edge 付费语音与新字幕应同入「配音与字幕」审阅组");
  const voiceItem = jointGroup.items.find((i) => i.role === "voice")!;
  const subItem = jointGroup.items.find((i) => i.role === "subtitle")!;
  assert.equal(voiceItem.required, false);
  assert.equal(subItem.required, false);
  assert.equal(voiceItem.approved, null, "配音绝不自动认可");
  assert.equal(subItem.approved, null, "字幕绝不自动认可");
  assert.match(jointGroup.nextIntent ?? "", new RegExp(`^${SPEECH_CALIBRATION_NOTICE_PREFIX}`));
  assert.match(jointGroup.nextIntent ?? "", /转写「2021」↔ 原稿「2011」/);
  assert.match(jointGroup.nextIntent ?? "", /转写「13 50\.」↔ 原稿「13500」/);

  // 原认可门禁保持生效
  assert.throws(
    () => resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: r1.artifact, mode: "burn_in" }),
    /尚未认可/,
  );
  // 同 commandId 幂等重放不重跑 ASR
  const replayed = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-paid-1", paid1.ref),
    { id: "req-paid-1", check: () => {} },
  );
  assert.deepEqual(replayed, r1);
  assert.equal(await fx.callCount(), 1);

  // 2) 应用升级后场景：复用“升级前已完成配音 + 升级前旧未认可 raw ASR 草稿（含 track.words，无 voice 项）”重校
  //    -> 0 次新付费、0 次重跑 Whisper（直接复用 track.words）、原地升版 v1->v2 保留旧版、把旧配音挂入同组
  const paidLegacy = await fx.seedPaidSpeechOutput({
    tag: "legacy-upgrade",
    durationMs,
    scriptInput: { kind: "markdown", narrationText: SYNTHETIC_LONG_SCRIPT },
  });
  const legacyRawSub = registerSubtitle(
    fx.db,
    fx.clock(),
    fx.scope,
    requireWork(fx.db, fx.owner, fx.conversationId, fx.workId),
    paidLegacy.ref,
    {
      format: "subtitles",
      source: paidLegacy.ref,
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      words: timing.words,
      cues: [{ id: "old-1", startMs: 120, endMs: 2000, text: "旧版未校准错字转写。" }],
    },
    "req-pre-upgrade",
    paidLegacy.runId,
  );
  const callsBeforeRecal = await fx.callCount();
  const recalReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-upgrade-recal", paidLegacy.ref),
    { id: "req-upgrade-recal", check: () => {} },
  );
  assert.equal(await fx.callCount(), callsBeforeRecal, "复用已有未手改同源 track.words 重校不得重跑 Whisper ASR");
  assert.equal(recalReceipt.artifact.artifactId, legacyRawSub.artifact.artifactId, "应原地升版未认可旧字幕项");
  assert.equal(recalReceipt.revisionNumber, 2);
  assert.equal(fx.readTrack(recalReceipt.artifact).cues.map((c) => c.text).join(""), SYNTHETIC_LONG_SCRIPT);
  // 旧 v1 保持不可变
  assert.equal(fx.readTrack(legacyRawSub.artifact).cues[0]!.text, "旧版未校准错字转写。");
  // 旧配音现已补绑 creation_binding_json 且进入同审阅组
  assert.ok(getRevisionRow(fx.db, paidLegacy.ref.artifactId, paidLegacy.ref.revisionId)?.creation_binding_json);

  // 3) 用户手工「校对字幕」保存 v3 后：清除过期校准提示，且后续重校绝不覆盖用户手改也不再跑 ASR
  const manualV3 = editSubtitles(
    fx.db,
    fx.clock,
    getArtifactRow(fx.db, fx.owner, recalReceipt.artifact.artifactId)!,
    {
      commandId: "cmd-manual-v3",
      expectedRevision: recalReceipt.revisionNumber,
      baseRevisionId: recalReceipt.artifact.revisionId,
      stylePreset: "clean_bottom",
      cues: [{ id: "cue-1", startMs: 120, endMs: 3000, text: "用户人工核听确认后的定制字幕。" }],
    },
  );
  const workAfterManual = requireWork(fx.db, fx.owner, fx.conversationId, fx.workId);
  const legacyGroupAfterManual = parseCreationState(workAfterManual).groups.find((g) =>
    g.items.some((i) => i.draft?.kind === "artifact_revision" && i.draft.revisionId === manualV3.artifact.revisionId),
  )!;
  assert.equal(legacyGroupAfterManual.nextIntent, null, "用户手工校对保存后应清理过期校准提示");

  const rerunOverManual = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-rerun-after-manual", paidLegacy.ref),
    { id: "req-rerun-after-manual", check: () => {} },
  );
  assert.equal(await fx.callCount(), callsBeforeRecal, "已有未认可用户手改稿时直接保留且不再跑 ASR");
  assert.equal(rerunOverManual.artifact.revisionId, manualV3.artifact.revisionId);
  assert.equal(fx.readTrack(rerunOverManual.artifact).cues[0]!.text, "用户人工核听确认后的定制字幕。");

  // 4) 已认可旧机器字幕：保持不可变，重校只读复用其 track.words（0 次重跑 ASR）并新建未认可校准草稿
  const paidApproved = await fx.seedPaidSpeechOutput({
    tag: "approved-old",
    durationMs,
    scriptInput: { kind: "text", text: SYNTHETIC_LONG_SCRIPT },
  });
  const oldApproved = registerSubtitle(
    fx.db,
    fx.clock(),
    fx.scope,
    requireWork(fx.db, fx.owner, fx.conversationId, fx.workId),
    paidApproved.ref,
    {
      format: "subtitles",
      source: paidApproved.ref,
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      words: timing.words,
      cues: [{ id: "old-appr-1", startMs: 120, endMs: 2500, text: "升级前已认可的旧转写。" }],
    },
    "req-old-approved",
    paidApproved.runId,
  );
  const oldApprRev = getRevisionRow(fx.db, oldApproved.artifact.artifactId, oldApproved.artifact.revisionId)!;
  const oldApprBinding = JSON.parse(oldApprRev.creation_binding_json!) as { groupId: string; itemId: string };
  recordWorkReviewConfirmation(
    fx.db,
    fx.clock(),
    fx.scope,
    {
      workId: fx.workId,
      groupId: oldApprBinding.groupId,
      action: "approve",
      items: [{ itemId: oldApprBinding.itemId, source: { kind: "artifact_revision", ...oldApproved.artifact, digest: oldApprRev.digest } }],
    },
    { kind: "pi_tool", sourceId: "approve-old-sub" },
  );
  const callsBeforeApprRecal = await fx.callCount();
  const freshAfterApproved = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-recal-after-approved", paidApproved.ref),
    { id: "req-recal-after-approved", check: () => {} },
  );
  assert.equal(await fx.callCount(), callsBeforeApprRecal, "应只读复用已认可未手改同源 track.words，不重跑 ASR");
  assert.notEqual(freshAfterApproved.artifact.artifactId, oldApproved.artifact.artifactId, "不得修改或覆盖已认可旧字幕");
  assert.equal(fx.readTrack(oldApproved.artifact).cues[0]!.text, "升级前已认可的旧转写。");
  assert.equal(fx.readTrack(freshAfterApproved.artifact).cues.map((c) => c.text).join(""), SYNTHETIC_LONG_SCRIPT);
  // 确认认可门禁在明确认可新版本后放行
  const freshRev = getRevisionRow(fx.db, freshAfterApproved.artifact.artifactId, freshAfterApproved.artifact.revisionId)!;
  const freshBinding = JSON.parse(freshRev.creation_binding_json!) as { groupId: string; itemId: string };
  recordWorkReviewConfirmation(
    fx.db,
    fx.clock(),
    fx.scope,
    {
      workId: fx.workId,
      groupId: freshBinding.groupId,
      action: "approve",
      items: [{ itemId: freshBinding.itemId, source: { kind: "artifact_revision", ...freshAfterApproved.artifact, digest: freshRev.digest } }],
    },
    { kind: "pi_tool", sourceId: "approve-fresh-sub" },
  );
  const resolved = resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: freshAfterApproved.artifact, mode: "burn_in" });
  assert.equal(resolved.track.cues.map((c) => c.text).join(""), SYNTHETIC_LONG_SCRIPT);
});

test("createSubtitle 权限与隔离边界：用户上传/库导入/跨作品/失败操作/错 blob/空 ASR 均绝不注入原稿", async (t) => {
  const fx = await setupPaidSpeechEnv(t);
  const timing = synthesizeAsrTiming([
    { tokens: ["欢迎", "来到", "星蓝", "智能", "观测", "中心"], startMs: 100, stepMs: 160 },
    { tokens: ["这里", "共有", "一百五十", "台", "设备"], startMs: 2600, stepMs: 160 },
  ]);
  await fx.setTiming(timing);

  const shortFrozen = "欢迎来到星岚智能观测中心。这里共有150台设备。";
  // 先在本作品种入一条同长（80352ms）真实成功的付费配音，确认绝不会凭时长误串到其他音频
  await fx.seedPaidSpeechOutput({
    tag: "same-duration-decoy",
    durationMs: 80352,
    scriptInput: { kind: "text", text: shortFrozen },
  });

  // 1) 同作品、完全相同时长（80352ms）的用户上传音频：绝不注入原稿，保留原始 ASR 错字
  const uploaded = await fx.seedNonPaidAudio("same-len-upload", "user_upload", 80352);
  const upReceipt = await createSubtitle(fx.db, fx.blobs, fx.clock, fx.owner, fx.workId, fx.makeInput("cmd-up", uploaded));
  const upText = fx.readTrack(upReceipt.artifact).cues.map((c) => c.text).join("");
  assert.ok(upText.includes("星蓝") && upText.includes("一百五十"), `用户上传音频绝不能注入付费原稿: ${upText}`);

  // 2) 库导入音频：绝不注入原稿
  const imported = await fx.seedNonPaidAudio("lib-audio", "library_import", 80352);
  const libReceipt = await createSubtitle(fx.db, fx.blobs, fx.clock, fx.owner, fx.workId, fx.makeInput("cmd-lib", imported));
  assert.ok(fx.readTrack(libReceipt.artifact).cues.map((c) => c.text).join("").includes("星蓝"));

  // 3) 跨作品（同会话另一件作品的付费配音）：不可被本作品跨作品借用冻结原稿
  const otherWork = createWork(fx.db, fx.clock(), fx.scope, "另一件作品");
  const otherWorkPaid = await fx.seedPaidSpeechOutput({
    tag: "other-work",
    targetWorkId: otherWork.id,
    durationMs: 80352,
    scriptInput: { kind: "text", text: shortFrozen },
  });
  const crossWorkReceipt = await createSubtitle(
    fx.db, fx.blobs, fx.clock, fx.owner, fx.workId,
    fx.makeInput("cmd-cross-work", otherWorkPaid.ref, fx.workId),
  );
  assert.ok(
    fx.readTrack(crossWorkReceipt.artifact).cues.map((c) => c.text).join("").includes("星蓝"),
    "跨作品付费配音绝不能在本作品注入冻结原稿",
  );

  // 4) 失败/已取消的 speech 操作或 blob 不一致：绝不注入原稿
  const failedOp = await fx.seedPaidSpeechOutput({
    tag: "failed-op",
    durationMs: 80352,
    opState: "failed",
    scriptInput: { kind: "text", text: shortFrozen },
  });
  const failedReceipt = await createSubtitle(fx.db, fx.blobs, fx.clock, fx.owner, fx.workId, fx.makeInput("cmd-failed-op", failedOp.ref));
  assert.ok(fx.readTrack(failedReceipt.artifact).cues.map((c) => c.text).join("").includes("星蓝"));

  const wrongBlob = await fx.seedPaidSpeechOutput({
    tag: "wrong-blob",
    durationMs: 80352,
    mismatchedOpBlob: true,
    scriptInput: { kind: "text", text: shortFrozen },
  });
  const wrongBlobReceipt = await createSubtitle(fx.db, fx.blobs, fx.clock, fx.owner, fx.workId, fx.makeInput("cmd-wrong-blob", wrongBlob.ref));
  assert.ok(fx.readTrack(wrongBlobReceipt.artifact).cues.map((c) => c.text).join("").includes("星蓝"));

  // 5) 付费配音但 ASR 返回空词：绝不虚构时码，继续按 INVALID_INPUT 拒绝
  await fx.setTiming({ words: [], starts: [], ends: [] });
  const silentPaid = await fx.seedPaidSpeechOutput({
    tag: "silent-paid",
    durationMs: 5000,
    scriptInput: { kind: "text", text: shortFrozen },
  });
  await assert.rejects(
    createSubtitle(fx.db, fx.blobs, fx.clock, fx.owner, fx.workId, fx.makeInput("cmd-silent-paid", silentPaid.ref)),
    { code: "INVALID_INPUT", message: "音轨中没有可用的字幕。" },
  );
});

test("B3 时刻、倍数与单位归一：八点半=08:30=八点三十分≠8.5元/83分，10x=十倍，单位冲突显式标示不静默吞错", () => {
  // 1) canonicalizeSpeechForCalibration 时刻与倍数等价及反例
  assert.deepEqual(canonicalizeSpeechForCalibration("八点半发车").numbers, ["08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("08:30发车").numbers, ["08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("8:30发车").numbers, ["08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点三十分发车").numbers, ["08:30"], "八点三十分绝不可被拆成 83分");
  assert.deepEqual(canonicalizeSpeechForCalibration("8点30分发车").numbers, ["08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点零五分发车").numbers, ["08:05"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("6点整结束").numbers, ["06:00"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点半公司开会").numbers, ["08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点半人员到齐").numbers, ["08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点半天气预报").numbers, ["08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("8.5元").numbers, ["8.5"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点五元").numbers, ["8.5"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("零点五元").numbers, ["0.5"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("负三点五度").numbers, ["-3.5"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("-3.5%").numbers, ["-3.5%"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("负百分之三点五").numbers, ["-3.5%"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("83分").numbers, ["83"]);
  assert.notDeepEqual(
    canonicalizeSpeechForCalibration("八点半").numbers,
    canonicalizeSpeechForCalibration("8.5元").numbers,
    "八点半=08:30 绝不等价于 8.5元",
  );
  assert.notDeepEqual(
    canonicalizeSpeechForCalibration("八点三十分").numbers,
    canonicalizeSpeechForCalibration("83分").numbers,
    "八点三十分绝不等价于 83分",
  );
  assert.deepEqual(canonicalizeSpeechForCalibration("速度提升10x").numbers, ["10倍"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("速度提升十倍").numbers, ["10倍"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("速度提升10倍").numbers, ["10倍"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("分辨率1920x1080").numbers, ["1920", "1080"], "分辨率 1920x1080 不得误判为倍数");

  // 2) calibratePaidSpeechSubtitles：时刻/倍数等价写法正常无告警校准
  const equivScript = "第一趟车08:30发车，票价25元。处理速度提升10x，请提前10分钟到站。";
  const equivTiming = synthesizeAsrTiming([
    { tokens: ["第一趟车", "八点半", "发车", "票价", "二十五", "元"], startMs: 100, stepMs: 220 },
    { tokens: ["处理", "速度", "提升", "十倍", "请", "提前", "十", "分钟", "到站"], startMs: 2200, stepMs: 200 },
  ]);
  const equivRes = calibratePaidSpeechSubtitles(equivTiming, 5000, equivScript);
  assert.equal(equivRes.calibrated, true);
  assert.equal(equivRes.reviewNotice, undefined, "八点半↔08:30 与 十倍↔10x 等价写法不应误报数字冲突");

  // 3) 时刻误识为小数金额（8.5元）或误拆为 83分：绝不静默放行，必须给出数字冲突核听提示或保留转写
  const badDecimalScript = "第一趟车八点半发车，票价二十五元，请提前十分钟到站。";
  const badDecimalTiming = synthesizeAsrTiming([
    { tokens: ["第一趟车", "8.5", "元", "发车", "票价", "25", "元", "请", "提前", "10", "分钟", "到站"], startMs: 100, stepMs: 200 },
  ]);
  const badDecimalRes = calibratePaidSpeechSubtitles(badDecimalTiming, 3200, badDecimalScript);
  assert.ok(badDecimalRes.reviewNotice, "8.5元 对 八点半 必须显式标示数字冲突提示");
  assert.match(badDecimalRes.reviewNotice!, /8\.5|八点半/);

  // 4) 同数值不同单位（5米 vs 5吨）：绝不因数值均为 5 静默通过无提示
  const unitConflictScript = "第一段桥体全长5米，第二段承重5吨。";
  const unitConflictTiming = synthesizeAsrTiming([
    { tokens: ["第一段", "桥体", "全长", "5", "吨", "第二段", "承重", "5", "吨"], startMs: 100, stepMs: 220 },
  ]);
  const unitConflictRes = calibratePaidSpeechSubtitles(unitConflictTiming, 3000, unitConflictScript);
  assert.ok(unitConflictRes.reviewNotice, "5吨 对 5米 的单位冲突必须显式标示核听提示");
  assert.match(unitConflictRes.reviewNotice!, /5吨.*5米/);

  // 5) F3 审计 P1 回归：中文小数/负小数/连续尾数/带单位小数绝不被 clockZh 误吃或截断，明确带“分”或半/刻/整仍为时刻
  const decimalCases: Array<[string, string[]]> = [
    ["误差零点零五毫米", ["0.05"]],
    ["单价八点零五元", ["8.05"]],
    ["提升一点零五倍", ["1.05倍"]],
    ["利率三点零五%", ["3.05%"]],
    ["负三点零五", ["-3.05"]],
    ["零点零零一", ["0.001"]],
    ["三点零五六", ["3.056"]],
    ["三点零五万", ["30500"]],
    ["八点零五", ["8.05"]],
    ["8点30", ["8", "30"]],
    ["8点15元", ["8", "15"]],
    ["一点半小时", ["1"]],
  ];
  for (const [input, expected] of decimalCases) {
    assert.deepEqual(canonicalizeSpeechForCalibration(input).numbers, expected, `中文小数/歧义无分表达不应误作时刻: ${input}`);
  }
  // 校准对照：中文小数与阿拉伯小数完全等价（零误报），且不截断连续尾数
  const decScript = "误差0.05毫米，单价8.05元，提升1.05倍，利率3.05%，系数3.056。";
  const decTiming = synthesizeAsrTiming([
    { tokens: ["误差", "零点零五", "毫米", "单价", "八点零五", "元", "提升", "一点零五", "倍", "利率", "三点零五", "%", "系数", "三点零五六"], startMs: 100, stepMs: 200 },
  ]);
  const decRes = calibratePaidSpeechSubtitles(decTiming, Math.max(4000, (decTiming.ends.at(-1) ?? 0) + 400), decScript);
  assert.equal(decRes.calibrated, true);
  assert.equal(decRes.reviewNotice, undefined, "零点零五毫米/八点零五元/一点零五倍/三点零五%/三点零五六 与阿拉伯小数应等价零误报");

  // 6) G3 回归：无“分”纯中文 11..59（含“十”非单独“十”）与上游 ASR 一致识别为时刻；歧义无“分”的 八点零五/8点30/八点十 及后接单位/尾数不误作时刻
  assert.deepEqual(canonicalizeSpeechForCalibration("第一趟车八点三十发车").numbers, ["1", "08:30"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("我们九点二十五出发").numbers, ["09:25"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点十五见").numbers, ["08:15"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点十一开播").numbers, ["08:11"]);
  assert.deepEqual(canonicalizeSpeechForCalibration("八点十").numbers, ["8", "10"], "无分单独“十”不强认时刻");
  assert.ok(!canonicalizeSpeechForCalibration("三点二十五元").numbers.includes("03:25"), "后接金额不误作时刻");
  assert.ok(!canonicalizeSpeechForCalibration("三点二十五%").numbers.includes("03:25"), "后接百分比不误作时刻");
  assert.ok(!canonicalizeSpeechForCalibration("三点二十五倍").numbers.includes("03:25"), "后接倍数不误作时刻");
  assert.ok(!canonicalizeSpeechForCalibration("三点十二毫米").numbers.includes("03:12"), "后接数量单位不误作时刻");
  assert.ok(!canonicalizeSpeechForCalibration("八点三十分钟").numbers.includes("08:30"), "后接分钟不误作时刻");
  assert.ok(!canonicalizeSpeechForCalibration("八点二十五万").numbers.includes("08:25"), "后接量级万不误作时刻");

  const g3Script = "第一趟车08:30发车，我们09:25出发，08:15见。";
  const g3Timing = synthesizeAsrTiming([
    { tokens: ["第一趟车", "八点三十", "发车", "我们", "九点二十五", "出发", "八点十五", "见"], startMs: 100, stepMs: 220 },
  ]);
  const g3Res = calibratePaidSpeechSubtitles(g3Timing, Math.max(4000, (g3Timing.ends.at(-1) ?? 0) + 400), g3Script);
  assert.equal(g3Res.calibrated, true);
  assert.equal(g3Res.reviewNotice, undefined, "八点三十↔08:30、九点二十五↔09:25、八点十五↔08:15 应无告警对齐");

  // 错误时刻仍能识别（原稿 09:25，转写 九点三十五 -> 必须显式标示数字冲突提示）
  const g3WrongTiming = synthesizeAsrTiming([
    { tokens: ["第一趟车", "八点三十", "发车", "我们", "九点三十五", "出发", "八点十五", "见"], startMs: 100, stepMs: 220 },
  ]);
  const g3WrongRes = calibratePaidSpeechSubtitles(g3WrongTiming, Math.max(4000, (g3WrongTiming.ends.at(-1) ?? 0) + 400), g3Script);
  assert.ok(g3WrongRes.reviewNotice, "错误时刻 九点三十五 对 09:25 必须显式报冲突");
  assert.match(g3WrongRes.reviewNotice!, /九点三十五|09:25/);
});
