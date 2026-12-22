import type { SpeechBoundary, SubtitleCue, SubtitleCues } from "../../shared/agent/generated/contracts.js";
import { speechCues, validateCues, type SpeechTiming } from "./subtitle-track.js";

/**
 * 付费配音（无词边界，如 MiniMax / OpenAI）本地 ASR 字幕保守校准模块：
 * - 只对调用方已按 owner/conversation/work/run/revision/blob 严格核实绑定的冻结配音原稿生效；
 * - 始终使用真实本地 ASR 词/段边界定时，绝不虚构时码、不自动认可、不声称系统已核听音频；
 * - 兼容 ASR 常见的繁简混写、同音异形字、跨句拆到单字与口语数字读法；
 * - 完整跨度、首尾锚点、语义整体对齐且无缺段无否定错位时，优先保留完整冻结原稿并按真实段界切分短句
 *   （长句优先提前在自然标点断开，避免孤立单字尾与数字/单位拆开），对局部数字或重度同音差异明确给出时间与重点核听提示；
 * - 发生首尾截断、缺段/漏读、否定偏离或非同源/严重不对齐时，保守保留真实转写并给出明确审阅提示。
 */

export const SPEECH_CALIBRATION_NOTICE_PREFIX = "配音字幕校对提示：";

export interface PaidSpeechCalibrationResult {
  cues: SubtitleCues;
  calibrated: boolean;
  /** 需要作者重点核对或核听时返回的受控提示（绝不回显整段原稿，仅标出句位、时间与短对照及操作路径）。 */
  reviewNotice?: string;
}

// 通用高频繁简对照（每项严格“繁简”两字，仅用于对齐与核验，不改变最终输出字形约定）。
const TRAD_SIMP_PAIRS =
  "無无 沒没 負负 點点 兩两 萬万 億亿 參参 貳贰 陸陆 這这 為为 從从 來来 裡里 內内 發发 過过 與与 對对 " +
  "時时 實实 開开 關关 業业 動动 機机 線线 質质 驗验 檢检 進进 運运 統统 經经 濟济 國国 際际 電电 網网 " +
  "數数 據据 計计 設设 備备 術术 學学 華华 東东 車车 門门 間间 問问 題题 選选 擇择 確确 認认 護护 監监 " +
  "測测 準准 標标 規规 範范 號号 碼码 長长 張张 當当 應应 該该 還还 會会 個个 們们 樣样 種种 類类 讓让 " +
  "給给 將将 現现 見见 聽听 說说 話话 語语 讀读 寫写 書书 畫画 圖图 視视 頻频 聲声 樂乐 場场 環环 衛卫 " +
  "潔洁 淨净 溫温 濕湿 條条 裝装 處处 儲储 輸输 銷销 買买 賣卖 價价 費费 錢钱 銀银 組组 織织 構构 結结 " +
  "係系 總总 創创 製制 營营 養养 鮮鲜 鹽盐 農农 糧粮 篩筛 調调 倉仓 庫库 園园 廳厅 館馆 導导 賓宾 傳传 " +
  "堅坚 優优 勢势 領领 獨独 藝艺 嚴严 細细 節节 極极 滿满 啟启 驅驱 築筑 夢梦 遠远 歷历 專专 廠厂 區区 " +
  "體体 產产 觀观 覽览 講讲 員员 歡欢 臺台 灣湾 後后 乾干 廣广 錄录 輯辑 響响 頭头 鏡镜 攝摄 獎奖 譽誉 " +
  "證证 執执 許许 權权 財财 稅税 匯汇 帳帐 餘余 資资 預预 決决 虧亏 損损 贈赠 禮礼 勵励 補补 貼贴 險险 " +
  "醫医 療疗 飲饮 葉叶 餅饼 麵面 飯饭 廚厨 餐餐 遊游 勝胜 跡迹 議议 鐵铁 飛飞 輪轮 遞递 郵邮 鏈链 夥伙 " +
  "團团 隊队 師师 儀仪 塊块 穩稳 續续 減减 綠绿 級级 擴扩 縮缩 繼继 達达 獲获 贏赢 尋寻 習习 聯联 連连 " +
  "歸归 納纳 煉炼 釋释 薦荐 訓训 驚惊 嘆叹 讚赞 謝谢 願愿 劃划 階阶 週周 緻致 適适 詳详 豐丰 靈灵 誠诚 " +
  "謹谨 責责 熱热 積积 陽阳 傑杰 頂顶 鍵键 礎础 須须 夠够 屬属 擁拥 變变 轉转 覺觉 較较 絕绝 漸渐 趕赶 " +
  "儘尽 邊边 圍围 鄉乡 眾众 辦办 藥药 詞词 雜杂 誌志 榮荣 約约 訂订 單单 審审 維维 訴诉 評评 饋馈 競竞 " +
  "爭争 報报 軟软 終终 錯错 幫帮 協协 溝沟 紹绍 藍蓝 嵐岚 顆颗 僅仅 憑凭 則则 務务 勞劳 卻却 壓压 雙双 " +
  "複复 奮奋 寶宝 層层 島岛 嶺岭 帶带 幹干 幾几 廢废 異异 強强 彈弹 徹彻 復复 徵征 態态 懷怀 愛爱 慶庆 " +
  "慮虑 戰战 揚扬 換换 擔担 斷断 舊旧 顯显 暫暂 曆历 暢畅 樹树 檔档 橋桥 櫃柜 歲岁 畢毕 氣气 漢汉 濃浓 " +
  "濾滤 潤润 漲涨 演演 燒烧 爐炉 爛烂 爲为 牆墙 獻献 盤盘 盡尽 礦矿 礙碍 離离 稱称 穀谷 簡简 緊紧 紀纪 " +
  "紅红 紙纸 紡纺 絲丝 綜综 練练 績绩 繞绕 繪绘 纖纤 義义 職职 聰聪 腦脑 腳脚 臉脸 臨临 興兴 舉举 艱艰 " +
  "莊庄 蘋苹 蘭兰 虛虚 衝冲 觸触 討讨 訊讯 記记 論论 訪访 識识 試试 詩诗 誤误 誰谁 課课 談谈 請请 譯译 " +
  "貨货 貴贵 貿贸 賞赏 購购 贊赞 躍跃 輕轻 載载 輔辅 輛辆 輝辉 辭辞 辯辩 違违 遲迟 遷迁 遺遗 鄰邻 醬酱 " +
  "釀酿 針针 鐘钟 鋼钢 鎖锁 鑄铸 鑒鉴 閉闭 聞闻 閱阅 闊阔 陰阴 陣阵 陳陈 隨随 隱隐 難难 雲云 靜静 項项 " +
  "順顺 頗颇 額额 顏颜 顧顾 風风 飾饰 飽饱 馬马 馳驰 駐驻 駕驾 駛驶 髮发 鬆松 魚鱼 鳥鸟 鳳凤 鳴鸣 麗丽 " +
  "麥麦 麼么 黃黄 黨党 齊齐 齒齿 齡龄 龍龙";

const TRAD_TO_SIMP = (() => {
  const map = new Map<string, string>();
  for (const token of TRAD_SIMP_PAIRS.split(/\s+/)) {
    const chars = Array.from(token);
    if (chars.length === 2 && chars[0] !== chars[1]) map.set(chars[0]!, chars[1]!);
  }
  return map;
})();

const ZH_DIGITS = new Map<string, string>([
  ["零", "0"], ["〇", "0"], ["一", "1"], ["二", "2"], ["两", "2"],
  ["三", "3"], ["四", "4"], ["五", "5"], ["六", "6"], ["七", "7"],
  ["八", "8"], ["九", "9"],
]);
const ZH_PLACES = new Map<string, number>([
  ["十", 1], ["百", 2], ["千", 3], ["万", 4], ["亿", 8],
]);
const ZH_NUMERAL_CLASS = "(?:[零〇一二两三四五六七八九十百万亿]|千(?![米克瓦伏赫]))";
const ZH_DIGIT_CLASS = "[零〇一二两三四五六七八九]";
const CLOCK_HOUR_EXPR = "(?:2[0-3]|[01]?\\d|二十[一二三]?|十[一二三四五六七八九]?|[零〇一二两三四五六七八九])";
const CLOCK_ZH_NO_FEN_BLOCK =
  "(?:[\\d零〇一二两三四五六七八九十百千万亿]|小时|分钟|分钱|份|%|％|元|块|毛|角|倍|x|×|平方米|平方公里|公里|千米|厘米|毫米|米|公斤|千克|吨|斤|克|毫升|升|度|秒|台|套|件|个)";
// 仅以下三类判为时刻，并与上游 ASR 保持一致：
// 1) 明确时刻词（半/整/一刻/三刻，仅排除整词金额/比例/时长单位，不拆字符黑名单误拦正常汉字）；
// 2) 显式带“分”（非分钟/分钱）的规范分位；
// 3) 无“分”的纯中文 11..59（含“十”且非单独“十”，如 十一/十五/二十/三十/二十五），且后不接连续数字/数量/金额/百分比/倍/单位。
// 歧义无“分”的 点零Y（八点零五/零点零五毫米等）、8点30、八点十 仍不强认作时刻。
const CLOCK_MIN_EXPR =
  "(?:(?:半|整|一刻|三刻)(?!\\s*(?:小时|分钟|%|％|元|块|倍|万|亿))" +
  "|(?:(?:零|〇)[一二两三四五六七八九]|0\\d|(?:[一二三四五]?十[一二三四五六七八九]?|[1-5]\\d))\\s*分(?!钟|钱)" +
  `|(?:一?十[一二三四五六七八九]|[二三四五]十[一二三四五六七八九]?)(?!\\s*${CLOCK_ZH_NO_FEN_BLOCK}))`;

const UNIFIED_NUMBER_RE = new RegExp(
  `(?<clockColon>(?<![:\\d])(?:[01]?\\d|2[0-3]):[0-5]\\d(?![:\\d.]))` +
  `|(?<clockZh>(?<![\\d零〇一二两三四五六七八九十百千万亿])(?<![\\-−+负]\\s*)(?<!百分之\\s*)(?<clockH>${CLOCK_HOUR_EXPR})\\s*点\\s*(?<clockM>${CLOCK_MIN_EXPR}))` +
  `|(?<sign>(?:(?<![a-z0-9])[-−+]|负)\\s*)?` +
  `(?<zhPct>百分之\\s*(?<zhPctSign>(?:[-−+]|负)\\s*)?)?` +
  `(?:` +
    `(?<arabic>\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)(?<arabicUnit>(?:[十百万亿]|千(?![米克瓦伏赫]))+)?` +
    `|(?<zhDecInt>${ZH_NUMERAL_CLASS}+)点(?<zhDecFrac>${ZH_DIGIT_CLASS}+)(?<zhDecUnit>(?:[百万亿]|千(?![米克瓦伏赫]))?)` +
    `|(?<zhInt>${ZH_NUMERAL_CLASS}+)` +
  `)` +
  `(?:(?<pctSign>%)|(?<multSign>倍|\\s*[x×](?![a-z0-9])))?`,
  "gu",
);

const CALIBRATION_UNIT_HEAD_RE = /^\s*(平方米|平方公里|平方千米|立方米|平米|公顷|公里|千米|厘米|毫米|微米|纳米|公斤|千克|毫克|毫升|毫秒|分钟|小时|个月|千瓦时|千瓦|毫安时|毫安|摄氏度|分贝|赫兹|伏特|元|块|米|吨|斤|克|升|秒|天|周|月|年|次|度|瓦|伏|台|套|件|人|个|%|㎡|℃|°c|kwh(?![a-z0-9])|mah(?![a-z0-9])|khz(?![a-z0-9])|mhz(?![a-z0-9])|ghz(?![a-z0-9])|fps(?![a-z0-9])|min(?![a-z0-9])|hr(?![a-z0-9])|kw(?![a-z0-9])|wh(?![a-z0-9])|hz(?![a-z0-9])|db(?![a-z0-9])|tb(?![a-z0-9])|gb(?![a-z0-9])|mb(?![a-z0-9])|kb(?![a-z0-9])|kg(?![a-z0-9])|km(?![a-z0-9])|cm(?![a-z0-9])|mm(?![a-z0-9])|μm(?![a-z0-9])|nm(?![a-z0-9])|mg(?![a-z0-9])|ml(?![a-z0-9])|ms(?![a-z0-9])|m(?![a-z0-9])|t(?![a-z0-9])|g(?![a-z0-9]))/iu;
const UNIT_ALIAS_MAP: Record<string, string> = {
  m: "米", km: "公里", 千米: "公里", cm: "厘米", mm: "毫米", μm: "微米", nm: "纳米",
  平米: "平方米", "㎡": "平方米", 平方千米: "平方公里",
  t: "吨", kg: "公斤", 千克: "公斤", g: "克", mg: "毫克", ml: "毫升",
  ms: "毫秒", min: "分钟", hr: "小时", 个月: "月",
  摄氏度: "度", "℃": "度", "°c": "度",
  kw: "千瓦", kwh: "千瓦时", mah: "毫安时", db: "分贝", hz: "赫兹", 伏特: "伏",
};

function normalizeCalibrationUnit(rawUnit: string): string {
  const key = rawUnit.trim().toLowerCase();
  return UNIT_ALIAS_MAP[key] ?? key;
}

function parseClockHourMinute(hourRaw: string, minRaw: string): string | null {
  const h = /^\d+$/.test(hourRaw) ? Number(hourRaw) : Number(parseChineseInteger(hourRaw));
  if (!Number.isInteger(h) || h < 0 || h > 23) return null;
  const mText = minRaw.replace(/\s*分$/u, "").trim();
  let m: number;
  if (mText === "半") m = 30;
  else if (mText === "整") m = 0;
  else if (mText === "一刻") m = 15;
  else if (mText === "三刻") m = 45;
  else if (/^\d+$/.test(mText)) m = Number(mText);
  else m = Number(parseChineseInteger(mText.replace(/^[零〇]/u, "")));
  if (!Number.isInteger(m) || m < 0 || m > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const NEGATION_MARKER_RE = /(?:[不没别勿非未无否禁]|(?<![a-z])(?:no|not|never|cannot)(?![a-z])|(?<![a-z])[a-z]+n't(?![a-z]))/gu;
const OPENING_ATTACH_RE = /^[（(【「『《“‘"\[]$/u;
const CLOSING_TRAIL_RE = /^[，。！？、；：）》】」』”’,.!?;:)\]%\s]$/u;
const HARD_SENTENCE_END_RE = /[。！？.!?；;][”’"']?\s*$/u;
const CLAUSE_PUNCT_END_RE = /[，,、：:][”’"']?\s*$/u;
const ABBREV_END_RE = /^(?:Mr|Ms|Mrs|Dr)\.$/i;
const NUMBER_TAIL_RE = /(?:\d|%|万|亿|千|百)\s*$/u;
const UNIT_HEAD_RE = /^(?:[年月天日周时分秒度米元块件台个家种步层批段句名位项次倍套座平方公里毫秒微纳克斤吨升瓦伏赫帧万亿千百%㎡℃])/u;

const MIN_OVERALL_LENGTH_RATIO = 0.78;
const MIN_OVERALL_SIMILARITY = 0.65;
const STRONG_GLOBAL_LENGTH_RATIO = 0.85;
const STRONG_GLOBAL_SIMILARITY = 0.7;
const MAX_DELETION_RATIO = 0.14;
const MAX_INSERTION_RATIO = 0.14;
const MAX_EDGE_UNALIGNED_RATIO = 0.08;
const MIN_SEGMENT_LENGTH_RATIO = 0.72;
const MIN_SEGMENT_SIMILARITY = 0.65;
const STRONG_ANCHOR_MIN_SEGMENT_SIMILARITY = 0.35;
const MIN_NUMERIC_CONFLICT_LEN_RATIO = 0.6;
const MAX_FAILED_SEGMENT_RATIO = 0.35;
const MAX_OMITTED_TRAILING_CHARS = 2;
const MAX_OMITTED_TRAILING_WORDS = 2;
const MAX_OMITTED_TRAILING_MS = 1500;
const MAX_FULL_DP_CELLS = 4_000_000;
const SOFT_SEGMENT_MAX_CHARS = 45;
const MAX_CUE_CHARS = 66;
const MAX_CUE_MS = 5200;

function scaledDigits(integer: string, fraction: string, places: number): string {
  const digits = integer + fraction;
  const point = integer.length + places;
  return point >= digits.length ? digits.padEnd(point, "0") : `${digits.slice(0, point)}.${digits.slice(point)}`;
}

function parseChineseInteger(run: string): string {
  const chars = Array.from(run);
  if (!chars.some((ch) => ZH_PLACES.has(ch))) {
    return chars.map((ch) => ZH_DIGITS.get(ch)!).join("");
  }
  let total = 0;
  let section = 0;
  let digit = 0;
  let hasDigit = false;
  let lastUnitPlaces = 0;
  let sawZeroAfterUnit = false;
  for (const ch of chars) {
    const mapped = ZH_DIGITS.get(ch);
    if (mapped !== undefined) {
      const value = Number(mapped);
      if (value === 0) {
        sawZeroAfterUnit = true;
        digit = 0;
        hasDigit = false;
      } else {
        digit = value;
        hasDigit = true;
      }
      continue;
    }
    const places = ZH_PLACES.get(ch)!;
    if (places < 4) {
      section += (hasDigit ? digit : 1) * 10 ** places;
    } else {
      const unitBase = section + (hasDigit ? digit : 0);
      total += (unitBase || 1) * 10 ** places;
      section = 0;
    }
    digit = 0;
    hasDigit = false;
    lastUnitPlaces = places;
    sawZeroAfterUnit = false;
  }
  const tail = hasDigit
    ? (!sawZeroAfterUnit && lastUnitPlaces >= 2 ? digit * 10 ** (lastUnitPlaces - 1) : digit)
    : 0;
  return String(total + section + tail);
}

interface NumberOccurrence {
  canonical: string;
  unit: string;
  rawText: string;
  rawStart: number;
  rawEnd: number;
  unitRawEnd: number;
}

interface CanonicalTokenStream {
  chars: string[];
  rawStarts: number[];
  rawEnds: number[];
  groupIds: number[];
  isNumericChar: boolean[];
  numbers: string[];
  numberOccurrences: NumberOccurrence[];
  negations: string[];
}

function buildNormalizedTextMap(raw: string): {
  normStr: string;
  utf16RawStart: number[];
  utf16RawEnd: number[];
} {
  let normStr = "";
  const utf16RawStart: number[] = [];
  const utf16RawEnd: number[] = [];
  for (let i = 0; i < raw.length; ) {
    const cp = raw.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const piece = raw.slice(i, i + step).normalize("NFKC").toLowerCase();
    for (let j = 0; j < piece.length; ) {
      const pcp = piece.codePointAt(j)!;
      const pstep = pcp > 0xffff ? 2 : 1;
      const ch = piece.slice(j, j + pstep);
      const mapped = TRAD_TO_SIMP.get(ch) ?? ch;
      normStr += mapped;
      for (let k = 0; k < mapped.length; k++) {
        utf16RawStart.push(i);
        utf16RawEnd.push(i + step);
      }
      j += pstep;
    }
    i += step;
  }
  return { normStr, utf16RawStart, utf16RawEnd };
}

export function canonicalizeSpeechForCalibration(raw: string): CanonicalTokenStream {
  const { normStr, utf16RawStart, utf16RawEnd } = buildNormalizedTextMap(raw);
  const chars: string[] = [];
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];
  const groupIds: number[] = [];
  const isNumericChar: boolean[] = [];
  const numbers: string[] = [];
  const numberOccurrences: NumberOccurrence[] = [];
  let nextGroupId = 1;

  const numSpans: Array<{ start: number; end: number; token: string; unit: string; unitRawEnd: number }> = [];
  UNIFIED_NUMBER_RE.lastIndex = 0;
  for (const match of normStr.matchAll(UNIFIED_NUMBER_RE)) {
    const groups = match.groups ?? {};
    const mStart = match.index!;
    const mEnd = mStart + match[0].length;
    if (groups.clockColon !== undefined) {
      const [hStr, mStr] = groups.clockColon.split(":");
      const formatted = parseClockHourMinute(hStr!, mStr!);
      if (formatted) {
        numSpans.push({ start: mStart, end: mEnd, token: formatted, unit: "time", unitRawEnd: mEnd });
      }
      continue;
    }
    if (groups.clockZh !== undefined && groups.clockH !== undefined && groups.clockM !== undefined) {
      const formatted = parseClockHourMinute(groups.clockH, groups.clockM);
      if (formatted) {
        numSpans.push({ start: mStart, end: mEnd, token: formatted, unit: "time", unitRawEnd: mEnd });
      }
      continue;
    }
    const rawSign = ((groups.sign ?? "") || (groups.zhPctSign ?? "")).trim();
    const sign = rawSign === "+" ? "+" : rawSign ? "-" : "";
    const isPercent = Boolean(groups.zhPct || groups.pctSign);
    const isMultiplier = !isPercent && Boolean(groups.multSign);
    let core: string;
    if (groups.arabic !== undefined) {
      const clean = groups.arabic.replaceAll(",", "");
      const [intPart = "0", fracPart = ""] = clean.split(".");
      core = groups.arabicUnit
        ? scaledDigits(intPart, fracPart, Array.from(groups.arabicUnit).reduce((sum, u) => sum + (ZH_PLACES.get(u) ?? 0), 0))
        : clean;
    } else if (groups.zhDecInt !== undefined && groups.zhDecFrac !== undefined) {
      const intPart = parseChineseInteger(groups.zhDecInt);
      const fracPart = Array.from(groups.zhDecFrac).map((ch) => ZH_DIGITS.get(ch)!).join("");
      core = scaledDigits(intPart, fracPart, groups.zhDecUnit ? (ZH_PLACES.get(groups.zhDecUnit) ?? 0) : 0);
    } else if (groups.zhInt !== undefined) {
      core = parseChineseInteger(groups.zhInt);
    } else {
      continue;
    }
    let unit = isPercent ? "%" : isMultiplier ? "倍" : "";
    let unitRawEnd = mEnd;
    if (!unit) {
      const tailMatch = CALIBRATION_UNIT_HEAD_RE.exec(normStr.slice(mEnd));
      if (tailMatch?.[1]) {
        unit = normalizeCalibrationUnit(tailMatch[1]);
        unitRawEnd = mEnd + tailMatch[0].length;
      }
    }
    numSpans.push({
      start: mStart,
      end: mEnd,
      token: `${sign}${core}${isPercent ? "%" : isMultiplier ? "倍" : ""}`,
      unit,
      unitRawEnd,
    });
  }

  let spanCursor = 0;
  let pos = 0;
  while (pos < normStr.length) {
    const span = numSpans[spanCursor];
    if (span && pos === span.start) {
      const rStart = utf16RawStart[span.start]!;
      const rEnd = utf16RawEnd[span.end - 1]!;
      const uEnd = utf16RawEnd[Math.min(normStr.length - 1, Math.max(span.end - 1, span.unitRawEnd - 1))]!;
      const gid = nextGroupId++;
      numbers.push(span.token);
      numberOccurrences.push({ canonical: span.token, unit: span.unit, rawText: raw.slice(rStart, rEnd).trim(), rawStart: rStart, rawEnd: rEnd, unitRawEnd: uEnd });
      for (const ch of span.token) {
        chars.push(ch);
        rawStarts.push(rStart);
        rawEnds.push(rEnd);
        groupIds.push(gid);
        isNumericChar.push(true);
      }
      pos = span.end;
      spanCursor += 1;
      continue;
    }
    const cp = normStr.codePointAt(pos)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = normStr.slice(pos, pos + step);
    if (/^[a-z]$/u.test(ch)) {
      const gid = nextGroupId++;
      let endPos = pos;
      const limit = span ? span.start : normStr.length;
      while (endPos < limit && /^[a-z]$/u.test(normStr[endPos]!)) {
        chars.push(normStr[endPos]!);
        rawStarts.push(utf16RawStart[endPos]!);
        rawEnds.push(utf16RawEnd[endPos]!);
        groupIds.push(gid);
        isNumericChar.push(false);
        endPos += 1;
      }
      pos = endPos;
      continue;
    }
    if (/^[\p{L}\p{N}]$/u.test(ch)) {
      chars.push(ch);
      rawStarts.push(utf16RawStart[pos]!);
      rawEnds.push(utf16RawEnd[pos + step - 1]!);
      groupIds.push(-1);
      isNumericChar.push(false);
    }
    pos += step;
  }

  return { chars, rawStarts, rawEnds, groupIds, isNumericChar, numbers, numberOccurrences, negations: normStr.match(NEGATION_MARKER_RE) ?? [] };
}

interface FrozenSegment {
  index: number;
  rawStart: number;
  rawEnd: number;
  canStart: number;
  canEnd: number;
  text: string;
}

function splitFrozenSegments(script: string, canon: CanonicalTokenStream): FrozenSegment[] {
  const rawRanges: Array<{ start: number; end: number }> = [];
  const pushSlice = (start: number, end: number) => {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(script[s]!)) s += 1;
    while (e > s && /\s/.test(script[e - 1]!)) e -= 1;
    if (e > s) rawRanges.push({ start: s, end: e });
  };

  const hardRanges: Array<{ start: number; end: number }> = [];
  let segStart = 0;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (ch === "\n" || ch === "\r") {
      if (i > segStart) hardRanges.push({ start: segStart, end: i });
      while (i + 1 < script.length && (script[i + 1] === "\n" || script[i + 1] === "\r")) i += 1;
      segStart = i + 1;
      continue;
    }
    const isHardPunct =
      /[。！？!?；;]/u.test(ch) ||
      (ch === "." &&
        !(i > 0 && /\d/.test(script[i - 1]!) && i + 1 < script.length && /\d/.test(script[i + 1]!)) &&
        !/\b(?:Mr|Ms|Mrs|Dr)$/i.test(script.slice(Math.max(0, i - 4), i)) &&
        (i + 1 >= script.length || /[\s”’"'」』》）)]/u.test(script[i + 1]!)));
    if (!isHardPunct) continue;
    let end = i + 1;
    while (end < script.length && /[。！？!?；;.…]/u.test(script[end]!)) end += 1;
    while (end < script.length && /[”’"'」』》）)]/u.test(script[end]!)) end += 1;
    hardRanges.push({ start: segStart, end });
    i = end - 1;
    segStart = end;
  }
  if (segStart < script.length) hardRanges.push({ start: segStart, end: script.length });

  for (const hard of hardRanges) {
    if (script.slice(hard.start, hard.end).trim().length <= SOFT_SEGMENT_MAX_CHARS) {
      pushSlice(hard.start, hard.end);
      continue;
    }
    let clauseStart = hard.start;
    for (let i = hard.start; i < hard.end; i++) {
      const ch = script[i]!;
      if (!/[，,：:]/u.test(ch)) continue;
      if (ch === "," && i > hard.start && /\d/.test(script[i - 1]!) && i + 1 < hard.end && /\d/.test(script[i + 1]!)) continue;
      let end = i + 1;
      while (end < hard.end && /[”’"'」』》）)]/u.test(script[end]!)) end += 1;
      if (end - clauseStart >= 10 && hard.end - end >= 6) {
        pushSlice(clauseStart, end);
        clauseStart = end;
        i = end - 1;
      }
    }
    pushSlice(clauseStart, hard.end);
  }

  const segments: FrozenSegment[] = [];
  let canCursor = 0;
  for (const range of rawRanges) {
    while (canCursor < canon.chars.length && canon.rawEnds[canCursor]! <= range.start) canCursor += 1;
    const canStart = canCursor;
    while (canCursor < canon.chars.length && canon.rawStarts[canCursor]! < range.end) canCursor += 1;
    const canEnd = canCursor;
    if (canEnd <= canStart) continue;
    segments.push({ index: segments.length, rawStart: range.start, rawEnd: range.end, canStart, canEnd, text: script.slice(range.start, range.end) });
  }
  return segments;
}

type AlignOp =
  | { kind: "match" | "sub"; fi: number; ai: number }
  | { kind: "del"; fi: number }
  | { kind: "ins"; ai: number };

const IS_NUM_CHAR_RE = /^[\d%+\-.:倍]$/;
const subCost = (a: string, b: string) => (a === b ? 0 : IS_NUM_CHAR_RE.test(a) !== IS_NUM_CHAR_RE.test(b) ? 18 : 10);

function alignCanonicalStreams(frozen: readonly string[], asr: readonly string[]): AlignOp[] | null {
  const n = frozen.length;
  const m = asr.length;
  if (n === 0 || m === 0) return null;
  const DEL_COST = 11;
  const INS_COST = 11;
  const INF = 1e9;

  if (n * m <= MAX_FULL_DP_CELLS) {
    const stride = m + 1;
    const back = new Uint8Array((n + 1) * stride);
    let prev = new Int32Array(stride);
    let curr = new Int32Array(stride);
    for (let j = 1; j <= m; j++) {
      prev[j] = j * INS_COST;
      back[j] = 2;
    }
    for (let i = 1; i <= n; i++) {
      const fi = frozen[i - 1]!;
      const rowOff = i * stride;
      curr[0] = i * DEL_COST;
      back[rowOff] = 1;
      for (let j = 1; j <= m; j++) {
        const diag = prev[j - 1]! + subCost(fi, asr[j - 1]!);
        const del = prev[j]! + DEL_COST;
        const ins = curr[j - 1]! + INS_COST;
        if (diag <= del && diag <= ins) {
          curr[j] = diag;
          back[rowOff + j] = 0;
        } else if (del <= ins) {
          curr[j] = del;
          back[rowOff + j] = 1;
        } else {
          curr[j] = ins;
          back[rowOff + j] = 2;
        }
      }
      [prev, curr] = [curr, prev];
    }
    const ops: AlignOp[] = [];
    for (let i = n, j = m; i > 0 || j > 0; ) {
      const dir = back[i * stride + j]!;
      if (dir === 0 && i > 0 && j > 0) {
        ops.push({ kind: frozen[i - 1] === asr[j - 1] ? "match" : "sub", fi: i - 1, ai: j - 1 });
        i -= 1;
        j -= 1;
      } else if (dir === 1 && i > 0) {
        ops.push({ kind: "del", fi: i - 1 });
        i -= 1;
      } else {
        ops.push({ kind: "ins", ai: j - 1 });
        j -= 1;
      }
    }
    ops.reverse();
    return ops;
  }

  const halfBand = Math.max(400, Math.abs(n - m) + 300);
  const bandWidth = halfBand * 2 + 1;
  if ((n + 1) * bandWidth > MAX_FULL_DP_CELLS * 2) return null;
  const back = new Uint8Array((n + 1) * bandWidth);
  const offsetOf = (i: number) => Math.round((i * m) / n) - halfBand;
  let prev = new Int32Array(bandWidth).fill(INF);
  let curr = new Int32Array(bandWidth).fill(INF);
  let prevOff = offsetOf(0);
  for (let b = 0; b < bandWidth; b++) {
    const j = prevOff + b;
    if (j >= 0 && j <= m) {
      prev[b] = j * INS_COST;
      back[b] = j === 0 ? 0 : 2;
    }
  }
  for (let i = 1; i <= n; i++) {
    const fi = frozen[i - 1]!;
    const off = offsetOf(i);
    curr.fill(INF);
    const rowOff = i * bandWidth;
    for (let b = 0; b < bandWidth; b++) {
      const j = off + b;
      if (j < 0 || j > m) continue;
      let best = INF;
      let dir = 0;
      const prevDiagIdx = j - 1 - prevOff;
      if (j > 0 && prevDiagIdx >= 0 && prevDiagIdx < bandWidth && prev[prevDiagIdx]! < INF) {
        best = prev[prevDiagIdx]! + subCost(fi, asr[j - 1]!);
        dir = 0;
      }
      const prevUpIdx = j - prevOff;
      if (prevUpIdx >= 0 && prevUpIdx < bandWidth && prev[prevUpIdx]! < INF && prev[prevUpIdx]! + DEL_COST < best) {
        best = prev[prevUpIdx]! + DEL_COST;
        dir = 1;
      }
      if (b > 0 && curr[b - 1]! < INF && curr[b - 1]! + INS_COST < best) {
        best = curr[b - 1]! + INS_COST;
        dir = 2;
      }
      curr[b] = best;
      back[rowOff + b] = dir;
    }
    [prev, curr] = [curr, prev];
    prevOff = off;
  }
  const endB = m - prevOff;
  if (endB < 0 || endB >= bandWidth || prev[endB]! >= INF) return null;
  const ops: AlignOp[] = [];
  for (let i = n, j = m; i > 0 || j > 0; ) {
    const b = j - offsetOf(i);
    if (b < 0 || b >= bandWidth) return null;
    const dir = back[i * bandWidth + b]!;
    if (dir === 0 && i > 0 && j > 0) {
      ops.push({ kind: frozen[i - 1] === asr[j - 1] ? "match" : "sub", fi: i - 1, ai: j - 1 });
      i -= 1;
      j -= 1;
    } else if (dir === 1 && i > 0) {
      ops.push({ kind: "del", fi: i - 1 });
      i -= 1;
    } else {
      ops.push({ kind: "ins", ai: j - 1 });
      j -= 1;
    }
  }
  ops.reverse();
  return ops;
}

function editDistance(a: readonly string[], b: readonly string[]): number {
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ai = a[i - 1]!;
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (ai === b[j - 1] ? 0 : 1));
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length]!;
}

type SegmentFailReason = "negation_mismatch" | "text_mismatch" | "numeric_unanchored" | "boundary_conflict";

interface SegmentConflictDetail {
  reason: SegmentFailReason;
  pairNote?: string;
}

interface SegmentListenWarning {
  wordStart: number;
  wordEnd: number;
  kind: "numeric" | "homophone";
  detail: string;
}

const REASON_LABEL: Record<SegmentFailReason, string> = {
  negation_mismatch: "否定词偏差",
  text_mismatch: "局部转写偏差",
  numeric_unanchored: "数字冲突且缺少语境锚点",
  boundary_conflict: "句界偏差",
};

function clipShortToken(text: string, maxLen = 24): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function isNumberOccCompatible(a: NumberOccurrence, b: NumberOccurrence): boolean {
  if (a.canonical !== b.canonical) return false;
  if (a.unit === b.unit) return true;
  if (a.unit === "time" || b.unit === "time" || a.unit === "%" || b.unit === "%") return false;
  return !a.unit || !b.unit;
}

function summarizeNumericConflict(
  frozenText: string,
  asrText: string,
  frozenOcc: readonly NumberOccurrence[],
  asrOcc: readonly NumberOccurrence[],
): string {
  let prefix = 0;
  while (prefix < frozenOcc.length && prefix < asrOcc.length && isNumberOccCompatible(frozenOcc[prefix]!, asrOcc[prefix]!)) {
    prefix += 1;
  }
  let fEnd = frozenOcc.length;
  let aEnd = asrOcc.length;
  while (fEnd > prefix && aEnd > prefix && isNumberOccCompatible(frozenOcc[fEnd - 1]!, asrOcc[aEnd - 1]!)) {
    fEnd -= 1;
    aEnd -= 1;
  }
  const fSlice = frozenOcc.slice(prefix, fEnd);
  const aSlice = asrOcc.slice(prefix, aEnd);
  const includeUnit =
    fSlice.length === aSlice.length &&
    fSlice.length > 0 &&
    fSlice.some((f, idx) => f.unit !== aSlice[idx]!.unit && (f.unit !== "" || aSlice[idx]!.unit !== ""));
  const extractRawRange = (raw: string, list: readonly NumberOccurrence[]) => {
    if (!list.length) return "无";
    const start = list[0]!.rawStart;
    let end = includeUnit ? list[list.length - 1]!.unitRawEnd : list[list.length - 1]!.rawEnd;
    if (!includeUnit && end < raw.length && raw[end] === "." && (end + 1 >= raw.length || !/\d/.test(raw[end + 1]!))) end += 1;
    const span = raw.slice(start, end).trim();
    return clipShortToken(span.length <= 24 ? span : list.map((item) => item.rawText).join(" "));
  };
  return `转写「${extractRawRange(asrText, aSlice)}」↔ 原稿「${extractRawRange(frozenText, fSlice)}」`;
}

function summarizeNegationConflict(frozenNegations: readonly string[], asrNegations: readonly string[]): string {
  const asrPart = asrNegations.length ? clipShortToken(asrNegations.join("/"), 12) : "无";
  const frozenPart = frozenNegations.length ? clipShortToken(frozenNegations.join("/"), 12) : "无";
  return `否定词偏差：转写「${asrPart}」↔ 原稿「${frozenPart}」`;
}

type SegmentVerification =
  | { status: "calibrated"; warning?: { kind: "numeric" | "homophone"; detail: string } }
  | { status: "fallback"; conflict: SegmentConflictDetail };

/**
 * 逐段核验规则：
 * 1) 否定词偏离一律保守保留真实转写；
 * 2) 当整篇锚点足够强、首尾对齐且无缺段时，允许局部密集专名/同音/繁简错或局部数字拆错（如 200 1、2011→2021、13 50.）
 *    在长度未缺段的前提下映射回冻结原稿，并明确输出对应时段与重点核听提示；
 * 3) 若整体锚点不够强，或短句长度严重失真/无足够语境锚点，保守保留真实转写。
 */
function verifySegmentForCalibration(
  frozenText: string,
  asrText: string,
  strongGlobalAnchor: boolean,
): SegmentVerification {
  const frozenTok = canonicalizeSpeechForCalibration(frozenText);
  const asrTok = canonicalizeSpeechForCalibration(asrText);

  if (
    frozenTok.negations.length !== asrTok.negations.length ||
    frozenTok.negations.some((val, idx) => val !== asrTok.negations[idx])
  ) {
    return {
      status: "fallback",
      conflict: {
        reason: "negation_mismatch",
        pairNote: summarizeNegationConflict(frozenTok.negations, asrTok.negations),
      },
    };
  }

  const numbersMatch =
    frozenTok.numberOccurrences.length === asrTok.numberOccurrences.length &&
    frozenTok.numberOccurrences.every((val, idx) => isNumberOccCompatible(val, asrTok.numberOccurrences[idx]!));

  const fLen = frozenTok.chars.length;
  const aLen = asrTok.chars.length;
  const maxLen = Math.max(fLen, aLen);
  const minLen = Math.min(fLen, aLen);
  if (minLen === 0) return { status: "fallback", conflict: { reason: "text_mismatch" } };

  if (numbersMatch) {
    if (minLen / maxLen < MIN_SEGMENT_LENGTH_RATIO) {
      return { status: "fallback", conflict: { reason: "text_mismatch" } };
    }
    const similarity = 1 - editDistance(asrTok.chars, frozenTok.chars) / maxLen;
    if (maxLen <= 3) {
      if (frozenTok.chars.join("") === asrTok.chars.join("")) return { status: "calibrated" };
      if (strongGlobalAnchor && minLen === maxLen) {
        return { status: "calibrated", warning: { kind: "homophone", detail: "局部同音/专名差异较大" } };
      }
      return { status: "fallback", conflict: { reason: "text_mismatch" } };
    }
    if (similarity >= MIN_SEGMENT_SIMILARITY) return { status: "calibrated" };
    if (strongGlobalAnchor && similarity >= STRONG_ANCHOR_MIN_SEGMENT_SIMILARITY) {
      return { status: "calibrated", warning: { kind: "homophone", detail: "局部同音/专名差异较大" } };
    }
    return { status: "fallback", conflict: { reason: "text_mismatch" } };
  }

  const pairNote = summarizeNumericConflict(frozenText, asrText, frozenTok.numberOccurrences, asrTok.numberOccurrences);
  const frozenNonNum = frozenTok.chars.filter((_, idx) => !frozenTok.isNumericChar[idx]);
  const asrNonNum = asrTok.chars.filter((_, idx) => !asrTok.isNumericChar[idx]);
  const maxNonNum = Math.max(frozenNonNum.length, asrNonNum.length);
  const minNonNum = Math.min(frozenNonNum.length, asrNonNum.length);
  const minContextChars = strongGlobalAnchor ? 3 : 4;
  const minContextRatio = strongGlobalAnchor ? 0.65 : MIN_SEGMENT_LENGTH_RATIO;
  const minContextSim = strongGlobalAnchor ? STRONG_ANCHOR_MIN_SEGMENT_SIMILARITY : MIN_SEGMENT_SIMILARITY;
  if (
    minLen / maxLen < MIN_NUMERIC_CONFLICT_LEN_RATIO ||
    maxNonNum < minContextChars ||
    minNonNum / maxNonNum < minContextRatio
  ) {
    return { status: "fallback", conflict: { reason: "numeric_unanchored", pairNote: `数字冲突：${pairNote}` } };
  }
  const contextSimilarity = 1 - editDistance(asrNonNum, frozenNonNum) / maxNonNum;
  if (contextSimilarity < minContextSim) {
    return { status: "fallback", conflict: { reason: "text_mismatch", pairNote: `数字冲突：${pairNote}` } };
  }
  return { status: "calibrated", warning: { kind: "numeric", detail: pairNote } };
}

function formatClockRange(startMs: number, endMs: number): string {
  const fmt = (ms: number) => {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(totalSec / 60)).padStart(2, "0")}:${String(totalSec % 60).padStart(2, "0")}`;
  };
  return `${fmt(startMs)}–${fmt(endMs)}`;
}

function formatCueSpanLabel(firstCueIndex: number, lastCueIndex: number): string {
  return firstCueIndex === lastCueIndex ? `第 ${firstCueIndex} 句` : `第 ${firstCueIndex}–${lastCueIndex} 句`;
}

function buildGlobalFallbackNotice(reasons: readonly string[], conflictNotes: readonly string[] = []): string {
  const detailParts = [...new Set(reasons)].filter(Boolean).concat([...new Set(conflictNotes)].filter(Boolean).slice(0, 3));
  const detail = detailParts.length ? `（${detailParts.join("；")}）` : "";
  const message =
    `${SPEECH_CALIBRATION_NOTICE_PREFIX}本地转写与配音原稿存在明显偏差${detail}，` +
    "已保守保留真实语音转写（未自动改写，系统未听辨音频）；请试听本组配音核实，点「校对字幕」修改保存后再「认可 vN」。";
  return message.length > 520 ? `${message.slice(0, 519)}…` : message;
}

interface FlaggedRunSummary {
  firstCueIndex: number;
  lastCueIndex: number;
  startMs: number;
  endMs: number;
  conflicts: SegmentConflictDetail[];
}

interface ResolvedListenWarning {
  cueIndex: number;
  startMs: number;
  endMs: number;
  kind: "numeric" | "homophone";
  detail: string;
}

interface OmittedTrailingFragment {
  startMs: number;
  endMs: number;
  text: string;
}

function buildReviewNotice(
  flaggedRaw: readonly FlaggedRunSummary[],
  listenWarnings: readonly ResolvedListenWarning[],
  omittedTrailingFragment: OmittedTrailingFragment | null = null,
): string | undefined {
  if (!flaggedRaw.length && !listenWarnings.length && !omittedTrailingFragment) return undefined;
  const parts: string[] = [];

  // 优先展示数字核听提示，其次展示局部重度同音/专名核听提示。
  const orderedWarnings = [
    ...listenWarnings.filter((w) => w.kind === "numeric"),
    ...listenWarnings.filter((w) => w.kind === "homophone"),
  ];
  if (orderedWarnings.length > 0) {
    const shown = orderedWarnings
      .slice(0, 4)
      .map((w) => `第 ${w.cueIndex} 句（${formatClockRange(w.startMs, w.endMs)}，${w.detail}）`);
    const more = orderedWarnings.length > 4 ? `等 ${orderedWarnings.length} 处` : "";
    parts.push(
      `重点核听：${shown.join("、")}${more}草稿已按原稿映射并保留真实 ASR 时码（系统未核听实际读音，请试听上述时段确认）`,
    );
  }

  if (omittedTrailingFragment) {
    parts.push(
      `尾部多出未匹配碎词（${formatClockRange(omittedTrailingFragment.startMs, omittedTrailingFragment.endMs)}，转写多出「${omittedTrailingFragment.text}」）已从草稿省略未写入正文（系统未核听实际读音，请试听末尾确认）`,
    );
  }

  if (flaggedRaw.length > 0) {
    const entries = flaggedRaw.slice(0, 3).map((item) => {
      const cueRange = formatCueSpanLabel(item.firstCueIndex, item.lastCueIndex);
      const clockRange = formatClockRange(item.startMs, item.endMs);
      const primaryNote = item.conflicts.find((c) => c.pairNote)?.pairNote;
      if (primaryNote) return `${cueRange}（${clockRange}，${primaryNote}）`;
      const primaryReason =
        item.conflicts.find((c) => c.reason === "negation_mismatch")?.reason ??
        item.conflicts.find((c) => c.reason === "numeric_unanchored")?.reason ??
        item.conflicts.find((c) => c.reason === "text_mismatch")?.reason ??
        item.conflicts[0]?.reason ??
        "text_mismatch";
      return `${cueRange}（${clockRange}，${REASON_LABEL[primaryReason]}）`;
    });
    const more = flaggedRaw.length > 3 ? `等 ${flaggedRaw.length} 处` : "";
    parts.push(`${entries.join("、")}${more}已保守保留真实转写`);
  }

  const tail = "本草稿尚未认可；请试听本组配音核实，按需点「校对字幕」修改保存后再「认可 vN」。";
  const message = `${SPEECH_CALIBRATION_NOTICE_PREFIX}${parts.join("；")}。${tail}`;
  return message.length > 680 ? `${message.slice(0, 679)}…` : message;
}

interface CalibratedBucket {
  wordStart: number;
  wordEnd: number;
  frozenStart: number;
  frozenEnd: number;
}

function buildCalibratedWordTrackForRun(
  frozenScript: string,
  frozenCanon: CanonicalTokenStream,
  runRawStart: number,
  runRawEnd: number,
  runCanStart: number,
  runCanEnd: number,
  fiToWordRange: ReadonlyMap<number, { start: number; end: number }>,
  validWords: readonly SpeechBoundary[],
  runWordStart: number,
  runWordEnd: number,
  durationMs: number,
): SpeechBoundary[] | null {
  const fCount = runCanEnd - runCanStart;
  if (fCount <= 0 || runWordEnd < runWordStart) return null;

  const charStartWord = new Array<number>(fCount);
  const charEndWord = new Array<number>(fCount);
  for (let k = 0; k < fCount; k++) {
    const mapped = fiToWordRange.get(runCanStart + k);
    if (mapped) {
      charStartWord[k] = Math.max(runWordStart, Math.min(runWordEnd, mapped.start));
      charEndWord[k] = Math.max(charStartWord[k]!, Math.min(runWordEnd, mapped.end));
    } else {
      charStartWord[k] = -1;
      charEndWord[k] = -1;
    }
  }
  for (let k = 0; k < fCount; k++) {
    if (charStartWord[k]! >= 0) continue;
    let prev = k - 1;
    while (prev >= 0 && charStartWord[prev]! < 0) prev -= 1;
    let next = k + 1;
    while (next < fCount && charStartWord[next]! < 0) next += 1;
    if (prev >= 0) {
      charStartWord[k] = charEndWord[prev]!;
      charEndWord[k] = charEndWord[prev]!;
    } else if (next < fCount) {
      charStartWord[k] = charStartWord[next]!;
      charEndWord[k] = charStartWord[next]!;
    } else {
      return null;
    }
  }

  for (let k = 0; k < fCount; ) {
    const gid = frozenCanon.groupIds[runCanStart + k]!;
    if (gid < 0) {
      k += 1;
      continue;
    }
    let endK = k + 1;
    let minW = charStartWord[k]!;
    let maxW = charEndWord[k]!;
    while (endK < fCount && frozenCanon.groupIds[runCanStart + endK] === gid) {
      minW = Math.min(minW, charStartWord[endK]!);
      maxW = Math.max(maxW, charEndWord[endK]!);
      endK += 1;
    }
    for (let t = k; t < endK; t++) {
      charStartWord[t] = minW;
      charEndWord[t] = maxW;
    }
    k = endK;
  }

  const buckets: CalibratedBucket[] = [];
  for (let k = 0; k < fCount; k++) {
    const ws = charStartWord[k]!;
    const we = charEndWord[k]!;
    const rawS = frozenCanon.rawStarts[runCanStart + k]!;
    const rawE = frozenCanon.rawEnds[runCanStart + k]!;
    const prev = buckets.at(-1);
    if (!prev) {
      buckets.push({ wordStart: ws, wordEnd: we, frozenStart: runRawStart, frozenEnd: rawE });
    } else if (ws <= prev.wordEnd) {
      prev.wordEnd = Math.max(prev.wordEnd, we);
      prev.frozenEnd = Math.max(prev.frozenEnd, rawE);
    } else {
      let splitPos = prev.frozenEnd;
      while (splitPos < rawS && CLOSING_TRAIL_RE.test(frozenScript[splitPos]!)) splitPos += 1;
      while (splitPos > prev.frozenEnd && OPENING_ATTACH_RE.test(frozenScript[splitPos - 1]!)) splitPos -= 1;
      prev.frozenEnd = splitPos;
      buckets.push({ wordStart: ws, wordEnd: we, frozenStart: splitPos, frozenEnd: rawE });
    }
  }
  if (!buckets.length) return null;
  buckets[0]!.frozenStart = runRawStart;
  buckets[buckets.length - 1]!.frozenEnd = runRawEnd;

  const compactBuckets: CalibratedBucket[] = [];
  for (const bucket of buckets) {
    const prev = compactBuckets.at(-1);
    if (prev && prev.frozenEnd === bucket.frozenStart) {
      const prevText = frozenScript.slice(prev.frozenStart, prev.frozenEnd);
      const curText = frozenScript.slice(bucket.frozenStart, bucket.frozenEnd);
      const prevLast = validWords[prev.wordEnd]!;
      const curFirst = validWords[bucket.wordStart]!;
      const smallGap = curFirst.offsetMs - (prevLast.offsetMs + prevLast.durationMs) < 420;
      const sameAsciiToken = /[\p{Script=Latin}\d]$/u.test(prevText) && /^[\p{Script=Latin}\d]/u.test(curText);
      const numWithUnit = NUMBER_TAIL_RE.test(prevText) && UNIT_HEAD_RE.test(curText.trim());
      if (smallGap && (sameAsciiToken || numWithUnit)) {
        prev.wordEnd = Math.max(prev.wordEnd, bucket.wordEnd);
        prev.frozenEnd = bucket.frozenEnd;
        continue;
      }
    }
    compactBuckets.push(bucket);
  }
  if (compactBuckets[0]!.wordStart > runWordStart) {
    const leadWord = validWords[runWordStart]!;
    const firstWord = validWords[compactBuckets[0]!.wordStart]!;
    if (firstWord.offsetMs - (leadWord.offsetMs + leadWord.durationMs) < 420) {
      compactBuckets[0]!.wordStart = runWordStart;
    }
  }
  const lastBucket = compactBuckets[compactBuckets.length - 1]!;
  if (lastBucket.wordEnd < runWordEnd) {
    const prevEndWord = validWords[lastBucket.wordEnd]!;
    const tailWord = validWords[runWordEnd]!;
    if (tailWord.offsetMs - (prevEndWord.offsetMs + prevEndWord.durationMs) < 420) {
      lastBucket.wordEnd = runWordEnd;
    }
  }

  const out: SpeechBoundary[] = [];
  for (const bucket of compactBuckets) {
    const text = frozenScript.slice(bucket.frozenStart, bucket.frozenEnd);
    const first = validWords[bucket.wordStart]!;
    const last = validWords[bucket.wordEnd]!;
    const offsetMs = first.offsetMs;
    const endMs = Math.min(durationMs, Math.max(first.offsetMs + first.durationMs, last.offsetMs + last.durationMs));
    const bucketDurationMs = endMs - offsetMs;
    if (bucketDurationMs <= 0) return null;
    if (!text.trim()) {
      const prevOut = out.at(-1);
      if (prevOut && offsetMs - (prevOut.offsetMs + prevOut.durationMs) < 420) {
        prevOut.durationMs = Math.max(prevOut.durationMs, endMs - prevOut.offsetMs);
      }
      continue;
    }
    out.push({ text, offsetMs, durationMs: bucketDurationMs });
  }
  return out.length ? out : null;
}

function joinWordTexts(words: readonly SpeechBoundary[]): string {
  let label = "";
  for (const word of words) {
    const piece = word.text;
    if (label && /[\p{Script=Latin}\d]$/u.test(label) && /^[\p{Script=Latin}\d]/u.test(piece)) {
      label += " ";
    }
    label += piece;
  }
  return label.trim();
}

function wordContentLen(text: string): number {
  return text.replace(/[^\p{L}\p{N}]/gu, "").length;
}

function isNumberUnitSplit(left: SpeechBoundary, right: SpeechBoundary): boolean {
  return NUMBER_TAIL_RE.test(left.text) && UNIT_HEAD_RE.test(right.text.trim());
}

/**
 * 将校准后的词列按真实段界切分短句：
 * - 优先在强句末标点或 >= 420ms 真实停顿处断句；
 * - 超长句（>= 5200ms 或 >= 66 字）优先提前在自然逗号/冒号/顿号处均衡切分，
 *   禁止产生孤立 1–2 字超短尾或拆开数字与紧邻量词单位。
 */
function buildTimedCalibratedCues(
  words: readonly SpeechBoundary[],
  timing: SpeechTiming,
  capDurationMs: number,
  isFirstRunInTrack: boolean,
): SubtitleCues {
  // 1) 按强句界与真实停顿先分成自然句段。
  const chunks: SpeechBoundary[][] = [];
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const next = words[i + 1];
    const end = Math.min(capDurationMs, word.offsetMs + word.durationMs);
    const hardEnd = HARD_SENTENCE_END_RE.test(word.text) && !ABBREV_END_RE.test(word.text.trim());
    const realPause = Boolean(next && next.offsetMs - end >= 420);
    if (!next || hardEnd || realPause) {
      chunks.push(words.slice(start, i + 1));
      start = i + 1;
    }
  }

  // 若自然停顿切出了末尾 1–2 字极短尾（且前一段不是强句末、停顿 < 600ms），合回前一段避免孤立单字。
  const mergedChunks: SpeechBoundary[][] = [];
  for (const chunk of chunks) {
    const prev = mergedChunks.at(-1);
    if (prev && chunk.length > 0) {
      const prevLast = prev[prev.length - 1]!;
      const curFirst = chunk[0]!;
      const curLast = chunk[chunk.length - 1]!;
      const curDur = Math.min(capDurationMs, curLast.offsetMs + curLast.durationMs) - curFirst.offsetMs;
      const gap = curFirst.offsetMs - (prevLast.offsetMs + prevLast.durationMs);
      const prevEndedHard = HARD_SENTENCE_END_RE.test(prevLast.text) && !ABBREV_END_RE.test(prevLast.text.trim());
      if (!prevEndedHard && wordContentLen(joinWordTexts(chunk)) <= 2 && curDur < 500 && gap < 600) {
        prev.push(...chunk);
        continue;
      }
    }
    mergedChunks.push([...chunk]);
  }

  // 2) 对超过 5200ms 或 66 字的长句提前在自然标点或均衡词界切分，避免硬切出单字尾或拆开数字与单位。
  const splitLongChunk = (chunk: SpeechBoundary[]): SpeechBoundary[][] => {
    const fullText = joinWordTexts(chunk);
    const first = chunk[0]!;
    const last = chunk[chunk.length - 1]!;
    const fullDur = Math.min(capDurationMs, last.offsetMs + last.durationMs) - first.offsetMs;
    if (chunk.length <= 1 || (fullDur < MAX_CUE_MS && fullText.length < MAX_CUE_CHARS)) {
      return [chunk];
    }
    // 若仅轻微超出且只剩 1–2 字尾部，不为了硬卡 5.2s 切出孤立单字。
    if (wordContentLen(fullText) <= 5) return [chunk];

    const targetMidMs = first.offsetMs + fullDur / 2;
    let bestPunctIdx = -1;
    let bestPunctScore = Number.POSITIVE_INFINITY;
    let bestPlainIdx = -1;
    let bestPlainScore = Number.POSITIVE_INFINITY;

    for (let cut = 1; cut < chunk.length; cut++) {
      const leftLast = chunk[cut - 1]!;
      const rightFirst = chunk[cut]!;
      if (isNumberUnitSplit(leftLast, rightFirst)) continue;
      const leftText = joinWordTexts(chunk.slice(0, cut));
      const rightText = joinWordTexts(chunk.slice(cut));
      const leftChars = wordContentLen(leftText);
      const rightChars = wordContentLen(rightText);
      const leftEnd = Math.min(capDurationMs, leftLast.offsetMs + leftLast.durationMs);
      const leftDur = leftEnd - first.offsetMs;
      const rightEnd = Math.min(capDurationMs, last.offsetMs + last.durationMs);
      const rightDur = rightEnd - rightFirst.offsetMs;
      if (leftChars < 3 || rightChars < 3) continue;
      if (leftDur >= MAX_CUE_MS || leftText.length >= MAX_CUE_CHARS) continue;
      // 尽量保证右半段不是极短单字尾（< 450ms 且 <= 3 字）。
      if (rightDur < 450 && rightChars <= 3) continue;
      const score = Math.abs(leftEnd - targetMidMs);
      if (CLAUSE_PUNCT_END_RE.test(leftLast.text)) {
        if (score < bestPunctScore) {
          bestPunctScore = score;
          bestPunctIdx = cut;
        }
      } else if (score < bestPlainScore) {
        bestPlainScore = score;
        bestPlainIdx = cut;
      }
    }

    const chosen = bestPunctIdx > 0 ? bestPunctIdx : bestPlainIdx;
    if (chosen <= 0) return [chunk];
    return [...splitLongChunk(chunk.slice(0, chosen)), ...splitLongChunk(chunk.slice(chosen))];
  };

  const finalChunks = mergedChunks.flatMap(splitLongChunk);

  // 3) 复用 speechCues 同款起止吸附规则（<= 380ms）生成真实时码字幕。
  const nearest = (value: number, edges: number[], other: number) => {
    const matches = edges.filter(
      (e) => Math.abs(e - value) <= 380 && (value <= other ? e < other : e > other),
    );
    return matches.reduce((best, e) => (Math.abs(e - value) < Math.abs(best - value) ? e : best), matches[0] ?? value);
  };

  const cues: SubtitleCue[] = [];
  for (let cIdx = 0; cIdx < finalChunks.length; cIdx++) {
    const chunk = finalChunks[cIdx]!;
    const nextChunk = finalChunks[cIdx + 1];
    const first = chunk[0]!;
    const last = chunk[chunk.length - 1]!;
    const text = joinWordTexts(chunk);
    if (!text) continue;
    const rawStart = first.offsetMs;
    const rawEnd = Math.min(capDurationMs, last.offsetMs + last.durationMs);
    const onset =
      isFirstRunInTrack &&
      cIdx === 0 &&
      rawStart === 0 &&
      timing.starts[0] !== undefined &&
      timing.starts[0] < rawEnd
        ? timing.starts[0]
        : nearest(rawStart, timing.starts, rawEnd);
    const startMs = Math.max(cues.at(-1)?.endMs ?? 0, onset);
    const nextStart = nextChunk?.[0]?.offsetMs ?? capDurationMs;
    const endMs = Math.min(capDurationMs, nearest(rawEnd, timing.ends, startMs), nextStart);
    if (endMs > startMs) {
      cues.push({ id: `cue-${cues.length + 1}`, startMs, endMs, text });
    }
  }
  validateCues(cues, capDurationMs);
  return cues;
}

/**
 * 面向已核实绑定的付费配音产物，结合真实本地 ASR 词边界与冻结配音原稿做保守校准。
 */
export function calibratePaidSpeechSubtitles(
  timing: SpeechTiming,
  durationMs: number,
  frozenScript: string,
  options?: { requireStrongAnchor?: boolean },
): PaidSpeechCalibrationResult {
  const rawCues = speechCues(timing, durationMs);
  const trimmedScript = frozenScript.trim();
  const validWords = timing.words.filter((w) => w.durationMs > 0 && w.offsetMs < durationMs);
  if (!trimmedScript || !validWords.length) {
    return { cues: rawCues, calibrated: false };
  }

  let asrJoined = "";
  const asrJoinedCharToWord: number[] = [];
  for (let i = 0; i < validWords.length; i++) {
    const text = validWords[i]!.text;
    if (asrJoined && /[\p{Script=Latin}\d]$/u.test(asrJoined) && /^[\p{Script=Latin}\d]/u.test(text)) {
      asrJoined += " ";
      asrJoinedCharToWord.push(-1);
    }
    asrJoined += text;
    for (let k = 0; k < text.length; k++) asrJoinedCharToWord.push(i);
  }

  const frozenCanon = canonicalizeSpeechForCalibration(trimmedScript);
  const asrCanon = canonicalizeSpeechForCalibration(asrJoined);
  if (frozenCanon.chars.length < 4 || asrCanon.chars.length < 4) {
    return { cues: rawCues, calibrated: false };
  }

  const asrCharWordStart = new Array<number>(asrCanon.chars.length);
  const asrCharWordEnd = new Array<number>(asrCanon.chars.length);
  for (let j = 0; j < asrCanon.chars.length; j++) {
    let minW = Number.POSITIVE_INFINITY;
    let maxW = -1;
    for (let p = asrCanon.rawStarts[j]!; p < asrCanon.rawEnds[j]!; p++) {
      const wIdx = asrJoinedCharToWord[p]!;
      if (wIdx >= 0) {
        if (wIdx < minW) minW = wIdx;
        if (wIdx > maxW) maxW = wIdx;
      }
    }
    if (maxW < 0) return { cues: rawCues, calibrated: false };
    asrCharWordStart[j] = minW;
    asrCharWordEnd[j] = maxW;
  }

  const segments = splitFrozenSegments(trimmedScript, frozenCanon);
  if (!segments.length) return { cues: rawCues, calibrated: false };
  const ops = alignCanonicalStreams(frozenCanon.chars, asrCanon.chars);
  if (!ops) {
    return { cues: rawCues, calibrated: false, reviewNotice: buildGlobalFallbackNotice(["转写与原稿差异过大无法可靠对齐"]) };
  }

  const fLen = frozenCanon.chars.length;
  const aLen = asrCanon.chars.length;
  const maxTotal = Math.max(fLen, aLen);
  const minTotal = Math.min(fLen, aLen);
  let totalSub = 0;
  let totalDel = 0;
  let totalIns = 0;
  const fiToAi = new Map<number, number>();
  const fiToWordRange = new Map<number, { start: number; end: number }>();
  for (const op of ops) {
    if (op.kind === "match" || op.kind === "sub") {
      if (op.kind === "sub") totalSub += 1;
      fiToAi.set(op.fi, op.ai);
      fiToWordRange.set(op.fi, { start: asrCharWordStart[op.ai]!, end: asrCharWordEnd[op.ai]! });
    } else if (op.kind === "del") {
      totalDel += 1;
    } else {
      totalIns += 1;
    }
  }

  let leadingFrozenDel = 0;
  while (leadingFrozenDel < ops.length && ops[leadingFrozenDel]!.kind === "del") leadingFrozenDel += 1;
  let leadingAsrIns = 0;
  while (leadingAsrIns < ops.length && ops[leadingAsrIns]!.kind === "ins") leadingAsrIns += 1;
  let trailingFrozenDel = 0;
  while (trailingFrozenDel < ops.length && ops[ops.length - 1 - trailingFrozenDel]!.kind === "del") trailingFrozenDel += 1;
  let trailingAsrIns = 0;
  while (trailingAsrIns < ops.length && ops[ops.length - 1 - trailingAsrIns]!.kind === "ins") trailingAsrIns += 1;

  const overallLengthRatio = minTotal / maxTotal;
  const overallSimilarity = 1 - (totalSub + totalDel + totalIns) / maxTotal;
  const strongGlobalAnchor =
    segments.length >= 2 &&
    overallLengthRatio >= STRONG_GLOBAL_LENGTH_RATIO &&
    overallSimilarity >= STRONG_GLOBAL_SIMILARITY;

  interface SegmentAnalysis {
    seg: FrozenSegment;
    matchedCount: number;
    alignedCount: number;
    alignedAiStart: number;
    alignedAiEnd: number;
    wordStart: number;
    wordEnd: number;
    omitted: boolean;
    conflict: SegmentConflictDetail | null;
    warning?: { kind: "numeric" | "homophone"; detail: string };
  }

  const analyses: SegmentAnalysis[] = [];
  for (const seg of segments) {
    const segCanLen = seg.canEnd - seg.canStart;
    let matchedCount = 0;
    let alignedCount = 0;
    let minAi = Number.POSITIVE_INFINITY;
    let maxAi = -1;
    for (let fi = seg.canStart; fi < seg.canEnd; fi++) {
      const ai = fiToAi.get(fi);
      if (ai === undefined) continue;
      alignedCount += 1;
      if (frozenCanon.chars[fi] === asrCanon.chars[ai]) matchedCount += 1;
      if (ai < minAi) minAi = ai;
      if (ai > maxAi) maxAi = ai;
    }
    const omitted =
      segCanLen >= 5 &&
      (alignedCount === 0 || alignedCount < segCanLen * 0.5 || (!strongGlobalAnchor && matchedCount === 0));
    analyses.push({
      seg,
      matchedCount,
      alignedCount,
      alignedAiStart: maxAi >= 0 ? minAi : -1,
      alignedAiEnd: maxAi,
      wordStart: maxAi >= minAi && maxAi >= 0 ? asrCharWordStart[minAi]! : -1,
      wordEnd: maxAi >= minAi && maxAi >= 0 ? asrCharWordEnd[maxAi]! : -1,
      omitted,
      conflict: null,
    });
  }

  for (const item of analyses) {
    if (item.alignedAiStart < 0 || item.alignedAiEnd < item.alignedAiStart || item.wordStart < 0) {
      item.conflict = { reason: "text_mismatch" };
      continue;
    }
    const asrRawStart = asrCanon.rawStarts[item.alignedAiStart]!;
    let asrRawEnd = asrCanon.rawEnds[item.alignedAiEnd]!;
    if (asrRawEnd < asrJoined.length && asrJoined[asrRawEnd] === ".") asrRawEnd += 1;
    const verified = verifySegmentForCalibration(item.seg.text, asrJoined.slice(asrRawStart, asrRawEnd), strongGlobalAnchor);
    if (verified.status === "fallback") {
      item.conflict = verified.conflict;
    } else if (verified.warning) {
      item.warning = verified.warning;
    }
  }

  const maxLeadingFrozenDel = Math.max(4, Math.floor(fLen * MAX_EDGE_UNALIGNED_RATIO));
  const maxLeadingAsrIns = Math.max(6, Math.floor(aLen * MAX_EDGE_UNALIGNED_RATIO));
  const firstSeg = analyses[0]!;
  const lastSeg = analyses[analyses.length - 1]!;
  const headTruncated =
    leadingFrozenDel > maxLeadingFrozenDel ||
    leadingAsrIns > maxLeadingAsrIns ||
    firstSeg.omitted ||
    firstSeg.alignedCount === 0 ||
    (!strongGlobalAnchor && firstSeg.matchedCount === 0);
  const tailTruncated =
    trailingFrozenDel > maxLeadingFrozenDel ||
    trailingAsrIns > maxLeadingAsrIns ||
    lastSeg.omitted ||
    lastSeg.alignedCount === 0 ||
    (!strongGlobalAnchor && lastSeg.matchedCount === 0);

  const globalReasons: string[] = [];
  if (headTruncated || tailTruncated) globalReasons.push("检测到首尾疑似截断或锚点未对齐");
  if (analyses.some((a) => a.omitted)) globalReasons.push("检测到可能缺段或漏读原稿内容");
  if (overallLengthRatio < MIN_OVERALL_LENGTH_RATIO) {
    globalReasons.push(aLen < fLen ? "检测到可能漏读较多原稿内容" : "检测到音频包含原稿之外的较多内容");
  } else {
    if (totalDel > Math.max(8, Math.floor(fLen * MAX_DELETION_RATIO))) globalReasons.push("检测到可能漏读原稿内容");
    if (totalIns > Math.max(8, Math.floor(aLen * MAX_INSERTION_RATIO))) globalReasons.push("检测到音频包含原稿之外的较多内容");
  }
  if (overallSimilarity < MIN_OVERALL_SIMILARITY) globalReasons.push("整体转写与原稿语义差异较大");
  if (options?.requireStrongAnchor && !strongGlobalAnchor) {
    globalReasons.push("转写与本轮新稿未达到高置信逐句强锚点匹配");
  }
  if (globalReasons.length > 0) {
    const pairNotes = analyses
      .map((a) => a.conflict?.pairNote ?? (a.warning?.kind === "numeric" ? `数字冲突：${a.warning.detail}` : undefined))
      .filter((note): note is string => Boolean(note));
    return { cues: rawCues, calibrated: false, reviewNotice: buildGlobalFallbackNotice(globalReasons, pairNotes) };
  }

  for (let s = 0; s < analyses.length - 1; s++) {
    const left = analyses[s]!;
    const right = analyses[s + 1]!;
    if (left.wordEnd >= 0 && right.wordStart >= 0 && left.wordEnd >= right.wordStart) {
      if (left.conflict !== null || right.conflict !== null) {
        left.conflict ??= { reason: "boundary_conflict" };
        right.conflict ??= { reason: "boundary_conflict" };
      }
    }
  }

  // 若末词内部黏附超过碎词上限（>2 个有效字符）的未匹配额外转写，绝不静默截去，保守保留该段真实转写并提示核实。
  if (
    lastSeg.conflict === null &&
    lastSeg.alignedAiEnd >= 0 &&
    lastSeg.alignedAiEnd < aLen - 1 &&
    lastSeg.wordEnd === validWords.length - 1 &&
    aLen - 1 - lastSeg.alignedAiEnd > MAX_OMITTED_TRAILING_CHARS
  ) {
    lastSeg.conflict = { reason: "text_mismatch" };
  }

  const failedAnalyses = analyses.filter((a) => a.conflict !== null);
  if (failedAnalyses.length > 0) {
    if (failedAnalyses.length / analyses.length > MAX_FAILED_SEGMENT_RATIO || failedAnalyses.length === analyses.length) {
      return {
        cues: rawCues,
        calibrated: false,
        reviewNotice: buildGlobalFallbackNotice(
          failedAnalyses.map((a) => REASON_LABEL[a.conflict!.reason]),
          failedAnalyses.map((a) => a.conflict?.pairNote).filter((n): n is string => Boolean(n)),
        ),
      };
    }
  }

  type OutputRun =
    | {
        kind: "calibrated";
        wordStart: number;
        wordEnd: number;
        rawStart: number;
        rawEnd: number;
        canStart: number;
        canEnd: number;
        warnings: SegmentListenWarning[];
      }
    | {
        kind: "raw";
        wordStart: number;
        wordEnd: number;
        conflicts: SegmentConflictDetail[];
      };

  const runs: OutputRun[] = [];
  const pushRawRun = (wordStart: number, wordEnd: number, conflicts: SegmentConflictDetail[]) => {
    if (wordEnd < wordStart) return;
    const prev = runs.at(-1);
    if (prev && prev.kind === "raw" && wordStart <= prev.wordEnd + 1) {
      prev.wordEnd = Math.max(prev.wordEnd, wordEnd);
      for (const c of conflicts) prev.conflicts.push(c);
      return;
    }
    runs.push({ kind: "raw", wordStart, wordEnd, conflicts: [...conflicts] });
  };

  let nextWordCursor = 0;
  for (let s = 0; s < analyses.length; ) {
    const current = analyses[s]!;
    if (current.conflict === null) {
      let endIdx = s;
      let runWordStart = current.wordStart;
      let runWordEnd = current.wordEnd;
      const warnings: SegmentListenWarning[] = [];
      if (current.warning) {
        warnings.push({ wordStart: current.wordStart, wordEnd: current.wordEnd, ...current.warning });
      }
      while (endIdx + 1 < analyses.length && analyses[endIdx + 1]!.conflict === null) {
        const nextItem = analyses[endIdx + 1]!;
        if (nextItem.wordStart < runWordStart || nextItem.wordStart > runWordEnd + 1) break;
        if (/[\r\n]/.test(trimmedScript.slice(analyses[endIdx]!.seg.rawEnd, nextItem.seg.rawStart))) break;
        runWordEnd = Math.max(runWordEnd, nextItem.wordEnd);
        if (nextItem.warning) {
          warnings.push({ wordStart: nextItem.wordStart, wordEnd: nextItem.wordEnd, ...nextItem.warning });
        }
        endIdx += 1;
      }
      if (runWordStart > nextWordCursor) pushRawRun(nextWordCursor, runWordStart - 1, [{ reason: "text_mismatch" }]);
      const clampedStart = Math.max(nextWordCursor, runWordStart);
      const clampedEnd = Math.max(clampedStart, runWordEnd);
      const lastSeg = analyses[endIdx]!.seg;
      runs.push({
        kind: "calibrated",
        wordStart: clampedStart,
        wordEnd: clampedEnd,
        rawStart: current.seg.rawStart,
        rawEnd: lastSeg.rawEnd,
        canStart: current.seg.canStart,
        canEnd: lastSeg.canEnd,
        warnings,
      });
      nextWordCursor = clampedEnd + 1;
      s = endIdx + 1;
    } else {
      const wStart = current.wordStart >= 0 ? Math.min(nextWordCursor, current.wordStart) : nextWordCursor;
      const wEnd = Math.max(wStart, current.wordEnd);
      if (current.wordStart > nextWordCursor) pushRawRun(nextWordCursor, current.wordStart - 1, [current.conflict]);
      if (current.wordEnd >= nextWordCursor) {
        pushRawRun(Math.max(nextWordCursor, current.wordStart), wEnd, [current.conflict]);
        nextWordCursor = wEnd + 1;
      } else {
        const prev = runs.at(-1);
        if (prev && prev.kind === "raw") prev.conflicts.push(current.conflict);
      }
      s += 1;
    }
  }
  let omittedTrailingFragment: OmittedTrailingFragment | null = null;
  let omittedIndependentTrailingStartMs: number | null = null;
  if (nextWordCursor < validWords.length) {
    const trailingWords = validWords.slice(nextWordCursor);
    const trailingText = joinWordTexts(trailingWords);
    const trailingCanon = canonicalizeSpeechForCalibration(trailingText);
    const trailingStartMs = trailingWords[0]!.offsetMs;
    const trailingEndMs = Math.min(
      durationMs,
      trailingWords.reduce((max, w) => Math.max(max, w.offsetMs + w.durationMs), trailingStartMs),
    );
    const trailingDurMs = Math.max(0, trailingEndMs - trailingStartMs);
    const isTinyTrailingFragment =
      strongGlobalAnchor &&
      lastSeg.conflict === null &&
      runs.at(-1)?.kind === "calibrated" &&
      trailingWords.length <= MAX_OMITTED_TRAILING_WORDS &&
      trailingCanon.chars.length >= 1 &&
      trailingCanon.chars.length <= MAX_OMITTED_TRAILING_CHARS &&
      trailingDurMs <= MAX_OMITTED_TRAILING_MS;
    if (trailingCanon.chars.length === 0) {
      // 尾部仅剩孤立标点（无有效字），不单独生成无正文意义的字幕条。
    } else if (isTinyTrailingFragment) {
      // 强对齐下尾部多出的 1–2 字未匹配碎词不写入正文，留待审阅提示让用户试听末尾确认。
      omittedTrailingFragment = {
        startMs: trailingStartMs,
        endMs: trailingEndMs,
        text: clipShortToken(trailingText, 12),
      };
      omittedIndependentTrailingStartMs = trailingStartMs;
    } else {
      pushRawRun(nextWordCursor, validWords.length - 1, [{ reason: "text_mismatch" }]);
    }
  } else if (
    lastSeg.conflict === null &&
    runs.at(-1)?.kind === "calibrated" &&
    lastSeg.alignedAiEnd >= 0 &&
    lastSeg.alignedAiEnd < aLen - 1
  ) {
    const extraRawStart = asrCanon.rawStarts[lastSeg.alignedAiEnd + 1]!;
    const extraRawEnd = asrCanon.rawEnds[aLen - 1]!;
    const extraText = asrJoined.slice(extraRawStart, extraRawEnd).trim();
    if (extraText) {
      const tailWord = validWords[lastSeg.wordEnd]!;
      omittedTrailingFragment = {
        startMs: tailWord.offsetMs,
        endMs: Math.min(durationMs, tailWord.offsetMs + tailWord.durationMs),
        text: clipShortToken(extraText, 12),
      };
    }
  }

  const finalCues: SubtitleCue[] = [];
  const flaggedRuns: FlaggedRunSummary[] = [];
  const resolvedWarnings: ResolvedListenWarning[] = [];
  let hasAnyCalibratedRun = false;
  let timingValid = true;

  const appendRunCues = (
    cues: SubtitleCues,
    conflicts?: SegmentConflictDetail[],
  ): { firstCueIdx: number; lastCueIdx: number } | null => {
    const firstIndex = finalCues.length + 1;
    let firstStart = -1;
    let lastEnd = -1;
    for (const cue of cues) {
      const startMs = Math.max(finalCues.at(-1)?.endMs ?? 0, cue.startMs);
      if (cue.endMs <= startMs || cue.endMs > durationMs || !cue.text.trim()) return null;
      if (firstStart < 0) firstStart = startMs;
      lastEnd = cue.endMs;
      finalCues.push({ id: `cue-${finalCues.length + 1}`, startMs, endMs: cue.endMs, text: cue.text });
    }
    if (conflicts && firstStart >= 0 && lastEnd > firstStart) {
      flaggedRuns.push({ firstCueIndex: firstIndex, lastCueIndex: finalCues.length, startMs: firstStart, endMs: lastEnd, conflicts });
    }
    return { firstCueIdx: firstIndex, lastCueIdx: finalCues.length };
  };

  for (let rIdx = 0; rIdx < runs.length; rIdx++) {
    const run = runs[rIdx]!;
    const nextRun = runs[rIdx + 1];
    const runWords = validWords.slice(run.wordStart, run.wordEnd + 1);
    if (!runWords.length) continue;
    const lastWordEnd = Math.min(durationMs, runWords.reduce((max, w) => Math.max(max, w.offsetMs + w.durationMs), 0));
    const tailLimitMs =
      !nextRun && omittedIndependentTrailingStartMs !== null
        ? Math.min(durationMs, omittedIndependentTrailingStartMs)
        : durationMs;
    const nextRunStart = nextRun ? validWords[nextRun.wordStart]!.offsetMs : tailLimitMs;
    const runCapMs = Math.min(durationMs, Math.max(lastWordEnd, nextRunStart));

    if (run.kind === "calibrated") {
      const calibratedWords = buildCalibratedWordTrackForRun(
        trimmedScript,
        frozenCanon,
        run.rawStart,
        run.rawEnd,
        run.canStart,
        run.canEnd,
        fiToWordRange,
        validWords,
        run.wordStart,
        run.wordEnd,
        runCapMs,
      );
      if (!calibratedWords) {
        const fallbackCues = speechCues({ words: runWords, starts: timing.starts, ends: timing.ends }, runCapMs);
        if (!appendRunCues(fallbackCues, [{ reason: "text_mismatch" }])) {
          timingValid = false;
          break;
        }
        continue;
      }
      hasAnyCalibratedRun = true;
      const runCues = buildTimedCalibratedCues(calibratedWords, timing, runCapMs, rIdx === 0);
      const appended = appendRunCues(runCues);
      if (!appended) {
        timingValid = false;
        break;
      }
      for (const warn of run.warnings) {
        const wStartMs = validWords[warn.wordStart]!.offsetMs;
        const wEndWord = validWords[warn.wordEnd]!;
        const wEndMs = Math.min(durationMs, wEndWord.offsetMs + wEndWord.durationMs);
        let bestIdx = appended.firstCueIdx;
        let bestOverlap = -1;
        for (let idx = appended.firstCueIdx; idx <= appended.lastCueIdx; idx++) {
          const cue = finalCues[idx - 1]!;
          const overlap = Math.min(cue.endMs, wEndMs) - Math.max(cue.startMs, wStartMs);
          if (overlap > bestOverlap) {
            bestOverlap = overlap;
            bestIdx = idx;
          }
        }
        const targetCue = finalCues[bestIdx - 1]!;
        resolvedWarnings.push({
          cueIndex: bestIdx,
          startMs: targetCue.startMs,
          endMs: targetCue.endMs,
          kind: warn.kind,
          detail: warn.detail,
        });
      }
    } else {
      const runCues = speechCues({ words: runWords, starts: timing.starts, ends: timing.ends }, runCapMs);
      if (!appendRunCues(runCues, run.conflicts)) {
        timingValid = false;
        break;
      }
    }
  }

  if (!timingValid || finalCues.length === 0) {
    return {
      cues: rawCues,
      calibrated: false,
      reviewNotice: buildGlobalFallbackNotice(
        failedAnalyses.length ? failedAnalyses.map((a) => REASON_LABEL[a.conflict!.reason]) : ["转写时码边界无法可靠对齐"],
        failedAnalyses.map((a) => a.conflict?.pairNote).filter((n): n is string => Boolean(n)),
      ),
    };
  }
  validateCues(finalCues, durationMs);

  const reviewNotice = buildReviewNotice(flaggedRuns, resolvedWarnings, omittedTrailingFragment);
  return {
    cues: finalCues,
    calibrated: hasAnyCalibratedRun,
    ...(reviewNotice ? { reviewNotice } : {}),
  };
}
