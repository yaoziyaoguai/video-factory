import type {
  FeedbackNote,
  LibraryAssetMediaKind,
  LibraryAssetRef,
  LibraryAssetSourceCategory,
  MediaContent,
  MediaProvenance,
  ReviewContext,
  Target,
  ToolListLibraryAssets,
} from "../../shared/agent/generated/contracts.js";
import type { RequestContext } from "../../shared/agent/ports.js";
import { getArtifactRow, getRevisionRow, insertRevision } from "./artifact-store.js";
import { getMessageRow, getRequestRow, nextSeq, type MessageRow } from "./conversation-store.js";
import { requireWork } from "./creative-work.js";
import { stmt, type AgentDatabase } from "./db.js";
import { requireLiveContinuation } from "./director/continuation.js";
import { EDGE_TTS_VOICES } from "./edge-speech.js";
import { AgentError, AgentToolError } from "./errors.js";
import { insertEvent } from "./event-log.js";
import {
  collectOwnerLibraryIndex,
  isTimestampInLibraryWindow,
  matchesLibraryProjectScopeQuery,
  matchesLibrarySubjectQuery,
  normalizeLibraryTitleKey,
  resolveLibraryDateRange,
  verifyLibraryAssetSelection,
  type OwnerLibraryIndexedAsset,
} from "./library-assets.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { newAgentId, type AgentClock } from "./util.js";

// 受控本地作品库复用模块（供 pi-tools 接线调用，独立于 pi-tools 实现）。
// 安全与范围边界：
// 1) 严格限定同一 ownerId，严禁跨账号读取或复用。
// 2) 严格基于“本轮真实用户消息”的明确线索在当前账号全量作品库中独立重解析；模型传入的 query / ref / versionLabel
//    只能与用户线索一致，绝不能把用户说的 A 偷偷替换成 B，也不能覆盖用户指定版本或绕过多版本确认。
// 3) 同日/同名歧义在全量索引上核对（绝不取前 6 条充当全集），不凭版本词、日期或历史助手多标题文本放行；
//    存在歧义时一律拒绝并返回原生「作品库 → 素材」选材提示。
// 4) 无论是否显式传入 workId，均核对当前所选作品（activatedWorkId / target / reviewContext / feedback / 单作品默认）。
// 5) 复用仅共享不可变 production_blobs 并保留原 provenance / sources 与 Flow 原片边界，不复制全账户、不用硬链接。

const NATIVE_PICKER_HINT = "请先向用户确认具体条目标题、所属作品与版本，或引导用户通过输入框旁的「作品库 → 素材」直接选入。";

export interface LocalLibraryReuseInput {
  ref?: LibraryAssetRef;
  query?: string;
  mediaKind?: LibraryAssetMediaKind;
  sourceCategory?: LibraryAssetSourceCategory;
  dateRange?: ToolListLibraryAssets["dateRange"];
  versionLabel?: string;
  workId?: string | null;
}

export interface LocalLibraryReuseOptions {
  /** 当前回合已显式激活的作品（由 pi-tools 从 holder.current.activatedWorkId 传入）。 */
  activeWorkId?: string | null;
}

export interface LocalLibraryReuseResult {
  imported: boolean;
  reusedExisting: boolean;
  inOriginalConversation: boolean;
  artifactId: string;
  revisionId: string;
  digest: string;
  title: string;
  mediaKind: LibraryAssetMediaKind;
  blobId: string;
  mimeType: MediaContent["mimeType"];
  durationMs: number | null;
  sourceCategory: LibraryAssetSourceCategory;
  sourceLabel: string;
  sourceConversationId: string;
  sourceRef: LibraryAssetRef;
  provenance: MediaProvenance[];
  permissions: {
    localUseOnly: true;
    externalTransferAuthorized: false;
    paidGenerationAuthorized: false;
    flowRawOrigin: boolean;
    originalSourceCategory: LibraryAssetSourceCategory;
  };
  notice: string;
}

export type UserVersionCue =
  | { status: "none" }
  | { status: "ambiguous" }
  | { status: "explicit"; value: string };

export interface LibraryReuseAuthorizationCheck {
  allowed: boolean;
  reason: string;
  effectiveWorkId: string | null;
  explicitVersionCue: UserVersionCue;
}

type UserDateFilter =
  | { kind: "none" }
  | { kind: "ambiguous" }
  | { kind: "exact_date"; date: string }
  | { kind: "range"; dateRange: Exclude<ToolListLibraryAssets["dateRange"], undefined | "all">; window: { from: string; to: string } };

const QUOTED_SPAN_GLOBAL = /“([^“”\r\n]+)”|‘([^‘’\r\n]+)’|「([^「」\r\n]+)」|『([^『』\r\n]+)』|《([^《》\r\n]+)》|"([^"\r\n]+)"|`([^`\r\n]+)`/gu;
const stripQuoted = (text: string): string => text.normalize("NFKC").replace(QUOTED_SPAN_GLOBAL, " ").replace(/\s+/gu, " ").trim();

const BULK_ACCOUNT_IMPORT_CUE = /(?:(?:把|将)?(?:整个|全部|所有|全|整套)(?:账号|账户|历史|作品库|作品|项目)(?:里|中)?的?(?:所有|全部)?(?:素材|原片|视频|音频|图片|备选|候选|文件)?(?:都|全都|统一|一次性)?(?:复制|拷贝|导入|引入|复用|取用|同步|搬过来)|(?:把|将)?[^,，。!！?？;；\n]{0,20}(?:作品|项目)(?:里|中)的?(?:全部|所有)(?:素材|原片|视频|音频|图片|备选|候选|文件)(?:都|全都|统一|一次性)?(?:复制|拷贝|导入|引入|复用|取用|同步|搬过来)|(?:复制|导入|搬运|同步)(?:整个|全部|所有)(?:账号|账户|作品库|历史素材|作品|项目)|\b(?:import|copy|sync|pull)\s+(?:all|every|the\s+entire)\s+(?:account|library|history|historical|work|project)\s+(?:assets?|clips?|files?|media)\b)/i;

const EXPLICIT_FORBID_REUSE_CUE = /(?:(?:不要|不用|别|勿|禁止|拒绝|别自动|不要自动)(?:帮我)?(?:复用|沿用|导入|引入|引用|调入|取用|拿来|搬过来)(?:之前|历史|旧|昨天|上次|作品库|跨会话|那|这)?(?:的)?(?:素材|原片|视频|音频|图片|备选|候选)?|\b(?:don'?t|do\s+not|never|skip|avoid)\s+(?:import|reuse|pull\s+in|bring\s+in)\b)/i;

const NEGATED_OR_READONLY_REUSE_CUE = /(?:(?:不要|不用|别|勿|先别|暂不|禁止|拒绝|别自动|不要自动)(?:帮我)?(?:复用|沿用|导入|引入|引用|调入|取用|拿来|搬过来|动)(?:之前|历史|旧|昨天|上次|作品库|跨会话|那|这)?(?:的)?(?:素材|原片|视频|音频|图片|备选|候选)?|(?:只|仅)(?:查|找|搜|看|列|检索|查看|浏览)(?:一下|一?眼|看)?(?:历史|昨天|上次|作品库)?(?:素材|原片|列表|元数据)?(?:就好|就行|即可|，?先别|，?不要)?|先(?:帮我)?(?:找|查|搜|列出来?|给我看看?|确认)(?:[^,。!?;；\n]{0,12})(?:再(?:决定|说|导入|复用|引用|取用)|，?先别(?:导入|复用|引用|取用))|(?:等|待)我(?:确认|看完|选完|挑完)后?(?:再|才)(?:导入|复用|引用|取用)|\b(?:don'?t|do\s+not|never|skip|avoid)\s+(?:import|reuse|pull\s+in|bring\s+in)\b|\b(?:just|only)\s+(?:list|search|find|look\s+up|check|show)\b)/i;

const EXPLICIT_LOCAL_REUSE_CUE = /(?:复用|沿用|导入|引入|调入|取用|用回|继续用|(?:都可以|均可以|都能|都可以直接|都能直接)(?:复用|取用|导入|引入|拿来(?:比对|对比|比选|核对|挑|选|用|剪))|拿来(?:直接)?(?:比对|对比|比选|核对|挑|选|用|剪|剪辑|合并|拼接|混剪|配音|配乐|当|做)|把[^,。!?;；\n]{0,36}(?:拿来|调出来?|引过来?|导进来?)(?:直接)?(?:比对|对比|比选|核对|挑|选|用|剪|剪辑|合并|拼接|混剪|配|做)?|(?:直接|本地)?用(?:昨天|前天|上次|上回|之前|先前|历史|作品库|旧会话|另一个对话)[^,。!?;；\n]{0,24}(?:原片|视频|镜头|片段|素材|配音|配乐|音乐|图片|成片|那条|那段|那个|这版|v\d+)|就用(?:这|那|刚才|上面)(?:一条|一段|一个|版|个|条|段)?|确认(?:复用|导入|引入|取用)|\b(?:reuse|import|bring\s+in|pull\s+in)\b|\buse\s+(?:the\s+)?(?:yesterday'?s|previous|earlier|historical|library)\b)/i;

const THIRD_PARTY_REPORTED_CUE = /(?:(?:他|她|对方|同事|老板|客户|甲方|朋友|别人|群里|文档里?|记录里?|邮件里?|聊天记录里?|上[次一]个?助手|(?<![a-z0-9])ai(?![a-z0-9]))(?:刚才|昨天|昨日|之前|以前|刚刚)?(?:跟我|对我|向我)?(?:说|提到|写着?|建议|觉得|认为|问|讲|让我|要我)|(?:听说|据说|好像|似乎|有人说|记得以前说))/iu;

const QUESTION_OR_HYPOTHETICAL_REUSE_CUE = /(?:(?:可以|能|能够|允许|方便|适合|值得|要|需不需要|要不要|是不是)(?:直接|本地)?(?:复用|沿用|导入|引入|调入|取用|拿来)[^。!！;；\n]{0,18}(?:吗|嘛|呢|么|\?|？)|(?:能不能|可不可以|要不要|是否可以|是否能|能否|可否)(?:直接|本地)?(?:复用|沿用|导入|引入|调入|取用|拿来)|(?:如果|假如|要是|万一)[^,，。!！;；\n]{0,16}(?:可以|能|能够|要)?(?:直接|本地)?(?:复用|沿用|导入|引入|调入|取用|拿来)|\b(?:can|could|may|should|would)\s+(?:i|we|you)\s+(?:reuse|import|use)\b)/iu;

const EXPLICIT_MULTI_COUNT_SRC = String.raw`(?:[1-9]\d+|[2-9]|[二三四五六七八九]十[一二三四五六七八九]?|十[一二三四五六七八九]?|两|俩|二|三|四|五|六|七|八|九)`;
const COMPARISON_CANDIDATE_NOUN_CUE = new RegExp(
  String.raw`(?:备选|候选|多[条段个份支]|几[条段个份支]|(?<![第\d])(?<!第\s+)${EXPLICIT_MULTI_COUNT_SRC}\s*[条段个份支]|\b(?:candidates?|options?|alternatives?|takes?)\b)`,
  "iu",
);
const COMPARISON_ACTION_CUE = /(?:对照|比对|对比|比选|核对|甄选|筛选|哪[条段个]更(?:像|好|合适|匹配|贴合|一致)|挑[选一]?更?(?:像|合适|匹配|好)|选[择一]?更?(?:像|合适|匹配|好)|\b(?:compare|comparison|check\s+against|pick\s+the\s+best)\b)/iu;

const LOOKUP_OR_REUSE_INTENT_CUE = /(?:复用|沿用|导入|引入|调入|取用|作品库|素材库|库里|(?:找|查|搜|列|检索|调出|看看)[^。!！?？;；\n]{0,28}(?:上次|上回|之前|先前|昨天|昨日|历史|备选|候选|原片|素材|口播|镜头|片段|视频|音频|图片))/iu;

// 明确仅针对“本次/本轮/当前/现有”保留既有原片、配乐或选镜的分句（不含引号标题与任何历史/作品库/版本/镜号/备选/来源锚点）：
// 仅在引号外按原分句边界剔除命中项，绝不改写无保留句的原文、换行、英文逗号或标题内标点。
const CURRENT_TURN_RETENTION_EXCLUDED_ANCHOR = /(?:作品库|素材库|库里|历史|昨天|昨日|前天|上次|上回|上轮|上一轮|之前|先前|以前|旧会话|原会话|另一个对话|刚才|刚刚|前面|上面|最近\s*\d+\s*天|近\s*\d+\s*天|(?<!\d)\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?!\d)|(?<![a-z0-9])v\d+(?![a-z0-9])|第\s*\d+\s*版|尝试\s*#?\s*\d+|最新(?:一?版)?|\blatest\b|镜号\s*(?:[A-Za-z]\d*|\d+[A-Za-z]?)|备选|候选|google\s*flow|\bflow\b|\bcolab\b|\bltx(?:-?2\.5)?\b|免费素材|本地上传|用户上传)/iu;
const RETENTION_SCOPE = String.raw`(?:这次|本次|这轮|本轮|这回|本回|当前|现有|既有)`;
const RETENTION_COUNT = String.raw`(?:(?:(?:全部|所有)\s*)?(?:(?:这|那)\s*)?(?:[1-9]\d*|[二三四五六七八九]十[一二三四五六七八九]?|十[一二三四五六七八九]?|一|两|俩|二|三|四|五|六|七|八|九|几|多)\s*[条段个份支镜首张套]\s*|(?:全部|所有)\s*)?`;
const RETENTION_NOUN = String.raw`(?:原片|视频|画面|镜头|片段|素材|配乐|背景音乐|音乐|配音|旁白|音频|图片|封面|字幕|选镜|切点)`;
const CURRENT_TURN_RETENTION_CLAUSE_RE = new RegExp(
  `^(?:请|麻烦|先|就|直接|仍然|继续|还是|顺便|另外|再|也|并|并且|同时)?(?:`
    + `(?:沿用|复用|继续用|继续使用|保留|维持|保持)\\s*${RETENTION_SCOPE}(?:的)?\\s*${RETENTION_COUNT}${RETENTION_NOUN}(?:\\s*(?:[、]|和|与|及|以及|还有)\\s*(?:${RETENTION_SCOPE}(?:的)?)?\\s*${RETENTION_COUNT}${RETENTION_NOUN})*`
    + `|(?:沿用|复用|继续用|继续使用|保留|维持|保持)\\s*(?:${RETENTION_SCOPE}|原有?)?(?:的)?(?:选镜|镜头选择|选片)(?:方案|顺序|清单|列表)?`
    + `)(?:吧|即可|就行)?$`,
  "u",
);

const QUOTE_CLOSE_BY_OPEN: Record<string, string> = {
  "“": "”",
  "‘": "’",
  "「": "」",
  "『": "』",
  "《": "》",
  "\"": "\"",
  "`": "`",
};

function isCurrentTurnRetentionClause(rawClause: string): boolean {
  const clause = rawClause.normalize("NFKC").trim();
  if (!clause) return false;
  if (extractQuotedSubjectSpans(clause).length > 0) return false;
  if (CURRENT_TURN_RETENTION_EXCLUDED_ANCHOR.test(clause)) return false;
  return CURRENT_TURN_RETENTION_CLAUSE_RE.test(clause);
}

function stripCurrentTurnRetentionClauses(rawText: string): string {
  if (!rawText) return rawText;
  const segments: Array<{ start: number; end: number; sepEnd: number; isCommaSep: boolean; drop: boolean }> = [];
  let segStart = 0;
  let i = 0;
  while (i < rawText.length) {
    const ch = rawText[i]!;
    const closeQuote = QUOTE_CLOSE_BY_OPEN[ch];
    if (closeQuote) {
      const closeIdx = rawText.indexOf(closeQuote, i + 1);
      if (closeIdx !== -1 && !/[\r\n]/u.test(rawText.slice(i + 1, closeIdx))) {
        i = closeIdx + 1;
        continue;
      }
    }
    if (/[,，。!！?？;；\r\n]/u.test(ch)) {
      const end = i;
      let sepEnd = i + 1;
      let hasSentenceBreak = /[。!！?？;；\r\n]/u.test(ch);
      while (sepEnd < rawText.length && /[,，。!！?？;；\r\n]/u.test(rawText[sepEnd]!)) {
        if (/[。!！?？;；\r\n]/u.test(rawText[sepEnd]!)) hasSentenceBreak = true;
        sepEnd += 1;
      }
      segments.push({
        start: segStart,
        end,
        sepEnd,
        isCommaSep: !hasSentenceBreak,
        drop: isCurrentTurnRetentionClause(rawText.slice(segStart, end)),
      });
      segStart = sepEnd;
      i = sepEnd;
      continue;
    }
    i += 1;
  }
  if (segStart < rawText.length) {
    segments.push({
      start: segStart,
      end: rawText.length,
      sepEnd: rawText.length,
      isCommaSep: false,
      drop: isCurrentTurnRetentionClause(rawText.slice(segStart)),
    });
  }
  if (!segments.some(seg => seg.drop)) return rawText;

  const out: string[] = [];
  for (const seg of segments) {
    if (!seg.drop) {
      out.push(rawText.slice(seg.start, seg.sepEnd));
    } else if (!seg.isCommaSep && seg.sepEnd > seg.end) {
      // 被剔除小句位于句末时保留其句末分隔符（如换行/句号），避免把前后独立句子粘成一句。
      out.push(rawText.slice(seg.end, seg.sepEnd));
    }
  }
  return out.join("");
}

function hasReportedOrQuestionOnlyReuse(cleanedText: string): boolean {
  const sentences = cleanedText
    .split(/(?<=[。!！?？;；\n])/u)
    .map(s => s.trim())
    .filter(Boolean);
  const reuseSentences = sentences.filter(s => EXPLICIT_LOCAL_REUSE_CUE.test(s));
  if (reuseSentences.length === 0) return false;
  return reuseSentences.every(sentence => {
    if (/[?？]\s*$/u.test(sentence)) return true;
    if (THIRD_PARTY_REPORTED_CUE.test(sentence)) return true;
    if (QUESTION_OR_HYPOTHETICAL_REUSE_CUE.test(sentence)) return true;
    return false;
  });
}

const VERSION_TOKEN_GLOBAL = /(?<![a-z0-9])v(\d+)(?![a-z0-9])|第\s*(\d+)\s*版|尝试\s*#?\s*(\d+)|(最新(?:一?版)?|(?<![a-z0-9])latest(?![a-z0-9]))/giu;
const PURE_VERSION_SPAN = /^(?:v\d+|第\s*\d+\s*版|尝试\s*#?\s*\d+|最新(?:一?版)?|latest)$/iu;

const EXPLICIT_ISO_DATE_GLOBAL = /(?<!\d)(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?!\d)/gu;

function normalizeVersionLabel(raw: string): string {
  const normalized = raw.normalize("NFKC").trim();
  const vMatch = /^v(\d+)$/iu.exec(normalized) ?? /^第\s*(\d+)\s*版$/u.exec(normalized);
  if (vMatch) return `v${Number(vMatch[1])}`;
  const attemptMatch = /^尝试\s*#?\s*(\d+)$/u.exec(normalized);
  if (attemptMatch) return `尝试 #${Number(attemptMatch[1])}`;
  if (/^(?:最新(?:一?版)?|latest)$/iu.test(normalized)) return "latest";
  return normalized.toLocaleLowerCase();
}

function extractUserVersionCue(text: string): UserVersionCue {
  const normalized = text.normalize("NFKC");
  const found = new Set<string>();
  for (const match of normalized.matchAll(VERSION_TOKEN_GLOBAL)) {
    if (match[1]) found.add(`v${Number(match[1])}`);
    else if (match[2]) found.add(`v${Number(match[2])}`);
    else if (match[3]) found.add(`尝试 #${Number(match[3])}`);
    else if (match[4]) found.add("latest");
  }
  if (found.size === 0) return { status: "none" };
  if (found.size > 1) return { status: "ambiguous" };
  return { status: "explicit", value: [...found][0]! };
}

function splitAndPickContext(rawText: string, delimiter: RegExp, cue: RegExp): string {
  const normalized = rawText.normalize("NFKC").trim();
  const parts = normalized.split(delimiter).map(s => s.trim()).filter(Boolean);
  if (parts.length <= 1) return normalized;

  const picked: string[] = [];
  const pickedIdx = new Set<number>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!cue.test(stripQuoted(part))) continue;
    // 若触发片段本身不含主题词（例如“昨天「作品A」的原片，直接复用剪辑”），连带取紧邻前段以保留用户明确线索。
    const hasOwnSubject = extractQuotedSubjectSpans(part).length > 0 || extractSubjectDescriptor(part).length > 0;
    if (!hasOwnSubject && i > 0 && !pickedIdx.has(i - 1)) {
      pickedIdx.add(i - 1);
      picked.push(parts[i - 1]!);
    }
    if (!pickedIdx.has(i)) {
      pickedIdx.add(i);
      picked.push(part);
    }
  }
  return picked.length > 0 ? picked.join(" ") : normalized;
}

/** 单条唯一复用专用：按逗号与句末标点切分小句，避免把同句逗号前后“切作品/混剪配音”等指令挤入主题描述词。 */
function extractReuseClauses(rawText: string): string {
  return splitAndPickContext(rawText, /[。!！?？;；\n,，]+/u, EXPLICIT_LOCAL_REUSE_CUE);
}

/** 多候选比选锁源专用：按句末标点保留完整复用/查找句，使“找上次做 X 时拍好的备选，直接复用”不被逗号拆断。 */
function extractMatchingSentences(rawText: string, cue: RegExp): string {
  return splitAndPickContext(rawText, /[。!！?？;；\n]+/u, cue);
}

function extractQuotedSubjectSpans(text: string): string[] {
  const spans: string[] = [];
  for (const match of text.normalize("NFKC").matchAll(QUOTED_SPAN_GLOBAL)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? match[7] ?? "").trim();
    if (!raw || PURE_VERSION_SPAN.test(raw)) continue;
    spans.push(raw);
  }
  return spans;
}

function extractUserDateFilter(text: string, nowIso: string): UserDateFilter {
  const normalized = text.normalize("NFKC");
  const exactDates = new Set<string>();
  for (const match of normalized.matchAll(EXPLICIT_ISO_DATE_GLOBAL)) {
    const year = match[1]!;
    const month = match[2]!.padStart(2, "0");
    const day = match[3]!.padStart(2, "0");
    exactDates.add(`${year}-${month}-${day}`);
  }
  if (exactDates.size > 1) return { kind: "ambiguous" };
  if (exactDates.size === 1) return { kind: "exact_date", date: [...exactDates][0]! };

  const ranges = new Set<Exclude<ToolListLibraryAssets["dateRange"], undefined | "all">>();
  if (/(?:今天|今日|\btoday(?:'s)?\b)/iu.test(normalized)) ranges.add("today");
  if (/(?:昨天|昨日|\byesterday(?:'s)?\b)/iu.test(normalized)) ranges.add("yesterday");
  if (/(?:最近\s*7\s*天|近\s*7\s*天|这周|本周|\blast\s*7\s*days\b)/iu.test(normalized)) ranges.add("last_7_days");
  if (/(?:最近\s*30\s*天|近\s*30\s*天|这个月|本月|\blast\s*30\s*days\b)/iu.test(normalized)) ranges.add("last_30_days");
  if (ranges.size > 1) return { kind: "ambiguous" };
  if (ranges.size === 1) {
    const dateRange = [...ranges][0]!;
    const window = resolveLibraryDateRange(nowIso, dateRange);
    if (window) return { kind: "range", dateRange, window };
  }
  return { kind: "none" };
}

function extractUserMediaKind(unquotedReuseText: string): LibraryAssetMediaKind | null {
  const kinds = new Set<LibraryAssetMediaKind>();
  if (/(?:视频|原片|镜头|片段|成片|片子|\b(?:video|clip|clips|footage)\b)/iu.test(unquotedReuseText)) kinds.add("video");
  if (/(?:音频|音乐|配乐|背景音乐|bgm|配音|旁白|\b(?:audio|music|voice|soundtrack)\b)/iu.test(unquotedReuseText)) kinds.add("audio");
  if (/(?:图片|参考图|静帧|封面|照片|\b(?:image|photo|picture|frame)\b)/iu.test(unquotedReuseText)) kinds.add("image");
  return kinds.size === 1 ? [...kinds][0]! : null;
}

function extractUserSourceCategory(unquotedReuseText: string): LibraryAssetSourceCategory | null {
  const categories = new Set<LibraryAssetSourceCategory>();
  if (/(?:google\s*flow|\bflow\b)/iu.test(unquotedReuseText)) categories.add("flow");
  if (/(?:\bcolab\b|\bltx(?:-?2\.5)?\b)/iu.test(unquotedReuseText)) categories.add("colab");
  if (/(?:本地上传|用户上传|自己上传|上传的)/iu.test(unquotedReuseText)) categories.add("upload");
  if (/(?:免费素材|\b(?:pexels|pixabay|unsplash|coverr|freetouse|incompetech)\b)/iu.test(unquotedReuseText)) categories.add("stock");
  return categories.size === 1 ? [...categories][0]! : null;
}

const POST_REUSE_ACTION_TAIL = /(?:拿来|用来)(?:直接|先|再)?(?:用|剪|剪辑|剪成|合并|拼接|混剪|合成|拼成|做|当|配).*$/u;
const BOILERPLATE_WORDS = new RegExp(
  [
    // 明确日期与版本词（已单独解析）
    String.raw`(?<!\d)\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?!\d)`,
    String.raw`(?<![a-z0-9])v\d+(?![a-z0-9])`,
    String.raw`第\s*\d+\s*版`,
    String.raw`尝试\s*#?\s*\d+`,
    String.raw`最新(?:一?版)?`,
    String.raw`(?<![a-z0-9])latest(?![a-z0-9])`,
    // 礼貌语与复用动作词
    String.raw`请|帮我|帮忙|麻烦|优先|尽量|确认(?:复用|导入|引入|取用)|复用|沿用|导入|引入|引用|调入|取用|调出来?|引过来?|导进来?|搬过来?|用回|继续用|拿来|用来|直接|本地|再次|重新|就用|选用|采用|使用|剪辑|合并|拼接|混剪|把|将|从|在|给|用`,
    // 时间/位置泛词
    String.raw`今天|今日|昨天|昨日|前天|上次|上回|之前|先前|刚才|刚刚|历史|以前|旧会话|原会话|另一个对话|作品库|素材库|库里|最近\s*7\s*天|近\s*7\s*天|最近\s*30\s*天|近\s*30\s*天`,
    // 来源泛词（已单独解析到 sourceCategory）
    String.raw`google\s*flow|(?<![a-z0-9])flow(?![a-z0-9])|(?<![a-z0-9])colab(?![a-z0-9])|(?<![a-z0-9])ltx(?:-?2\.5)?(?![a-z0-9])|免费素材|本地上传|用户上传|自己上传|上传`,
    // 指代词与通用媒体名词
    String.raw`那一条|那一段|那一个|这一条|这一段|这一个|那条|那段|那个|那份|那张|那首|这版|那版|这条|这段|这个|这份|这张|这首|上面|下面|一条|一段|一个|一份|一张|一首`,
    String.raw`生成的|拍的|做的|里面的|里的|中的|里|中|的|原片|成片|短视频|视频|镜头|片段|片子|素材|背景音乐|配乐|音乐|音频|配音|旁白|参考图|静帧|封面|图片|照片|台词|字幕|版本`,
    // 英文通用词
    String.raw`(?<![a-z0-9])(?:please|reuse|import|bring\s+in|pull\s+in|use|yesterday(?:'s)?|today(?:'s)?|previous|earlier|historical|library|video|clip|clips|footage|audio|music|voice|soundtrack|image|photo|picture|frame|asset|assets|file|files|the|from|of|in|for|with|and|to|my|that|this|version)(?![a-z0-9])`,
  ].join("|"),
  "giu",
);

function extractSubjectDescriptor(reuseClauseText: string): string {
  const withoutQuotes = reuseClauseText.normalize("NFKC").replace(QUOTED_SPAN_GLOBAL, " ");
  const beforeActionTail = withoutQuotes.replace(POST_REUSE_ACTION_TAIL, " ");
  return beforeActionTail
    .replace(BOILERPLATE_WORDS, " ")
    .replace(/[\s,，、；;·|/+()（）【】[\]「」『』《》"'`\-—_:.。!！?？]+/gu, " ")
    .trim();
}

type UserEdgeVoiceCue =
  | { status: "none"; strippedText: string }
  | { status: "ambiguous" }
  | { status: "explicit"; voiceId: string; label: string; strippedText: string };

function escapeRegExpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function edgeVoiceTokenPattern(token: string): string {
  const escaped = escapeRegExpLiteral(token);
  return /^[a-z0-9_-]+$/iu.test(token) ? `(?<![a-z0-9])${escaped}(?![a-z0-9])` : escaped;
}

// 直接基于现有 EDGE_TTS_VOICES 名单构建单一窄声线正则（不新增字典、不扩至其他提供商）：
// 短名仅在紧邻明确语音名词（原声/配音/旁白/人声/声音/声线/音频）时生效，避免把无关英文名或人名误作声线授权。
const EDGE_VOICE_BY_TOKEN = new Map<string, { id: string; label: string }>();
const edgeVoiceIds: string[] = [];
const edgeVoiceShorts: string[] = [];
for (const item of EDGE_TTS_VOICES) {
  EDGE_VOICE_BY_TOKEN.set(item.id.toLocaleLowerCase(), item);
  edgeVoiceIds.push(edgeVoiceTokenPattern(item.id));
  const shortName = (item.label.split("·")[0] ?? "").trim();
  if (shortName) {
    EDGE_VOICE_BY_TOKEN.set(shortName.toLocaleLowerCase(), item);
    edgeVoiceShorts.push(edgeVoiceTokenPattern(shortName));
  }
}
const EDGE_VOICE_ROLE = "(?:原声|配音|旁白|人声|声音|声线|音频)";
const EDGE_VOICE_PHRASE_RE = new RegExp(
  `(${edgeVoiceIds.join("|")})(?:\\s*(?:的|版)?\\s*${EDGE_VOICE_ROLE})?`
    + `|(${edgeVoiceShorts.join("|")})(?:\\s*(?:的|版)?\\s*)${EDGE_VOICE_ROLE}`,
  "giu",
);

/** 在去引号的单条复用小句中提取明确 Edge TTS 声线组合，原地剥离已转为结构化约束的片段，不全局删词。 */
function extractUserEdgeVoiceCue(unquotedReuseClauseText: string): UserEdgeVoiceCue {
  const beforeActionTail = unquotedReuseClauseText.normalize("NFKC").replace(POST_REUSE_ACTION_TAIL, " ");
  const matched = new Map<string, string>();
  const strippedText = beforeActionTail.replace(
    EDGE_VOICE_PHRASE_RE,
    (full, idToken: string | undefined, shortToken: string | undefined) => {
      const voice = EDGE_VOICE_BY_TOKEN.get((idToken ?? shortToken ?? "").toLocaleLowerCase());
      if (!voice) return full;
      matched.set(voice.id, voice.label);
      return " ";
    },
  );
  if (matched.size === 0) return { status: "none", strippedText: beforeActionTail };
  if (matched.size > 1) return { status: "ambiguous" };
  const [voiceId, label] = [...matched.entries()][0]!;
  return { status: "explicit", voiceId, label, strippedText };
}

function versionDubVoice(
  entry: OwnerLibraryIndexedAsset,
  version: OwnerLibraryIndexedAsset["asset"]["versions"][number],
): string | null {
  return version.ref.kind === "artifact_revision"
    ? (entry.dubVoiceByRevisionId[version.ref.revisionId] ?? null)
    : null;
}

function entryMatchesEdgeVoiceCue(
  entry: OwnerLibraryIndexedAsset,
  voiceId: string,
  userVersionCue: UserVersionCue,
): boolean {
  if (entry.asset.mediaKind !== "audio") return false;
  if (userVersionCue.status === "explicit") {
    if (userVersionCue.value === "latest") {
      return versionDubVoice(entry, entry.asset.latestVersion) === voiceId;
    }
    const matched = entry.asset.versions.find(v => normalizeVersionLabel(v.versionLabel) === userVersionCue.value);
    return matched ? versionDubVoice(entry, matched) === voiceId : false;
  }
  return entry.asset.versions.some(v => versionDubVoice(entry, v) === voiceId);
}

function refsEqual(left: LibraryAssetRef, right: LibraryAssetRef): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "artifact_revision" && right.kind === "artifact_revision") {
    return left.artifactId === right.artifactId && left.revisionId === right.revisionId;
  }
  if (left.kind === "attempt_output" && right.kind === "attempt_output") {
    return left.runId === right.runId
      && left.operationId === right.operationId
      && left.attemptId === right.attemptId
      && left.blobId === right.blobId;
  }
  if (left.kind === "operation_output" && right.kind === "operation_output") {
    return left.runId === right.runId && left.operationId === right.operationId && left.blobId === right.blobId;
  }
  return false;
}

function entryMatchesDateFilter(entry: OwnerLibraryIndexedAsset, dateFilter: UserDateFilter): boolean {
  if (dateFilter.kind === "exact_date") {
    return entry.localDate === dateFilter.date || entry.versionLocalDates.includes(dateFilter.date);
  }
  if (dateFilter.kind === "range") {
    return entry.asset.versions.some(v => isTimestampInLibraryWindow(v.createdAt, dateFilter.window));
  }
  return true;
}

function parseOptionalJson<T>(
  raw: string | null | undefined,
  fieldLabel: string,
  expectedKind: "object" | "array",
): T | null {
  if (raw === null || raw === undefined) return null;
  const scopeLabel = expectedKind === "array" ? "附件范围" : "目标作品范围";
  if (raw.trim() === "") {
    throw new AgentToolError("INVALID_INPUT", `本轮消息的${fieldLabel}内容为空，无法核实${scopeLabel}，已中止复用。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AgentToolError("INVALID_INPUT", `本轮消息的${fieldLabel}数据损坏，无法核实${scopeLabel}，已中止复用。`);
  }
  const valid = expectedKind === "array"
    ? Array.isArray(parsed)
    : Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
  if (!valid) {
    throw new AgentToolError("INVALID_INPUT", `本轮消息的${fieldLabel}结构异常，无法核实${scopeLabel}，已中止复用。`);
  }
  return parsed as T;
}

function parseOptionalJsonObject<T extends object>(raw: string | null | undefined, fieldLabel: string): T | null {
  return parseOptionalJson<T>(raw, fieldLabel, "object");
}

function workIdFromTarget(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  target: Readonly<Target> | null | undefined,
): string | null {
  if (!target) return null;
  if (target.workId) return target.workId;
  if (target.artifactId) {
    const row = stmt(db, "SELECT work_id FROM artifacts WHERE id = ? AND owner_id = ? AND conversation_id = ?")
      .get(target.artifactId, ownerId, conversationId) as { work_id: string | null } | undefined;
    if (row?.work_id) return row.work_id;
  }
  return null;
}

/**
 * 与 executor.ts 同一口径解析当前所选作品：
 * 优先级 = 本回合激活作品 > 本消息 feedback/target/reviewContext > 请求 target / 认可记录 > 单作品默认。
 */
function resolveCurrentWorkScope(
  db: AgentDatabase,
  context: Pick<RequestContext, "actorId" | "conversationId" | "requestId" | "actionSourceMessageId" | "target">,
  options?: LocalLibraryReuseOptions,
): { explicitSelectedWorkId: string | null; defaultSingleWorkId: string | null } {
  const msg = getMessageRow(db, context.actorId, context.actionSourceMessageId);
  const req = getRequestRow(db, context.actorId, context.requestId);
  const feedback = parseOptionalJsonObject<FeedbackNote>(msg?.feedback_json, "feedback_json");
  const msgTarget = parseOptionalJsonObject<Target>(msg?.target_json, "target_json");
  const reviewContext = parseOptionalJsonObject<ReviewContext>(msg?.review_context_json, "review_context_json");
  const reqTarget = req && context.actionSourceMessageId === req.message_id
    ? parseOptionalJsonObject<Target>(req.target_json, "请求 target_json")
    : null;

  let confirmedWorkId: string | null = null;
  if (msg) {
    const confirmed = stmt(db, `
      SELECT work_id FROM (
        SELECT work_id FROM work_review_confirmations
        WHERE owner_id = ? AND conversation_id = ? AND subject_scope = 'work_item' AND source_kind = 'user_message' AND source_id = ?
        UNION ALL
        SELECT work_id FROM work_stage_confirmations
        WHERE owner_id = ? AND conversation_id = ? AND source_kind = 'user_message' AND source_id = ?
      ) LIMIT 1
    `).pluck().get(
      context.actorId, context.conversationId, msg.id,
      context.actorId, context.conversationId, msg.id,
    ) as string | undefined;
    confirmedWorkId = confirmed ?? null;
  }

  const explicitSelectedWorkId = options?.activeWorkId
    ?? feedback?.workId
    ?? workIdFromTarget(db, context.actorId, context.conversationId, msgTarget)
    ?? workIdFromTarget(db, context.actorId, context.conversationId, context.target)
    ?? workIdFromTarget(db, context.actorId, context.conversationId, reqTarget)
    ?? reviewContext?.workId
    ?? confirmedWorkId
    ?? null;

  const works = stmt(db, "SELECT id FROM works WHERE owner_id = ? AND conversation_id = ? ORDER BY rowid ASC LIMIT 2")
    .all(context.actorId, context.conversationId) as { id: string }[];
  const defaultSingleWorkId = works.length === 1 ? works[0]!.id : null;

  return { explicitSelectedWorkId, defaultSingleWorkId };
}

/**
 * 核查底层 blob 是否源自同一账号的 Flow 视频原片运行（涵盖主操作输出与尝试产出，含跨会话历史运行），
 * 用于在跨会话 library_import 后继续保留“Flow 原片默认不擅自剪辑”的权限边界。
 */
export function isBlobFromFlowRawRun(
  db: AgentDatabase,
  ownerId: string,
  blobId: string,
): { fromFlow: boolean; sourceRunIds: string[] } {
  const rows = stmt(db, `
    SELECT DISTINCT run_id FROM (
      SELECT r.id AS run_id
      FROM production_runs r
      JOIN production_operations o ON o.run_id = r.id
      WHERE r.owner_id = ?
        AND r.proposal_id IS NOT NULL
        AND o.output_blob_id = ?
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
      UNION
      SELECT r.id AS run_id
      FROM production_attempt_outputs ao
      JOIN production_attempts a ON a.id = ao.attempt_id
      JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
      JOIN production_runs r ON r.id = a.run_id
      WHERE r.owner_id = ?
        AND r.proposal_id IS NOT NULL
        AND ao.blob_id = ?
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
      UNION
      SELECT r.id AS run_id
      FROM artifact_revisions ar
      JOIN artifacts a ON a.id = ar.artifact_id
      JOIN production_runs r ON r.id = ar.run_id
      JOIN production_operations o ON o.run_id = r.id
      WHERE a.owner_id = ?
        AND r.owner_id = ?
        AND r.proposal_id IS NOT NULL
        AND json_extract(ar.content_json, '$.format') = 'media'
        AND json_extract(ar.content_json, '$.blobId') = ?
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
    )
    LIMIT 16
  `).all(ownerId, blobId, ownerId, blobId, ownerId, ownerId, blobId) as { run_id: string }[];
  return { fromFlow: rows.length > 0, sourceRunIds: rows.map(r => r.run_id) };
}

/** 纯只读预检：判断本轮真实用户消息是否明确授权了本地复用，并解析当前有效作品范围与用户版本线索。 */
export function evaluateLibraryReuseAuthorization(
  db: AgentDatabase,
  context: Pick<RequestContext, "actorId" | "conversationId" | "requestId" | "actionSourceMessageId" | "target">,
  workId?: string | null,
  options?: LocalLibraryReuseOptions,
): LibraryReuseAuthorizationCheck {
  if (requireLiveContinuation(db, context.requestId)) {
    return {
      allowed: false,
      reason: "自动接续阶段禁止引入新的作品库素材，仅能使用本委托冻结的允许清单。",
      effectiveWorkId: null,
      explicitVersionCue: { status: "none" },
    };
  }
  const msg = getMessageRow(db, context.actorId, context.actionSourceMessageId);
  if (!msg || msg.role !== "user" || msg.conversation_id !== context.conversationId) {
    return {
      allowed: false,
      reason: "缺少当前会话的真实用户复用指令，不能自动引入历史素材。",
      effectiveWorkId: null,
      explicitVersionCue: { status: "none" },
    };
  }
  const { explicitSelectedWorkId, defaultSingleWorkId } = resolveCurrentWorkScope(db, context, options);
  if (workId && explicitSelectedWorkId && workId !== explicitSelectedWorkId) {
    return {
      allowed: false,
      reason: "当前消息或已选工作区明确绑定了另一件作品，不能跨作品导入素材。",
      effectiveWorkId: explicitSelectedWorkId,
      explicitVersionCue: { status: "none" },
    };
  }
  const effectiveWorkId = workId ?? explicitSelectedWorkId ?? defaultSingleWorkId;
  const cleaned = stripQuoted(msg.text);
  const effectiveText = stripCurrentTurnRetentionClauses(msg.text);
  const effectiveForReuse = effectiveText === msg.text ? cleaned : stripQuoted(effectiveText);
  if (BULK_ACCOUNT_IMPORT_CUE.test(cleaned)) {
    return {
      allowed: false,
      reason: "不支持默认批量复制全账号或整件作品的全部历史素材；请明确指定需要复用的素材或比选范围。",
      effectiveWorkId,
      explicitVersionCue: { status: "none" },
    };
  }
  if (NEGATED_OR_READONLY_REUSE_CUE.test(cleaned)) {
    return {
      allowed: false,
      reason: "本轮用户否定复用或仅要求只读检索查看，未授权将历史素材导入当前会话。",
      effectiveWorkId,
      explicitVersionCue: { status: "none" },
    };
  }
  if (!EXPLICIT_LOCAL_REUSE_CUE.test(effectiveForReuse)) {
    return {
      allowed: false,
      reason: `本轮未见明确的本地复用指令（仅检索不等于授权引入）；${NATIVE_PICKER_HINT}`,
      effectiveWorkId,
      explicitVersionCue: { status: "none" },
    };
  }
  if (hasReportedOrQuestionOnlyReuse(cleaned) || (effectiveForReuse !== cleaned && hasReportedOrQuestionOnlyReuse(effectiveForReuse))) {
    return {
      allowed: false,
      reason: `本轮仅属于转述、假设或疑问询问，并非当前用户本人的明确本地复用授权；${NATIVE_PICKER_HINT}`,
      effectiveWorkId,
      explicitVersionCue: { status: "none" },
    };
  }
  return {
    allowed: true,
    reason: "ok",
    effectiveWorkId,
    explicitVersionCue: extractUserVersionCue(msg.text),
  };
}

function formatAmbiguityPreview(entries: readonly OwnerLibraryIndexedAsset[]): string {
  return entries
    .slice(0, 5)
    .map((entry, idx) => {
      const workPart = entry.workTitle ? `，作品「${entry.workTitle}」` : "";
      return `${idx + 1}.「${entry.asset.title}」（${entry.asset.sourceLabel}${workPart}，${entry.localDate}，${entry.asset.versions.length}版）`;
    })
    .join("；");
}

function matchesModelFilter(
  entry: OwnerLibraryIndexedAsset,
  nowIso: string,
  input: LocalLibraryReuseInput,
): boolean {
  if (input.mediaKind && entry.asset.mediaKind !== input.mediaKind) return false;
  if (input.sourceCategory && entry.asset.sourceCategory !== input.sourceCategory) return false;
  if (input.dateRange && input.dateRange !== "all") {
    const window = resolveLibraryDateRange(nowIso, input.dateRange);
    if (window && !entry.asset.versions.some(v => isTimestampInLibraryWindow(v.createdAt, window))) return false;
  }
  if (input.query?.trim()) {
    // 模型传的 query 可以包含来源/日期/标题等检索词，对照全量检索语料核实与用户目标一致（复用受控中文分块匹配）。
    if (!matchesLibrarySubjectQuery(entry.searchText, entry.searchCompact, input.query)) return false;
  }
  return true;
}

// —— 多候选同源比选（首轮锁源 + 次轮精准回指）受控辅助函数 ——

const GENERIC_PROJECT_SCOPE_WORDS = new RegExp(
  [
    // 明确日期与版本词
    String.raw`(?<!\d)\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?!\d)`,
    String.raw`(?<![a-z0-9])v\d+(?![a-z0-9])`,
    String.raw`第\s*\d+\s*版`,
    String.raw`尝试\s*#?\s*\d+`,
    String.raw`最新(?:一?版)?`,
    String.raw`(?<![a-z0-9])latest(?![a-z0-9])`,
    // 时间与泛指代词
    String.raw`今天|今日|昨天|昨日|前天|上次|上回|上轮|上一轮|之前|先前|刚才|刚刚|历史|以前|近期|最近\s*\d+\s*天|近\s*\d+\s*天|旧会话|原会话|另一个对话|旧版|新版|本片|旧片|新片`,
    // 库、媒体与通用体裁/制作泛词（绝不允许仅凭这些泛词锁定来源作品）
    String.raw`作品库|素材库|库里|作品|项目|短视频|宣传片|纪录片|导览片|广告片|演示片|介绍片|教程|花絮|采访|直播|导览|影片|短片|成片|原片|视频|镜头|片段|片子|素材|备选|候选|选项|版本|口播|旁白|配音|配乐|背景音乐|音乐|音频|画面|对白|台词|字幕|图片|照片|静帧|参考图|封面|人物|角色|主角|出镜|同场景|同机位|场景|实拍|空镜|片头|片尾|开头|结尾|过场|转场`,
    // 来源泛词
    String.raw`google\s*flow|(?<![a-z0-9])flow(?![a-z0-9])|(?<![a-z0-9])colab(?![a-z0-9])|(?<![a-z0-9])ltx(?:-?2\.5)?(?![a-z0-9])|免费素材|本地上传|用户上传|自己上传|上传`,
    // 动作、比选与虚词
    String.raw`(?:这|那)?(?:[1-9]\d*|[二三四五六七八九]十[一二三四五六七八九]?|十[一二三四五六七八九]?|一|两|俩|二|三|四|五|六|七|八|九|几|多)\s*[条段个份支镜版]`,
    String.raw`我们|咱们|大家|优先|尽量|麻烦|请|帮我|帮忙|直接|本地|复用|取用|沿用|导入|引入|引用|调入|拿来|用来|找出|查出|列出|列出来|找到|查到|搜到|找|查|搜|看|看看|比对|对比|对照|比选|核对|筛选|甄选|挑选|选择|挑|选|修好|修改|替换|换成|保留|制作|拍摄|录制|生成|剪辑|合并|拼接|混剪|拍好的|拍的|做的|留下的|生成的|好的|里的|中的|前后|上面|下面|前面|后面|所有|全部|这些|那些|这几|那几|(?:这|那)(?:两|俩|二|三|四|五|六|七|八|九|十)|时候|那次|那回|那个|这个|这里|那里|一下|给|把|将|从|在|用|做|拍|剪|录|修|换|改|里|中|的|时|和|与|及|都|也|就|再|先|我|你|他|她|它|这|那|该|同|另|其他|其它|旧|新|原|老|本`,
    // 英文通用泛词
    String.raw`(?<![a-z0-9])(?:please|reuse|import|use|compare|check|find|list|search|show|bring|pull|yesterday(?:'s)?|today(?:'s)?|previous|last|earlier|historical|library|project|work|video|clip|clips|footage|audio|music|voice|image|photo|picture|frame|asset|assets|candidate|candidates|option|options|alternative|alternatives|backup|take|takes|shot|shots|scene|tour|promo|film|movie|same|other|current|the|from|of|in|for|with|and|to|my|our|that|this|these|those|all|version)(?![a-z0-9])`,
  ].join("|"),
  "giu",
);

function isSubstantiveProjectClue(rawClue: string): boolean {
  const cleaned = rawClue
    .normalize("NFKC")
    .replace(GENERIC_PROJECT_SCOPE_WORDS, " ")
    .replace(/[\s,，、；;·•・|/+()（）【】[\]「」『』《》"'`\-—_:.。!！?？]+/gu, "");
  return cleaned.length >= 2;
}

function cleanProjectScopePhrase(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .replace(/^(?:优先|尽量|请|帮我|帮忙|在|从|把|将|找|查|搜|调|用|作品库里?|素材库里?|库里|我们|咱们|我|你|上次|上回|之前|先前|昨天|昨日|前天|历史|以前|做|拍|拍摄|制作|剪|剪辑|录|录制|生成|过|的)+/gu, "")
    .replace(/(?:的|里|中|时|的时候|那次|那回|那个|上次|上回|之前|先前|昨天|昨日|前天|历史|拍好的|留下的|拍的|做的|生成的|同场景|同机位|口播|空镜|备选|候选)+$/gu, "")
    .replace(/^[\s,，、；;·•・|/+()（）【】[\]「」『』《》"'`\-—_:.。!！?？]+|[\s,，、；;·•・|/+()（）【】[\]「」『』《》"'`\-—_:.。!！?？]+$/gu, "")
    .trim();
}

const PROJECT_MAKE_FRAME_GLOBAL = /(?:做|拍|拍摄|制作|剪|剪辑|录|录制|生成)(?:过|的)?([^,，。!！?？;；\n]{2,36}?)(?:时|的时候|那次|那回|那个|里|中|拍好的|留下的|拍的|做的|生成的)/gu;
const PROJECT_LIBRARY_POSSESSIVE_GLOBAL = /(?:作品库|素材库|库里|上次|上回|之前|先前|昨天|昨日|历史)(?:里|中)?(?:找|查|搜|调)?(?:我们|咱们|我)?(?:上次|上回|之前|先前|昨天|昨日|历史)?([^,，。!！?？;；\n]{2,36}?)(?:拍好|留下|拍|做|生成)?(?:里|中|的)(?:同场景|同机位|同类|这几|那几|几条|多条|那些|这些|全部|所有)?(?:口播|人物|主角|实拍|原始|原片|视频|镜头|片段|素材)?(?:备选|候选)/gu;

/**
 * 仅从当前/上轮真实用户消息中提取非泛词项目线索（优先引号词、其次“做/拍 X 时”与“作品库 X 的备选”通用句法、最后去泛词残余）。
 * 严禁仅凭“同场景口播备选/导览片/昨天视频”等泛词放行。
 */
function extractProjectScopeClues(clauseText: string): string[] {
  const normalized = clauseText.normalize("NFKC");
  const candidates: string[] = [];

  for (const span of extractQuotedSubjectSpans(normalized)) {
    const cleaned = cleanProjectScopePhrase(span) || span.trim();
    if (cleaned && isSubstantiveProjectClue(cleaned)) candidates.push(cleaned);
  }

  const unquoted = normalized.replace(QUOTED_SPAN_GLOBAL, " ");
  for (const match of unquoted.matchAll(PROJECT_MAKE_FRAME_GLOBAL)) {
    const cleaned = cleanProjectScopePhrase(match[1] ?? "");
    if (cleaned && isSubstantiveProjectClue(cleaned)) candidates.push(cleaned);
  }

  if (candidates.length === 0) {
    for (const match of unquoted.matchAll(PROJECT_LIBRARY_POSSESSIVE_GLOBAL)) {
      const cleaned = cleanProjectScopePhrase(match[1] ?? "");
      if (cleaned && isSubstantiveProjectClue(cleaned)) candidates.push(cleaned);
    }
  }

  if (candidates.length === 0) {
    const fallback = unquoted
      .replace(POST_REUSE_ACTION_TAIL, " ")
      .replace(GENERIC_PROJECT_SCOPE_WORDS, " ")
      .replace(/[\s,，、；;·•・|/+()（）【】[\]「」『』《》"'`\-—_:.。!！?？]+/gu, " ")
      .trim();
    if (fallback && isSubstantiveProjectClue(fallback)) candidates.push(fallback);
  }

  return [...new Set(candidates)];
}

interface ComparisonMediaConstraint {
  requiredKind: LibraryAssetMediaKind | null;
  excludeImage: boolean;
}

function inferComparisonMediaConstraint(unquotedClauseText: string, fullUnquotedText: string): ComparisonMediaConstraint {
  const direct = extractUserMediaKind(unquotedClauseText);
  if (direct) return { requiredKind: direct, excludeImage: direct !== "image" };
  const mentionsAudio = /(?:音频|音乐|配乐|背景音乐|bgm|配音|旁白|\b(?:audio|music|voice|soundtrack)\b)/iu.test(unquotedClauseText);
  const mentionsImage = /(?:图片|参考图|静帧|封面|照片|\b(?:image|photo|picture|frame)\b)/iu.test(unquotedClauseText);
  if (!mentionsAudio && !mentionsImage) {
    // “拍好的/同场景口播/出镜/镜号/口型”等明确指向动态镜头，排除静态图与纯音频。
    if (/(?:拍好的|拍的|同场景|出镜|镜号|口型|换[成掉]?这一镜|把这一镜)/iu.test(unquotedClauseText)
      || (/(?:口播)/u.test(unquotedClauseText) && /(?:出镜|口型|换这一镜|把这一镜|角色)/u.test(fullUnquotedText))) {
      return { requiredKind: "video", excludeImage: true };
    }
    if (/口播/u.test(unquotedClauseText)) {
      return { requiredKind: null, excludeImage: true };
    }
  }
  return { requiredKind: null, excludeImage: false };
}

function matchesMediaConstraint(kind: LibraryAssetMediaKind, constraint: ComparisonMediaConstraint): boolean {
  if (constraint.requiredKind && kind !== constraint.requiredKind) return false;
  if (constraint.excludeImage && kind === "image") return false;
  return true;
}

interface ContentQualifierDef {
  id: string;
  label: string;
  rawShot: boolean;
  userPattern: RegExp;
  positiveMatch: RegExp;
  /** 若候选自身标题明确标出相反内容类型，即使父作品同名也不得混入。 */
  contradictoryTitleMatch: RegExp;
}

const CONTENT_QUALIFIER_DEFS: readonly ContentQualifierDef[] = [
  {
    id: "talking_head",
    label: "口播",
    rawShot: true,
    userPattern: /(?:口播|\btalking[-\s]?heads?\b)/iu,
    positiveMatch: /(?:口播|\btalking[-\s]?heads?\b)/iu,
    contradictoryTitleMatch: /(?:空镜|混剪|转场|过场|航拍|纯画面|无声画面|成片|终版|\b(?:b[-\s]?roll|montage|aerial|drone)\b)/iu,
  },
  {
    id: "b_roll",
    label: "空镜",
    rawShot: true,
    userPattern: /(?:空镜|\bb[-\s]?rolls?\b)/iu,
    positiveMatch: /(?:空镜|\bb[-\s]?rolls?\b)/iu,
    contradictoryTitleMatch: /(?:口播|采访|混剪|成片|终版|\b(?:talking[-\s]?head|interview|montage)\b)/iu,
  },
  {
    id: "interview",
    label: "采访",
    rawShot: true,
    userPattern: /(?:采访|\binterviews?\b)/iu,
    positiveMatch: /(?:采访|\binterviews?\b)/iu,
    contradictoryTitleMatch: /(?:空镜|混剪|转场|过场|航拍|成片|终版|\b(?:b[-\s]?roll|montage|aerial|drone)\b)/iu,
  },
  {
    id: "aerial",
    label: "航拍",
    rawShot: true,
    userPattern: /(?:航拍|\b(?:aerial|drone)\b)/iu,
    positiveMatch: /(?:航拍|\b(?:aerial|drone)\b)/iu,
    contradictoryTitleMatch: /(?:口播|采访|特写|混剪|成片|终版|\b(?:talking[-\s]?head|interview|close[-\s]?up|montage)\b)/iu,
  },
  {
    id: "montage",
    label: "混剪",
    rawShot: false,
    userPattern: /(?:混剪|\bmontages?\b)/iu,
    positiveMatch: /(?:混剪|\bmontages?\b)/iu,
    contradictoryTitleMatch: /(?:空镜|口播|采访|花絮|\b(?:b[-\s]?roll|talking[-\s]?head|interview|bts)\b)/iu,
  },
  {
    id: "bts",
    label: "花絮",
    rawShot: true,
    userPattern: /(?:花絮|\b(?:bts|behind[-\s]?the[-\s]?scenes?)\b)/iu,
    positiveMatch: /(?:花絮|\b(?:bts|behind[-\s]?the[-\s]?scenes?)\b)/iu,
    contradictoryTitleMatch: /(?:成片|终版|混剪|\bmontage\b)/iu,
  },
  {
    id: "intro",
    label: "片头",
    rawShot: false,
    userPattern: /(?:片头|\bintros?\b)/iu,
    positiveMatch: /(?:片头|\bintros?\b)/iu,
    contradictoryTitleMatch: /(?:片尾|\boutro\b)/iu,
  },
  {
    id: "outro",
    label: "片尾",
    rawShot: false,
    userPattern: /(?:片尾|\boutros?\b)/iu,
    positiveMatch: /(?:片尾|\boutros?\b)/iu,
    contradictoryTitleMatch: /(?:片头|\bintro\b)/iu,
  },
  {
    id: "closeup",
    label: "特写",
    rawShot: true,
    userPattern: /(?:特写|\bclose[-\s]?ups?\b)/iu,
    positiveMatch: /(?:特写|\bclose[-\s]?ups?\b)/iu,
    contradictoryTitleMatch: /(?:全景|远景|航拍|混剪|成片|终版|\b(?:wide[-\s]?shot|aerial|montage)\b)/iu,
  },
  {
    id: "wide_shot",
    label: "全景",
    rawShot: true,
    userPattern: /(?:全景|远景|\bwide[-\s]?shots?\b)/iu,
    positiveMatch: /(?:全景|远景|\bwide[-\s]?shots?\b)/iu,
    contradictoryTitleMatch: /(?:特写|近景|混剪|成片|终版|\b(?:close[-\s]?up|montage)\b)/iu,
  },
];

interface ComparisonScopeConstraints {
  qualifiers: ContentQualifierDef[];
  shotCodes: string[];
  excludeEditedDrafts: boolean;
}

const QUALIFIER_EXCLUDED_SPAN = /(?:(?:不要|不用|别|勿|排除|去掉|非|不是|保留原?)(?:使用|用|选|要|动)?[^,，。!！?？;；\n]{0,14}|(?:把|将)[^,，。!！?？;；\n]{0,18}?换[成掉为])/gu;
const SHOT_CODE_GLOBAL = /镜号\s*([A-Za-z]\d*|\d+[A-Za-z]?)/giu;

function extractComparisonScopeConstraints(unquotedClauseText: string): ComparisonScopeConstraints {
  const sanitized = unquotedClauseText
    .normalize("NFKC")
    .replace(POST_REUSE_ACTION_TAIL, " ")
    .replace(QUALIFIER_EXCLUDED_SPAN, " ");
  const qualifiers = CONTENT_QUALIFIER_DEFS.filter(def => def.userPattern.test(sanitized));
  const shotCodes = [...new Set(
    [...sanitized.matchAll(SHOT_CODE_GLOBAL)].map(m => `镜号${m[1]!.toLocaleUpperCase()}`),
  )];
  const explicitlyWantsFinished = /(?:混剪|成片|终版|剪辑草稿|成片草稿|\b(?:montage|final\s+cut|rendered)\b)/iu.test(sanitized);
  const explicitlyWantsRaw = qualifiers.some(q => q.rawShot)
    || /(?:原片|拍好的|拍的|实拍|原始片段|备选镜头|备选原片|\braw\b)/iu.test(sanitized);
  return {
    qualifiers,
    shotCodes,
    excludeEditedDrafts: !explicitlyWantsFinished && explicitlyWantsRaw,
  };
}

function mergeComparisonScopeConstraints(
  prev: ComparisonScopeConstraints,
  cur: ComparisonScopeConstraints,
): ComparisonScopeConstraints {
  for (const curQ of cur.qualifiers) {
    if (prev.qualifiers.some(prevQ => prevQ.id !== curQ.id && prevQ.contradictoryTitleMatch.test(curQ.label))) {
      throw new AgentToolError("INVALID_INPUT", `本轮指定的「${curQ.label}」内容范围与上一轮冲突，不能猜测取用。`);
    }
  }
  const byId = new Map<string, ContentQualifierDef>();
  for (const q of prev.qualifiers) byId.set(q.id, q);
  for (const q of cur.qualifiers) byId.set(q.id, q);
  const shotCodes = [...new Set([...prev.shotCodes, ...cur.shotCodes])];
  const wantsFinishedInCur = cur.qualifiers.some(q => q.id === "montage");
  return {
    qualifiers: [...byId.values()],
    shotCodes,
    excludeEditedDrafts: wantsFinishedInCur ? false : (cur.excludeEditedDrafts || prev.excludeEditedDrafts),
  };
}

const FINISHED_CUT_TITLE_CUE = /(?:混剪|成片|终版|\b(?:montage|final\s+cut)\b)/iu;

function matchesScopeConstraints(
  entry: OwnerLibraryIndexedAsset,
  constraints: ComparisonScopeConstraints,
  options: { requireOwnTitleMatch: boolean },
): { ok: true } | { ok: false; reason: string } {
  const ownTitle = entry.asset.title.normalize("NFKC");
  if (constraints.excludeEditedDrafts && (entry.asset.sourceLabel === "本地剪辑草稿" || FINISHED_CUT_TITLE_CUE.test(ownTitle))) {
    return {
      ok: false,
      reason: `候选素材「${entry.asset.title}」属于成片/混剪草稿，不符合本轮点名的原片备选范围，已拒绝引入。`,
    };
  }
  for (const q of constraints.qualifiers) {
    if (q.contradictoryTitleMatch.test(ownTitle)) {
      return {
        ok: false,
        reason: `候选素材「${entry.asset.title}」与本轮明确指定的「${q.label}」内容范围冲突，已拒绝引入。`,
      };
    }
    const haystack = options.requireOwnTitleMatch ? ownTitle : entry.sourceScopeSearch;
    if (!q.positiveMatch.test(haystack)) {
      return {
        ok: false,
        reason: `候选素材「${entry.asset.title}」未体现本轮明确指定的「${q.label}」范围，单纯来源作品唯一不构成整件作品均可取用，已拒绝引入。`,
      };
    }
  }
  for (const shotCode of constraints.shotCodes) {
    const suffix = shotCode.slice(2);
    const boundary = /\d$/u.test(suffix) ? "(?!\\d)" : "(?![a-z])";
    const pattern = new RegExp(`镜号\\s*${suffix}${boundary}`, "iu");
    if (!pattern.test(ownTitle)) {
      return {
        ok: false,
        reason: `候选素材「${entry.asset.title}」不在本轮明确点名的「${shotCode}」选镜范围内，已拒绝引入。`,
      };
    }
  }
  return { ok: true };
}

function groupAssetsByScope(
  entries: readonly OwnerLibraryIndexedAsset[],
  worksByConv: ReadonlyMap<string, string[]>,
): Map<string, OwnerLibraryIndexedAsset[]> {
  const byScope = new Map<string, OwnerLibraryIndexedAsset[]>();
  for (const entry of entries) {
    const key = resolveAssetSourceScopeKey(entry, worksByConv);
    const list = byScope.get(key);
    if (list) list.push(entry);
    else byScope.set(key, [entry]);
  }
  return byScope;
}

function loadOwnerWorksByConversation(db: AgentDatabase, ownerId: string): Map<string, string[]> {
  const rows = stmt(db, "SELECT id, conversation_id FROM works WHERE owner_id = ? ORDER BY rowid ASC")
    .all(ownerId) as Array<{ id: string; conversation_id: string }>;
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const list = map.get(row.conversation_id);
    if (list) list.push(row.id);
    else map.set(row.conversation_id, [row.id]);
  }
  return map;
}

/**
 * 解析资产所属的唯一来源域：
 * - 有 workId 时固定为 work:<workId>；
 * - 旧片无 workId 时：若该源会话恰有唯一 1 件作品，则并入该唯一作品；若该源会话无作品，则严格限定在唯一源会话 conv:<conversationId>；
 *   若该源会话存在多件作品（>=2），则无 workId 记录隔离在 unassigned:<conversationId>，绝不跨作品混淆。
 */
function resolveAssetSourceScopeKey(
  entry: OwnerLibraryIndexedAsset,
  worksByConv: ReadonlyMap<string, string[]>,
): string {
  if (entry.workId) return `work:${entry.workId}`;
  const worksInConv = worksByConv.get(entry.asset.conversationId);
  if (worksInConv && worksInConv.length === 1) return `work:${worksInConv[0]!}`;
  if (worksInConv && worksInConv.length > 1) return `unassigned:${entry.asset.conversationId}`;
  return `conv:${entry.asset.conversationId}`;
}

function collectExcludedEditingArtifactIds(
  msg: MessageRow,
  contextTarget: Readonly<Target> | null | undefined,
  reqTarget: Readonly<Target> | null | undefined,
): Set<string> {
  const excluded = new Set<string>();
  const msgTarget = parseOptionalJsonObject<Target>(msg.target_json, "target_json");
  if (msgTarget?.artifactId) excluded.add(msgTarget.artifactId);
  if (contextTarget?.artifactId) excluded.add(contextTarget.artifactId);
  if (reqTarget?.artifactId) excluded.add(reqTarget.artifactId);
  const uploads = parseOptionalJson<Array<{ source?: { artifactId?: string } }>>(msg.uploads_json, "uploads_json", "array");
  for (const item of uploads ?? []) {
    if (item?.source?.artifactId) excluded.add(item.source.artifactId);
  }
  return excluded;
}

function formatScopeAmbiguityPreview(
  byScope: ReadonlyMap<string, OwnerLibraryIndexedAsset[]>,
): string {
  return [...byScope.values()]
    .slice(0, 5)
    .map((items, idx) => {
      const sample = items[0]!;
      const label = sample.workTitle ?? sample.asset.conversationTitle ?? sample.asset.title;
      return `${idx + 1}.「${label}」（${items.length} 条）`;
    })
    .join("；");
}

const HISTORICAL_LIBRARY_LOOKUP_CUE = /(?:(?:作品库|素材库|库里)[^。!！?？;；\n]{0,24}(?:上次|上回|之前|先前|昨天|昨日|前天|历史|以前)|(?:上次|上回|之前|先前|昨天|昨日|前天|历史|以前)[^。!！?？;；\n]{0,24}(?:作品库|素材库|库里|拍好的|留下的))/u;

function lockSingleSourceScope(params: {
  allAssets: readonly OwnerLibraryIndexedAsset[];
  worksByConv: ReadonlyMap<string, string[]>;
  excludedArtifactIds: ReadonlySet<string>;
  currentConversationId: string;
  isHistoricalLibraryLookup: boolean;
  projectClues: readonly string[];
  mediaConstraint: ComparisonMediaConstraint;
  scopeConstraints: ComparisonScopeConstraints;
  sourceCategory: LibraryAssetSourceCategory | null;
  dateFilter: UserDateFilter;
}): { scopeKey: string; scopeAssets: OwnerLibraryIndexedAsset[] } {
  const {
    allAssets,
    worksByConv,
    excludedArtifactIds,
    currentConversationId,
    isHistoricalLibraryLookup,
    projectClues,
    mediaConstraint,
    scopeConstraints,
    sourceCategory,
    dateFilter,
  } = params;
  if (projectClues.length === 0) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `多候选比选复用必须由用户明确点名具体来源作品/项目词，不能仅凭泛词锁定历史素材；${NATIVE_PICKER_HINT}`,
    );
  }

  const matched = allAssets.filter(entry => {
    if (entry.asset.id.startsWith("art:") && excludedArtifactIds.has(entry.asset.id.slice(4))) return false;
    // 用户在当前修片会话先上传了待修成片（文件名碰巧含项目名，但当前修片作品/会话名本身不匹配项目词），
    // 后续轮次在“作品库”里找“上次/历史”备选时，不应把当前会话的上传待修文件误算为第二个历史来源作品。
    if (
      isHistoricalLibraryLookup
      && entry.asset.conversationId === currentConversationId
      && entry.asset.sourceCategory === "upload"
    ) {
      const containerText = `${entry.workTitle ?? ""} ${entry.asset.conversationTitle ?? ""}`.normalize("NFKC").toLocaleLowerCase();
      const containerCompact = normalizeLibraryTitleKey(containerText);
      const containerMatches = projectClues.every(clue => matchesLibraryProjectScopeQuery(containerText, containerCompact, clue));
      if (!containerMatches) return false;
    }
    if (!matchesMediaConstraint(entry.asset.mediaKind, mediaConstraint)) return false;
    if (sourceCategory && entry.asset.sourceCategory !== sourceCategory) return false;
    if (!entryMatchesDateFilter(entry, dateFilter)) return false;
    return projectClues.every(clue =>
      matchesLibraryProjectScopeQuery(entry.sourceScopeSearch, entry.sourceScopeCompact, clue),
    );
  });

  const byScope = groupAssetsByScope(matched, worksByConv);

  if (byScope.size === 0) {
    throw new AgentToolError(
      "NOT_FOUND",
      `当前账号作品库中没有找到与用户点名项目词匹配的来源作品；${NATIVE_PICKER_HINT}`,
    );
  }

  // 当同一项目主题存在多个同名作品（如展厅空镜 / 混剪成片 / 独立口播原片）时，
  // 依据用户明确点名的体裁/镜号/原片约束精确收窄，避免被中性 video 类别冲掉约束；若仍命中多作品则保持歧义拒绝。
  let effectiveByScope = byScope;
  const hasNarrowingConstraint = scopeConstraints.qualifiers.length > 0
    || scopeConstraints.shotCodes.length > 0
    || scopeConstraints.excludeEditedDrafts;
  if (byScope.size > 1 && hasNarrowingConstraint) {
    const ownTitleNarrowed = groupAssetsByScope(
      matched.filter(entry => matchesScopeConstraints(entry, scopeConstraints, { requireOwnTitleMatch: true }).ok),
      worksByConv,
    );
    if (ownTitleNarrowed.size >= 1) {
      effectiveByScope = ownTitleNarrowed;
    } else {
      const scopeTitleNarrowed = groupAssetsByScope(
        matched.filter(entry => matchesScopeConstraints(entry, scopeConstraints, { requireOwnTitleMatch: false }).ok),
        worksByConv,
      );
      if (scopeTitleNarrowed.size >= 1) {
        effectiveByScope = scopeTitleNarrowed;
      }
    }
  }

  if (effectiveByScope.size > 1) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `按用户点名项目词在作品库中命中多件不同来源作品（共 ${effectiveByScope.size} 处），存在跨作品歧义，不能猜测复用：${formatScopeAmbiguityPreview(effectiveByScope)}。${NATIVE_PICKER_HINT}`,
    );
  }

  const [scopeKey, scopeAssets] = [...effectiveByScope.entries()][0]!;
  return { scopeKey, scopeAssets };
}

type BackRefCandidateSpec =
  | { kind: "none" }
  | { kind: "invalid"; reason: string }
  | { kind: "matched"; expectedCount: number };

const ZH_COUNT_DIGITS: Record<string, number> = {
  "一": 1, "二": 2, "两": 2, "俩": 2, "三": 3, "四": 4,
  "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
};

function parseExplicitMultiCount(raw: string): number | null {
  if (/^\d+$/u.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 2 ? parsed : null;
  }
  if (raw in ZH_COUNT_DIGITS) {
    const digit = ZH_COUNT_DIGITS[raw]!;
    return digit >= 2 ? digit : null;
  }
  if (raw.includes("十")) {
    const parts = raw.split("十");
    if (parts.length !== 2) return null;
    const tens = parts[0] ? ZH_COUNT_DIGITS[parts[0]] : 1;
    const ones = parts[1] ? ZH_COUNT_DIGITS[parts[1]] : 0;
    if (tens === undefined || ones === undefined) return null;
    const total = tens * 10 + ones;
    return total >= 2 ? total : null;
  }
  return null;
}

const BACK_REF_EXPLICIT_COUNT_GLOBAL = new RegExp(
  String.raw`(?:你|您)?(?:刚|刚刚|刚才|上轮|上一轮|前面|上面)(?:帮我)?(?:找到|查到|搜到|列出|列出来|找出来|查出来|提到|给出|发来|返回|找|查)的?(?:这|那)?\s*(${EXPLICIT_MULTI_COUNT_SRC})\s*(?:条|段|个|份|支|镜|版)`,
  "gu",
);
const BACK_REF_VAGUE_MULTI_CUE = /(?:你|您)?(?:刚|刚刚|刚才|上轮|上一轮|前面|上面)(?:帮我)?(?:找到|查到|搜到|列出|列出来|找出来|查出来|提到|给出|发来|返回|找|查)的?(?:这|那)?\s*(?:这些|那些|这几[条段个份支]?|那几[条段个份支]?|几[条段个份支]|多[条段个份支]|(?:两三|三四|四五|三五|五六|七八|一两|一二|二三|\d+\s*[-~～到至]\s*\d+)\s*[条段个份支镜版]|所有|全部|全都|都(?:可以|能)(?:直接)?(?:取用|复用|导入|引入|拿来))/u;

function extractBackReferenceCandidateCount(unquotedText: string): BackRefCandidateSpec {
  const normalized = unquotedText.normalize("NFKC");
  const counts = new Set<number>();
  for (const match of normalized.matchAll(BACK_REF_EXPLICIT_COUNT_GLOBAL)) {
    const rawNum = match[1]!;
    const parsed = parseExplicitMultiCount(rawNum);
    if (parsed === null) {
      return {
        kind: "invalid",
        reason: `回指上轮候选批量取用必须明确大于等于 2 的确切条数（当前为「${rawNum}」）；${NATIVE_PICKER_HINT}`,
      };
    }
    counts.add(parsed);
  }
  if (counts.size > 1) {
    return {
      kind: "invalid",
      reason: `本轮同时回指了多个不同的候选条数，存在歧义，不能猜测取用；${NATIVE_PICKER_HINT}`,
    };
  }
  if (counts.size === 1) {
    return { kind: "matched", expectedCount: [...counts][0]! };
  }
  if (BACK_REF_VAGUE_MULTI_CUE.test(normalized)) {
    return {
      kind: "invalid",
      reason: `回指上轮候选批量取用必须明确具体条数，不能仅用“这些/几条/全部”模糊放行；${NATIVE_PICKER_HINT}`,
    };
  }
  return { kind: "none" };
}

function resolveImmediatelyPreviousTurn(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  currentUserMsg: MessageRow,
): { prevAssistantMsg: MessageRow; prevUserMsgs: MessageRow[]; prevReqTarget: Target | null } {
  const priorRows = stmt(db, `
    SELECT *
    FROM messages
    WHERE owner_id = ?
      AND conversation_id = ?
      AND created_seq < ?
      AND role IN ('user', 'assistant')
      AND kind <> 'notice'
    ORDER BY created_seq DESC
    LIMIT 8
  `).all(ownerId, conversationId, currentUserMsg.created_seq) as MessageRow[];

  const prevAssistantMsg = priorRows[0];
  if (!prevAssistantMsg || prevAssistantMsg.role !== "assistant" || prevAssistantMsg.state !== "completed") {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      `当前会话缺少紧邻的已完成上轮检索回复，不能凭无上文或串话回指取用素材；${NATIVE_PICKER_HINT}`,
    );
  }

  let prevUserMsgs: MessageRow[] = [];
  let prevReqTarget: Target | null = null;
  if (prevAssistantMsg.request_id) {
    const prevReq = getRequestRow(db, ownerId, prevAssistantMsg.request_id);
    if (!prevReq || prevReq.conversation_id !== conversationId || prevReq.state !== "completed") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `上一轮请求未完整完成或归属不一致，不能沿用上轮候选；${NATIVE_PICKER_HINT}`,
      );
    }
    prevReqTarget = parseOptionalJsonObject<Target>(prevReq.target_json, "上轮请求 target_json");
    // 收集与该已完成助手回复同一请求、且紧邻其前无其他助手消息插入的全部真实用户消息（含同轮 steer）。
    for (let i = 1; i < priorRows.length; i++) {
      const row = priorRows[i]!;
      if (row.role === "assistant") break;
      if (row.request_id !== prevAssistantMsg.request_id) break;
      prevUserMsgs.push(row);
    }
    prevUserMsgs.reverse();
    if (!prevUserMsgs.some(m => m.id === prevReq.message_id)) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `上一轮助手回复与真实用户委托不连续，存在串话风险，已中止取用；${NATIVE_PICKER_HINT}`,
      );
    }
  } else {
    // 兼容无 request_id 的单测夹具，但仍严格要求紧邻助手消息之前必须存在同会话真实用户消息，绝不放行无上文孤立助手消息。
    const immediateUser = priorRows[1];
    if (!immediateUser || immediateUser.role !== "user") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `上一轮助手回复缺少对应的真实用户委托消息，不能凭空按助手回复标题取用素材；${NATIVE_PICKER_HINT}`,
      );
    }
    prevUserMsgs = [immediateUser];
  }

  return { prevAssistantMsg, prevUserMsgs, prevReqTarget };
}

function resolveMessageExplicitWorkId(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  msg: MessageRow,
  reqTarget: Target | null,
): string | null {
  const feedback = parseOptionalJsonObject<FeedbackNote>(msg.feedback_json, "上轮 feedback_json");
  const msgTarget = parseOptionalJsonObject<Target>(msg.target_json, "上轮 target_json");
  const reviewContext = parseOptionalJsonObject<ReviewContext>(msg.review_context_json, "上轮 review_context_json");
  return feedback?.workId
    ?? workIdFromTarget(db, ownerId, conversationId, msgTarget)
    ?? workIdFromTarget(db, ownerId, conversationId, reqTarget)
    ?? reviewContext?.workId
    ?? null;
}

const ASSISTANT_TITLE_SPAN_GLOBAL = /\*\*《([^《》\r\n]+)》\*\*|\*\*「([^「」\r\n]+)」\*\*|\*\*“([^“”\r\n]+)”\*\*|《([^《》\r\n]+)》|「([^「」\r\n]+)」|“([^“”\r\n]+)”|\*\*([^*\r\n]+)\*\*/gu;
const ASSISTANT_LIST_LINE_PREFIX = /^\s*(?:[-*•·]|\d+[.、)）]|[（(]\d+[)）])\s*/u;
const ASSISTANT_UI_NAV_LABEL = /^(?:作品库\s*(?:→|->|>|\/)\s*素材|作品库|素材库|素材)$/u;
const ASSISTANT_CONTAINER_PREFIX = /(?:作品|项目|会话|来源)(?:库)?\s*$/u;
const TRAILING_VERSION_PAREN = /\s*\((v\d+|第\s*\d+\s*版|尝试\s*#?\s*\d+)\)\s*$/iu;
const ENUM_JOIN_SEPARATOR = /^\s*(?:[、,，]|和|与|及|以及|还有)\s*$/u;

function resolveAssistantListedAssets(params: {
  assistantText: string;
  expectedCount: number;
  allAssets: readonly OwnerLibraryIndexedAsset[];
  worksByConv: ReadonlyMap<string, string[]>;
  lockedScopeKey: string;
  lockedScopeAssets: readonly OwnerLibraryIndexedAsset[];
}): OwnerLibraryIndexedAsset[] {
  const { assistantText, expectedCount, allAssets, worksByConv, lockedScopeKey, lockedScopeAssets } = params;
  const assetsByTitleKey = new Map<string, OwnerLibraryIndexedAsset[]>();
  for (const entry of allAssets) {
    if (!entry.titleKey) continue;
    const list = assetsByTitleKey.get(entry.titleKey);
    if (list) list.push(entry);
    else assetsByTitleKey.set(entry.titleKey, [entry]);
  }

  const lockedScopeTitleKeys = new Set<string>();
  for (const entry of lockedScopeAssets) {
    if (entry.workTitle) lockedScopeTitleKeys.add(normalizeLibraryTitleKey(entry.workTitle));
    if (entry.asset.conversationTitle) lockedScopeTitleKeys.add(normalizeLibraryTitleKey(entry.asset.conversationTitle));
  }

  const lookupHits = (rawTitle: string): { titleKey: string; hits: OwnerLibraryIndexedAsset[] } => {
    const fullKey = normalizeLibraryTitleKey(rawTitle);
    const exactHits = fullKey ? assetsByTitleKey.get(fullKey) : undefined;
    if (exactHits && exactHits.length > 0) return { titleKey: fullKey, hits: exactHits };
    const stripped = rawTitle.replace(TRAILING_VERSION_PAREN, "").trim();
    if (stripped && stripped !== rawTitle) {
      const baseKey = normalizeLibraryTitleKey(stripped);
      const baseHits = baseKey ? assetsByTitleKey.get(baseKey) : undefined;
      if (baseHits && baseHits.length > 0) return { titleKey: baseKey, hits: baseHits };
    }
    return { titleKey: fullKey, hits: [] };
  };

  interface ParsedMention {
    rawTitle: string;
    titleKey: string;
    hits: OwnerLibraryIndexedAsset[];
    delimiter: "book" | "corner" | "quote" | "bold";
    isStrictCandidate: boolean;
    start: number;
    end: number;
  }

  const allMentions: ParsedMention[] = [];
  const unresolvedStrict: string[] = [];

  for (const rawLine of assistantText.split(/\r?\n/u)) {
    const line = rawLine.normalize("NFKC");
    if (!line.trim()) continue;
    const isListLine = ASSISTANT_LIST_LINE_PREFIX.test(line);
    const lineMentions: ParsedMention[] = [];
    let listPrimarySeen = false;

    for (const match of line.matchAll(ASSISTANT_TITLE_SPAN_GLOBAL)) {
      const start = match.index ?? 0;
      const end = start + match[0]!.length;
      let delimiter: ParsedMention["delimiter"];
      let inner: string;
      if (match[1] !== undefined) { delimiter = "book"; inner = match[1]; }
      else if (match[2] !== undefined) { delimiter = "corner"; inner = match[2]; }
      else if (match[3] !== undefined) { delimiter = "quote"; inner = match[3]; }
      else if (match[4] !== undefined) { delimiter = "book"; inner = match[4]; }
      else if (match[5] !== undefined) { delimiter = "corner"; inner = match[5]; }
      else if (match[6] !== undefined) { delimiter = "quote"; inner = match[6]; }
      else { delimiter = "bold"; inner = match[7] ?? ""; }

      const rawTitle = inner.replace(/^\*\*|\*\*$/gu, "").trim();
      if (!rawTitle || PURE_VERSION_SPAN.test(rawTitle) || ASSISTANT_UI_NAV_LABEL.test(rawTitle)) continue;

      const { titleKey, hits } = lookupHits(rawTitle);
      if (!titleKey) continue;

      const prefixBefore = line.slice(0, start);
      const suffixAfter = line.slice(end);
      // 跳过粗体键值小节头（如 **候选1**：、**说明**：），但若它本身精确命中真实素材标题则不跳过。
      if (delimiter === "bold" && hits.length === 0 && /^\s*:/u.test(suffixAfter)) continue;
      // 跳过明确标注为来源作品/会话容器的名称引用（如“在作品「XX」下找到 2 条”）。
      if (lockedScopeTitleKeys.has(titleKey) && (hits.length === 0 || ASSISTANT_CONTAINER_PREFIX.test(prefixBefore))) {
        continue;
      }

      const isPrimaryInList = isListLine && !listPrimarySeen;
      if (isPrimaryInList) listPrimarySeen = true;

      lineMentions.push({
        rawTitle,
        titleKey,
        hits,
        delimiter,
        isStrictCandidate: delimiter === "book" || isPrimaryInList,
        start,
        end,
      });
    }

    // 若列表行本身已明确命中真实素材标题（如“1. **候选1** — 《真实标题》”），不把行首短编号粗体误判成缺失候选；
    // 但整行无任何真实命中时（如“3. **编造标题**”），仍严格作为未解析候选拒绝，绝不静默缩水。
    if (isListLine && lineMentions.some(item => item.hits.length > 0)) {
      for (const item of lineMentions) {
        if (item.hits.length === 0 && item.delimiter !== "book") {
          item.isStrictCandidate = false;
        }
      }
    }

    // 检查同行以并列连词相连的同种定界符（如「真实A」、「真实B」和「编造C」）：同组内一旦有命中项，同组 0 命中项也必须报未解析，防静默缩水。
    let groupStart = 0;
    while (groupStart < lineMentions.length) {
      let groupEnd = groupStart;
      while (groupEnd + 1 < lineMentions.length) {
        const cur = lineMentions[groupEnd]!;
        const next = lineMentions[groupEnd + 1]!;
        const between = line.slice(cur.end, next.start);
        if (cur.delimiter === next.delimiter && ENUM_JOIN_SEPARATOR.test(between)) {
          groupEnd += 1;
        } else {
          break;
        }
      }
      if (groupEnd > groupStart) {
        const group = lineMentions.slice(groupStart, groupEnd + 1);
        if (group.some(item => item.hits.length > 0)) {
          for (const item of group) item.isStrictCandidate = true;
        }
      }
      groupStart = groupEnd + 1;
    }

    for (const mention of lineMentions) {
      if (mention.hits.length === 0) {
        if (mention.isStrictCandidate) unresolvedStrict.push(mention.rawTitle);
        continue;
      }
      allMentions.push(mention);
    }
  }

  if (unresolvedStrict.length > 0) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `上轮助手列出的候选标题「${unresolvedStrict[0]}」在当前账号作品库中未精确匹配到真实素材，不能猜测或按缩水集合取用；${NATIVE_PICKER_HINT}`,
    );
  }

  const deduped = new Map<string, OwnerLibraryIndexedAsset>();
  for (const mention of allMentions) {
    if (mention.hits.length > 1) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `上轮列出的候选标题「${mention.rawTitle}」在作品库全集中命中多条同名素材（共 ${mention.hits.length} 条），存在单选歧义，不能猜测取用：${formatAmbiguityPreview(mention.hits)}。${NATIVE_PICKER_HINT}`,
      );
    }
    const sole = mention.hits[0]!;
    deduped.set(sole.asset.id, sole);
  }

  const resolvedAssets = [...deduped.values()];
  if (resolvedAssets.length !== expectedCount) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `上轮助手回复中在作品库全集精确核实到的唯一候选为 ${resolvedAssets.length} 条，与本轮用户指定的 ${expectedCount} 条不符，不能放行；${NATIVE_PICKER_HINT}`,
    );
  }

  for (const entry of resolvedAssets) {
    const scopeKey = resolveAssetSourceScopeKey(entry, worksByConv);
    if (scopeKey !== lockedScopeKey) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `上轮助手列出的候选「${entry.asset.title}」不属于上轮真实委托锁定的同一来源作品，禁止跨作品混选引入；${NATIVE_PICKER_HINT}`,
      );
    }
  }

  return resolvedAssets;
}

function assertComparisonCandidateMatchesConstraints(params: {
  targetEntry: OwnerLibraryIndexedAsset;
  excludedArtifactIds: ReadonlySet<string>;
  mediaConstraint: ComparisonMediaConstraint;
  scopeConstraints: ComparisonScopeConstraints;
  requireOwnTitleMatch: boolean;
  sourceCategory: LibraryAssetSourceCategory | null;
  dateFilter: UserDateFilter;
  hasFilter: boolean;
  now: string;
  input: LocalLibraryReuseInput;
}): void {
  const {
    targetEntry,
    excludedArtifactIds,
    mediaConstraint,
    scopeConstraints,
    requireOwnTitleMatch,
    sourceCategory,
    dateFilter,
    hasFilter,
    now,
    input,
  } = params;
  if (targetEntry.asset.id.startsWith("art:") && excludedArtifactIds.has(targetEntry.asset.id.slice(4))) {
    throw new AgentToolError("INVALID_INPUT", "不能把当前正在编辑的目标附件本身当作历史候选重复引入。");
  }
  if (!matchesMediaConstraint(targetEntry.asset.mediaKind, mediaConstraint)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", `候选素材「${targetEntry.asset.title}」的媒体类型与用户要求不一致，已拒绝引入。`);
  }
  const scopeMatch = matchesScopeConstraints(targetEntry, scopeConstraints, { requireOwnTitleMatch });
  if (!scopeMatch.ok) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", scopeMatch.reason);
  }
  if (sourceCategory && targetEntry.asset.sourceCategory !== sourceCategory) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", `候选素材「${targetEntry.asset.title}」的来源分类与用户要求不一致，已拒绝引入。`);
  }
  if (!entryMatchesDateFilter(targetEntry, dateFilter)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", `候选素材「${targetEntry.asset.title}」不在用户指定的时间范围内，已拒绝引入。`);
  }
  if (hasFilter && !matchesModelFilter(targetEntry, now, input)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", `模型传入的检索条件与所选候选「${targetEntry.asset.title}」不一致，禁止跨素材替换。`);
  }
}

function resolveVersionForTargetAsset(params: {
  resolvedEntry: OwnerLibraryIndexedAsset;
  userVersionCue: UserVersionCue;
  input: LocalLibraryReuseInput;
  requireExplicitRefMatch: boolean;
}): OwnerLibraryIndexedAsset["asset"]["versions"][number] {
  const { resolvedEntry, userVersionCue, input, requireExplicitRefMatch } = params;
  const resolvedAsset = resolvedEntry.asset;
  if (userVersionCue.status === "ambiguous") {
    throw new AgentToolError(
      "INVALID_INPUT",
      `用户消息同时提到多个版本，存在歧义，不能猜测复用；${NATIVE_PICKER_HINT}`,
    );
  }

  const normalizedInputVersion = input.versionLabel?.trim() ? normalizeVersionLabel(input.versionLabel) : null;
  let pickedVersion = resolvedAsset.latestVersion;

  if (userVersionCue.status === "explicit") {
    if (normalizedInputVersion && normalizedInputVersion !== userVersionCue.value) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `用户已明确指定版本「${userVersionCue.value}」，不能由输入参数 versionLabel「${input.versionLabel}」覆盖。`,
      );
    }
    if (userVersionCue.value === "latest") {
      pickedVersion = resolvedAsset.latestVersion;
    } else {
      const matched = resolvedAsset.versions.find(v => normalizeVersionLabel(v.versionLabel) === userVersionCue.value);
      if (!matched) {
        throw new AgentToolError("NOT_FOUND", `素材「${resolvedAsset.title}」没有找到用户指定的版本「${userVersionCue.value}」。`);
      }
      pickedVersion = matched;
    }
    if (input.ref && !refsEqual(input.ref, pickedVersion.ref)) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `传入的素材引用版本与用户明确指定的版本「${userVersionCue.value}」不一致，禁止覆盖用户版本。`,
      );
    }
  } else {
    // 用户未指明具体版本：多版本资产一律要求用户明确确认，禁止模型用 versionLabel="latest" 或 ref 越权代选。
    if (resolvedAsset.versions.length > 1) {
      const labels = resolvedAsset.versions.slice(0, 6).map(v => v.versionLabel).join(" / ");
      throw new AgentToolError(
        "INVALID_INPUT",
        `素材「${resolvedAsset.title}」存在多个版本（${labels}），用户未指明具体版本或“最新版”，不能由模型参数代选；${NATIVE_PICKER_HINT}`,
      );
    }
    if (
      normalizedInputVersion
      && normalizedInputVersion !== "latest"
      && normalizedInputVersion !== normalizeVersionLabel(pickedVersion.versionLabel)
    ) {
      throw new AgentToolError("NOT_FOUND", `素材「${resolvedAsset.title}」没有找到指定版本「${input.versionLabel}」。`);
    }
    if (input.ref && !refsEqual(input.ref, pickedVersion.ref)) {
      throw new AgentToolError("INVALID_INPUT", "传入的素材引用与当前唯一版本不一致。");
    }
  }

  if (requireExplicitRefMatch && (!input.ref || !refsEqual(input.ref, pickedVersion.ref))) {
    throw new AgentToolError("INVALID_INPUT", "多候选比选本地引入必须传入与唯一版本精确匹配的素材引用（ref）。");
  }
  return pickedVersion;
}

interface ResolvedReuseTarget {
  resolvedEntry: OwnerLibraryIndexedAsset;
  pickedVersion: OwnerLibraryIndexedAsset["asset"]["versions"][number];
}

function resolveBackRefComparisonCandidate(params: {
  db: AgentDatabase;
  context: RequestContext;
  sourceMsg: MessageRow;
  currentReqTarget: Target | null;
  effectiveWorkId: string | null;
  authCheck: LibraryReuseAuthorizationCheck;
  allAssets: readonly OwnerLibraryIndexedAsset[];
  expectedCount: number;
  reuseSentenceText: string;
  unquotedReuseSentence: string;
  fullUnquotedCurrent: string;
  now: string;
  hasFilter: boolean;
  input: LocalLibraryReuseInput;
}): ResolvedReuseTarget {
  const {
    db, context, sourceMsg, currentReqTarget, effectiveWorkId, authCheck, allAssets,
    expectedCount, reuseSentenceText, unquotedReuseSentence, fullUnquotedCurrent, now, hasFilter, input,
  } = params;
  if (!input.ref) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `回指上轮候选逐项取用必须传入经 list_library_assets 核实的确切素材引用（ref），不能仅凭 query 或助手标题导入；${NATIVE_PICKER_HINT}`,
    );
  }
  const userDateFilter = extractUserDateFilter(reuseSentenceText, now);
  if (userDateFilter.kind === "ambiguous") {
    throw new AgentToolError("INVALID_INPUT", `本轮消息同时包含多个日期范围，存在歧义，不能猜测复用；${NATIVE_PICKER_HINT}`);
  }
  const userSourceCategory = extractUserSourceCategory(unquotedReuseSentence);
  const worksByConv = loadOwnerWorksByConversation(db, context.actorId);
  const { prevAssistantMsg, prevUserMsgs, prevReqTarget } = resolveImmediatelyPreviousTurn(
    db,
    context.actorId,
    context.conversationId,
    sourceMsg,
  );

  const excludedArtifactIds = collectExcludedEditingArtifactIds(sourceMsg, context.target, currentReqTarget);
  let prevExplicitWorkId: string | null = null;
  for (const prevMsg of prevUserMsgs) {
    const wId = resolveMessageExplicitWorkId(db, context.actorId, context.conversationId, prevMsg, prevReqTarget);
    if (wId) {
      if (prevExplicitWorkId && prevExplicitWorkId !== wId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "上一轮消息跨越了多件不同作品，不能沿用上轮候选。");
      }
      prevExplicitWorkId = wId;
    }
    for (const artId of collectExcludedEditingArtifactIds(prevMsg, null, prevReqTarget)) {
      excludedArtifactIds.add(artId);
    }
    const prevCleaned = stripQuoted(prevMsg.text);
    if (BULK_ACCOUNT_IMPORT_CUE.test(prevCleaned)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "上一轮请求属于批量复制全账号历史素材，禁止沿用放行。");
    }
    if (EXPLICIT_FORBID_REUSE_CUE.test(prevCleaned)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "上一轮用户明确禁止复用历史素材，不能通过次轮模糊回指绕过否定约束。");
    }
  }
  if (prevExplicitWorkId && effectiveWorkId && prevExplicitWorkId !== effectiveWorkId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "上一轮检索针对的是另一件作品，禁止跨作品沿用上轮候选。");
  }

  const combinedPrevText = prevUserMsgs.map(m => m.text).join("\n");
  const combinedPrevUnquoted = stripQuoted(combinedPrevText);
  const effectivePrevText = stripCurrentTurnRetentionClauses(combinedPrevText);
  const effectivePrevUnquoted = effectivePrevText === combinedPrevText ? combinedPrevUnquoted : stripQuoted(effectivePrevText);
  const prevLookupSentences = extractMatchingSentences(effectivePrevText, LOOKUP_OR_REUSE_INTENT_CUE);
  const prevLookupUnquoted = stripQuoted(prevLookupSentences);
  if (!LOOKUP_OR_REUSE_INTENT_CUE.test(effectivePrevUnquoted)) {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      `上一轮真实用户消息并非作品库检索或复用委托，不能凭助手回复中的标题直接取用；${NATIVE_PICKER_HINT}`,
    );
  }
  const hasOnlyReportedPrevIntent = (text: string): boolean => {
    const parts = text
      .split(/(?<=[。!！?？;；\n])/u)
      .map(s => s.trim())
      .filter(s => s && LOOKUP_OR_REUSE_INTENT_CUE.test(s));
    return parts.length > 0 && parts.every(part => THIRD_PARTY_REPORTED_CUE.test(part));
  };
  if (hasOnlyReportedPrevIntent(combinedPrevUnquoted) || (effectivePrevUnquoted !== combinedPrevUnquoted && hasOnlyReportedPrevIntent(effectivePrevUnquoted))) {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      `上一轮仅属于第三方转述而非用户本人委托检索，不能据此取用作品库候选；${NATIVE_PICKER_HINT}`,
    );
  }

  const prevDateFilter = extractUserDateFilter(prevLookupSentences, now);
  if (prevDateFilter.kind === "ambiguous") {
    throw new AgentToolError("INVALID_INPUT", `上一轮用户消息包含多个冲突日期范围，存在歧义，不能沿用；${NATIVE_PICKER_HINT}`);
  }
  if (
    userDateFilter.kind !== "none"
    && prevDateFilter.kind !== "none"
    && (userDateFilter.kind !== prevDateFilter.kind
      || (userDateFilter.kind === "exact_date" && prevDateFilter.kind === "exact_date" && userDateFilter.date !== prevDateFilter.date)
      || (userDateFilter.kind === "range" && prevDateFilter.kind === "range" && userDateFilter.dateRange !== prevDateFilter.dateRange))
  ) {
    throw new AgentToolError("INVALID_INPUT", `本轮日期约束与上一轮冲突，不能猜测取用；${NATIVE_PICKER_HINT}`);
  }
  const mergedDateFilter = userDateFilter.kind !== "none" ? userDateFilter : prevDateFilter;

  const prevSourceCategory = extractUserSourceCategory(prevLookupUnquoted);
  if (userSourceCategory && prevSourceCategory && userSourceCategory !== prevSourceCategory) {
    throw new AgentToolError("INVALID_INPUT", "本轮来源分类约束与上一轮冲突，不能猜测取用。");
  }
  const mergedSourceCategory = userSourceCategory ?? prevSourceCategory;

  const curMediaConstraint = inferComparisonMediaConstraint(unquotedReuseSentence, fullUnquotedCurrent);
  const prevMediaConstraint = inferComparisonMediaConstraint(prevLookupUnquoted, combinedPrevUnquoted);
  if (
    curMediaConstraint.requiredKind
    && prevMediaConstraint.requiredKind
    && curMediaConstraint.requiredKind !== prevMediaConstraint.requiredKind
  ) {
    throw new AgentToolError("INVALID_INPUT", "本轮媒体类型约束与上一轮冲突，不能猜测取用。");
  }
  const mergedMediaConstraint: ComparisonMediaConstraint = {
    requiredKind: curMediaConstraint.requiredKind ?? prevMediaConstraint.requiredKind,
    excludeImage: curMediaConstraint.excludeImage || prevMediaConstraint.excludeImage,
  };

  const prevVersionCue = extractUserVersionCue(combinedPrevText);
  if (prevVersionCue.status === "ambiguous" || authCheck.explicitVersionCue.status === "ambiguous") {
    throw new AgentToolError("INVALID_INPUT", `当前或上一轮消息同时提到多个版本，存在歧义，不能猜测取用；${NATIVE_PICKER_HINT}`);
  }
  if (
    authCheck.explicitVersionCue.status === "explicit"
    && prevVersionCue.status === "explicit"
    && authCheck.explicitVersionCue.value !== prevVersionCue.value
  ) {
    throw new AgentToolError("INVALID_INPUT", "本轮指定的版本与上一轮冲突，不能猜测取用。");
  }
  const mergedVersionCue: UserVersionCue = authCheck.explicitVersionCue.status === "explicit"
    ? authCheck.explicitVersionCue
    : prevVersionCue;

  const curScopeConstraints = extractComparisonScopeConstraints(unquotedReuseSentence);
  const prevScopeConstraints = extractComparisonScopeConstraints(prevLookupUnquoted);
  const mergedScopeConstraints = mergeComparisonScopeConstraints(prevScopeConstraints, curScopeConstraints);

  const { scopeKey: prevLockedScopeKey, scopeAssets: prevScopeAssets } = lockSingleSourceScope({
    allAssets,
    worksByConv,
    excludedArtifactIds,
    currentConversationId: context.conversationId,
    isHistoricalLibraryLookup: HISTORICAL_LIBRARY_LOOKUP_CUE.test(combinedPrevUnquoted),
    projectClues: extractProjectScopeClues(prevLookupSentences),
    mediaConstraint: mergedMediaConstraint,
    scopeConstraints: mergedScopeConstraints,
    sourceCategory: mergedSourceCategory,
    dateFilter: mergedDateFilter,
  });

  const allowedAssets = resolveAssistantListedAssets({
    assistantText: prevAssistantMsg.text,
    expectedCount,
    allAssets,
    worksByConv,
    lockedScopeKey: prevLockedScopeKey,
    lockedScopeAssets: prevScopeAssets,
  });

  const targetEntry = allowedAssets.find(entry => entry.asset.versions.some(v => refsEqual(v.ref, input.ref!)));
  if (!targetEntry) {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      `传入的素材引用不在上一轮助手确切列出的 ${expectedCount} 条同源候选集合内，禁止越权引入其他条目；${NATIVE_PICKER_HINT}`,
    );
  }
  assertComparisonCandidateMatchesConstraints({
    targetEntry,
    excludedArtifactIds,
    mediaConstraint: mergedMediaConstraint,
    scopeConstraints: mergedScopeConstraints,
    requireOwnTitleMatch: false,
    sourceCategory: mergedSourceCategory,
    dateFilter: mergedDateFilter,
    hasFilter,
    now,
    input,
  });

  return {
    resolvedEntry: targetEntry,
    pickedVersion: resolveVersionForTargetAsset({
      resolvedEntry: targetEntry,
      userVersionCue: mergedVersionCue,
      input,
      requireExplicitRefMatch: true,
    }),
  };
}

function resolveFirstTurnComparisonCandidate(params: {
  db: AgentDatabase;
  context: RequestContext;
  sourceMsg: MessageRow;
  currentReqTarget: Target | null;
  authCheck: LibraryReuseAuthorizationCheck;
  allAssets: readonly OwnerLibraryIndexedAsset[];
  reuseSentenceText: string;
  unquotedReuseSentence: string;
  fullUnquotedCurrent: string;
  now: string;
  hasFilter: boolean;
  input: LocalLibraryReuseInput;
}): ResolvedReuseTarget {
  const {
    db, context, sourceMsg, currentReqTarget, authCheck, allAssets,
    reuseSentenceText, unquotedReuseSentence, fullUnquotedCurrent, now, hasFilter, input,
  } = params;
  if (!input.ref) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `多候选比选复用必须先通过 list_library_assets 查出同源候选并逐条传入确切素材引用（ref），不能仅凭 query 模糊导入；${NATIVE_PICKER_HINT}`,
    );
  }
  const userDateFilter = extractUserDateFilter(reuseSentenceText, now);
  if (userDateFilter.kind === "ambiguous") {
    throw new AgentToolError("INVALID_INPUT", `本轮消息同时包含多个日期范围，存在歧义，不能猜测复用；${NATIVE_PICKER_HINT}`);
  }
  const userSourceCategory = extractUserSourceCategory(unquotedReuseSentence);
  const worksByConv = loadOwnerWorksByConversation(db, context.actorId);
  const excludedArtifactIds = collectExcludedEditingArtifactIds(sourceMsg, context.target, currentReqTarget);
  const mediaConstraint = inferComparisonMediaConstraint(unquotedReuseSentence, fullUnquotedCurrent);
  const scopeConstraints = extractComparisonScopeConstraints(unquotedReuseSentence);
  // 首轮仅靠唯一来源作品名不足以授权引入整件作品内全部素材，必须具备明确的选镜/内容/媒体/来源或日期范围之一。
  const hasExplicitCandidateScope = Boolean(
    mediaConstraint.requiredKind
    || scopeConstraints.qualifiers.length > 0
    || scopeConstraints.shotCodes.length > 0
    || userSourceCategory
    || userDateFilter.kind !== "none",
  );
  if (!hasExplicitCandidateScope) {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      `首轮多候选复用仅锁定来源作品不足以授权导入整件作品的全部素材，请先明确所需的媒体类型或选镜内容范围（如口播/空镜/镜号），或先检索列出候选由用户确认后再取用；${NATIVE_PICKER_HINT}`,
    );
  }
  const { scopeKey: lockedScopeKey } = lockSingleSourceScope({
    allAssets,
    worksByConv,
    excludedArtifactIds,
    currentConversationId: context.conversationId,
    isHistoricalLibraryLookup: HISTORICAL_LIBRARY_LOOKUP_CUE.test(fullUnquotedCurrent),
    projectClues: extractProjectScopeClues(reuseSentenceText),
    mediaConstraint,
    scopeConstraints,
    sourceCategory: userSourceCategory,
    dateFilter: userDateFilter,
  });

  const targetEntry = allAssets.find(entry => entry.asset.versions.some(v => refsEqual(v.ref, input.ref!)));
  if (!targetEntry) {
    throw new AgentToolError("NOT_FOUND", `没有找到与传入引用对应的可用作品库素材；${NATIVE_PICKER_HINT}`);
  }
  if (resolveAssetSourceScopeKey(targetEntry, worksByConv) !== lockedScopeKey) {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      `模型传入的素材引用「${targetEntry.asset.title}」不属于本轮用户点名锁定的同一来源作品，禁止跨作品引入。`,
    );
  }
  assertComparisonCandidateMatchesConstraints({
    targetEntry,
    excludedArtifactIds,
    mediaConstraint,
    scopeConstraints,
    requireOwnTitleMatch: true,
    sourceCategory: userSourceCategory,
    dateFilter: userDateFilter,
    hasFilter,
    now,
    input,
  });

  return {
    resolvedEntry: targetEntry,
    pickedVersion: resolveVersionForTargetAsset({
      resolvedEntry: targetEntry,
      userVersionCue: authCheck.explicitVersionCue,
      input,
      requireExplicitRefMatch: true,
    }),
  };
}

/**
 * 在授权清晰、按本轮用户明确线索全集唯一命中的前提下，将同一账号的历史授权素材按本地 library_import 修订引入当前会话
 * （或直接返回同会话既有修订）。
 * - 事务级并发幂等（SQLite `.immediate()`）：同一会话/作品对同一 blob 的重复调用直接复用已有 library_import 修订。
 * - 绝不信任模型提供的 query/ref/versionLabel 越过用户线索；任何歧义、跨素材替换或版本覆盖一律拒绝并给出原生选材提示。
 */
export function importLibraryAssetLocally(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  clock: AgentClock,
  context: RequestContext,
  input: LocalLibraryReuseInput,
  options?: LocalLibraryReuseOptions,
): LocalLibraryReuseResult {
  // 1) 硬拦截自动接续回合（严禁绕开 continuation 白名单）。
  if (requireLiveContinuation(db, context.requestId)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续阶段禁止跨会话导入或引入新的作品库素材，仅能使用本委托冻结的允许清单。");
  }

  // 2) 优先校验模型显式传入 ref 的所有权与物理存在（跨账号/已清理/嵌套 library_import 立即拒绝，不泄露任何存在性线索）。
  if (input.ref) {
    verifyLibraryAssetSelection(db, blobs, context.actorId, input.ref);
  }

  // 3) 校验用户本轮明确复用授权 + 解析当前所选作品（即便 input.workId 未传也核对当前所选作品）。
  const { explicitSelectedWorkId, defaultSingleWorkId } = resolveCurrentWorkScope(db, context, options);
  if (input.workId && explicitSelectedWorkId && input.workId !== explicitSelectedWorkId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息或已选工作区已绑定另一件作品，不能跨作品导入素材。");
  }
  const effectiveWorkId = input.workId ?? explicitSelectedWorkId ?? defaultSingleWorkId;
  if (effectiveWorkId) {
    requireWork(db, context.actorId, context.conversationId, effectiveWorkId);
  }

  const authCheck = evaluateLibraryReuseAuthorization(db, context, input.workId ?? null, options);
  if (!authCheck.allowed) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", authCheck.reason);
  }

  const sourceMsg = getMessageRow(db, context.actorId, context.actionSourceMessageId)!;
  const now = clock();
  const hasFilter = Boolean(
    input.query?.trim()
    || input.mediaKind
    || input.sourceCategory
    || (input.dateRange && input.dateRange !== "all"),
  );
  if (!input.ref && !hasFilter) {
    throw new AgentToolError("INVALID_INPUT", "复用作品库素材必须指定具体引用（ref）或明确的检索条件，严禁无条件导入。");
  }

  // 4) 按三条严格隔离通道独立重解析：B2（次轮精准回指） > B1（首轮单源多候选比选） > A（既有单条唯一复用）。
  // 先隔离明确仅针对本轮的保留/选镜分句，避免污染单条目标或让“沿用这次的 N 条原片”误触发 B1 多候选比选。
  const allAssets = collectOwnerLibraryIndex(db, blobs, context.actorId);
  const currentReq = getRequestRow(db, context.actorId, context.requestId);
  const currentReqTarget = currentReq && context.actionSourceMessageId === currentReq.message_id
    ? parseOptionalJsonObject<Target>(currentReq.target_json, "请求 target_json")
    : null;
  const effectiveCurrentText = stripCurrentTurnRetentionClauses(sourceMsg.text);
  const fullUnquotedCurrent = stripQuoted(effectiveCurrentText);
  const reuseSentenceText = extractMatchingSentences(effectiveCurrentText, EXPLICIT_LOCAL_REUSE_CUE);
  const unquotedReuseSentence = stripQuoted(reuseSentenceText);
  const backRefSpec = extractBackReferenceCandidateCount(fullUnquotedCurrent);
  if (backRefSpec.kind === "invalid") {
    throw new AgentToolError("INVALID_INPUT", backRefSpec.reason);
  }

  const singleReuseClauseText = extractReuseClauses(effectiveCurrentText);
  const singleUnquotedReuse = stripQuoted(singleReuseClauseText);
  const isDirectQuotedSingleReuse = /(?:复用|沿用|导入|引入|调入|取用|就用)\s*[「『《“"‘`]/u.test(singleReuseClauseText);
  const isFirstTurnComparison = COMPARISON_ACTION_CUE.test(fullUnquotedCurrent) && (
    COMPARISON_CANDIDATE_NOUN_CUE.test(singleUnquotedReuse)
    || (COMPARISON_CANDIDATE_NOUN_CUE.test(unquotedReuseSentence) && !isDirectQuotedSingleReuse)
  );

  let requiredEdgeVoice: { voiceId: string; label: string } | null = null;
  let targetResolved: ResolvedReuseTarget;
  if (backRefSpec.kind === "matched") {
    targetResolved = resolveBackRefComparisonCandidate({
      db, context, sourceMsg, currentReqTarget, effectiveWorkId, authCheck, allAssets,
      expectedCount: backRefSpec.expectedCount,
      reuseSentenceText, unquotedReuseSentence, fullUnquotedCurrent, now, hasFilter, input,
    });
  } else if (isFirstTurnComparison) {
    targetResolved = resolveFirstTurnComparisonCandidate({
      db, context, sourceMsg, currentReqTarget, authCheck, allAssets,
      reuseSentenceText, unquotedReuseSentence, fullUnquotedCurrent, now, hasFilter, input,
    });
  } else {
    // —— 通道 A：既有单条唯一复用路径（按小句切分，零放宽，保持全集唯一与原全部防线） ——
    const singleDateFilter = extractUserDateFilter(singleReuseClauseText, now);
    if (singleDateFilter.kind === "ambiguous") {
      throw new AgentToolError("INVALID_INPUT", `本轮消息同时包含多个日期范围，存在歧义，不能猜测复用；${NATIVE_PICKER_HINT}`);
    }
    const singleMediaKind = extractUserMediaKind(singleUnquotedReuse);
    const userVoiceCue = extractUserEdgeVoiceCue(singleUnquotedReuse);
    if (userVoiceCue.status === "ambiguous") {
      throw new AgentToolError("INVALID_INPUT", `本轮消息同时指定了多个不同配音声线，存在歧义，不能猜测复用；${NATIVE_PICKER_HINT}`);
    }
    if (userVoiceCue.status === "explicit") {
      requiredEdgeVoice = { voiceId: userVoiceCue.voiceId, label: userVoiceCue.label };
    }
    const effectiveSingleMediaKind = singleMediaKind ?? (userVoiceCue.status === "explicit" ? "audio" : null);
    const singleSourceCategory = extractUserSourceCategory(singleUnquotedReuse);
    const userQuotedSpans = extractQuotedSubjectSpans(singleReuseClauseText);
    const userDescriptor = extractSubjectDescriptor(
      userVoiceCue.status === "explicit" ? userVoiceCue.strippedText : singleReuseClauseText,
    );

    let pool = allAssets.filter(entry => {
      if (effectiveSingleMediaKind && entry.asset.mediaKind !== effectiveSingleMediaKind) return false;
      if (singleSourceCategory && entry.asset.sourceCategory !== singleSourceCategory) return false;
      if (userVoiceCue.status === "explicit" && !entryMatchesEdgeVoiceCue(entry, userVoiceCue.voiceId, authCheck.explicitVersionCue)) {
        return false;
      }
      return entryMatchesDateFilter(entry, singleDateFilter);
    });

    // 按用户明确主题线索（引号词 + 去除模板词后的主题描述词）过滤；版本词绝不用于跨条目消歧。
    if (userQuotedSpans.length > 0 || userDescriptor.length > 0) {
      pool = pool.filter(entry => {
        for (const span of userQuotedSpans) {
          if (!matchesLibrarySubjectQuery(entry.subjectSearch, entry.subjectCompact, span)) return false;
        }
        if (userDescriptor.length > 0) {
          if (!matchesLibrarySubjectQuery(entry.subjectSearch, entry.subjectCompact, userDescriptor)) return false;
        }
        return true;
      });
    }

    if (pool.length === 0) {
      throw new AgentToolError(
        "NOT_FOUND",
        `当前账号作品库中没有找到与本轮用户线索匹配的历史素材；${NATIVE_PICKER_HINT}`,
      );
    }
    if (pool.length > 1) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `按本轮用户线索在作品库全集中命中多条（共 ${pool.length} 条）素材，存在歧义，不能仅凭日期、版本词或历史回复猜测复用：${formatAmbiguityPreview(pool)}。${NATIVE_PICKER_HINT}`,
      );
    }

    const singleEntry = pool[0]!;
    const singleAsset = singleEntry.asset;

    // 5) 核对模型传入的 ref / 检索条件必须与用户唯一重解析的条目一致（杜绝用户要 A、模型传 B 绕过）。
    if (input.ref) {
      const matchedByRef = singleAsset.versions.find(v => refsEqual(v.ref, input.ref!));
      if (!matchedByRef) {
        const sameAssetRef = allAssets.find(entry => entry.asset.versions.some(v => refsEqual(v.ref, input.ref!)));
        if (sameAssetRef && sameAssetRef.asset.id !== singleAsset.id) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            `模型传入的素材引用指向「${sameAssetRef.asset.title}」，与本轮用户明确要求复用的「${singleAsset.title}」不一致，禁止跨素材替换。`,
          );
        }
      }
    }
    if (hasFilter && !matchesModelFilter(singleEntry, now, input)) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `模型传入的检索条件与本轮用户明确要求复用的「${singleAsset.title}」不一致，禁止跨素材替换。`,
      );
    }

    // 6) 版本解析：用户明确版本绝对优先，模型 versionLabel / latest / ref 不可覆盖或绕过多版本确认（所选修订声线在写事务内对真实 content.dub.voice 统一终审）。
    targetResolved = {
      resolvedEntry: singleEntry,
      pickedVersion: resolveVersionForTargetAsset({
        resolvedEntry: singleEntry,
        userVersionCue: authCheck.explicitVersionCue,
        input,
        requireExplicitRefMatch: false,
      }),
    };
  }

  const { resolvedEntry, pickedVersion } = targetResolved;

  const resolvedAsset = resolvedEntry.asset;
  const chosenRef = pickedVersion.ref;
  const sourceCategory = resolvedAsset.sourceCategory;
  const sourceLabel = resolvedAsset.sourceLabel;
  const sourceConversationId = resolvedAsset.conversationId;

  // 7) 排他写事务内二次核验并执行幂等物化，确保并发调用只落一条 library_import 修订。
  return db.transaction((): LocalLibraryReuseResult => {
    const verified = verifyLibraryAssetSelection(db, blobs, context.actorId, chosenRef);
    if (verified.content.format !== "media") {
      throw new AgentToolError("INVALID_INPUT", "所选素材不是可复用的音视频或图片文件。");
    }
    const mediaContent = verified.content;
    if (requiredEdgeVoice && mediaContent.dub?.voice !== requiredEdgeVoice.voiceId) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `所选修订的实际声线与用户指定的「${requiredEdgeVoice.label}」不一致，已拒绝导入。`,
      );
    }
    const flowOrigin = isBlobFromFlowRawRun(db, context.actorId, mediaContent.blobId);
    const provenance: MediaProvenance[] = mediaContent.sources ? [...mediaContent.sources] : [];

    // A) 目标本身就是当前会话的 artifact_revision：检查当前所选作品隔离边界后直接复用，不额外复制。
    if (chosenRef.kind === "artifact_revision" && sourceConversationId === context.conversationId) {
      const artRow = getArtifactRow(db, context.actorId, chosenRef.artifactId);
      const revRow = artRow ? getRevisionRow(db, chosenRef.artifactId, chosenRef.revisionId) : undefined;
      if (!artRow || !revRow) throw new AgentError("NOT_FOUND", "没有找到这件同会话素材。");
      if (effectiveWorkId && artRow.work_id !== null && artRow.work_id !== effectiveWorkId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "该素材已归属当前会话的另一件作品，不能跨作品静默挪用。");
      }
      return {
        imported: false,
        reusedExisting: true,
        inOriginalConversation: true,
        artifactId: artRow.id,
        revisionId: revRow.id,
        digest: revRow.digest,
        title: artRow.title,
        mediaKind: verified.kind,
        blobId: mediaContent.blobId,
        mimeType: mediaContent.mimeType,
        durationMs: mediaContent.durationMs ?? null,
        sourceCategory,
        sourceLabel,
        sourceConversationId,
        sourceRef: chosenRef,
        provenance,
        permissions: {
          localUseOnly: true,
          externalTransferAuthorized: false,
          paidGenerationAuthorized: false,
          flowRawOrigin: flowOrigin.fromFlow,
          originalSourceCategory: sourceCategory,
        },
        notice: "该素材已在当前会话中，已直接返回原修订引用（不重复导入，未授予额外外发或付费权限）。",
      };
    }

    // B) 幂等查找：当前会话/当前有效作品是否已存在同一 blob 的本地 library_import 修订。
    const existingImport = stmt(db, effectiveWorkId
      ? `SELECT a.id AS artifact_id, a.title, r.id AS revision_id, r.digest
         FROM artifacts a
         JOIN artifact_revisions r ON r.id = a.head_revision_id
         WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
           AND r.origin_kind = 'library_import'
           AND json_extract(r.content_json, '$.format') = 'media'
           AND json_extract(r.content_json, '$.blobId') = ?
         ORDER BY a.created_seq DESC
         LIMIT 1`
      : `SELECT a.id AS artifact_id, a.title, r.id AS revision_id, r.digest
         FROM artifacts a
         JOIN artifact_revisions r ON r.id = a.head_revision_id
         WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id IS NULL
           AND r.origin_kind = 'library_import'
           AND json_extract(r.content_json, '$.format') = 'media'
           AND json_extract(r.content_json, '$.blobId') = ?
         ORDER BY a.created_seq DESC
         LIMIT 1`,
    ).get(
      ...(effectiveWorkId
        ? [context.actorId, context.conversationId, effectiveWorkId, mediaContent.blobId]
        : [context.actorId, context.conversationId, mediaContent.blobId]),
    ) as { artifact_id: string; title: string; revision_id: string; digest: string } | undefined;

    if (existingImport) {
      return {
        imported: false,
        reusedExisting: true,
        inOriginalConversation: false,
        artifactId: existingImport.artifact_id,
        revisionId: existingImport.revision_id,
        digest: existingImport.digest,
        title: existingImport.title,
        mediaKind: verified.kind,
        blobId: mediaContent.blobId,
        mimeType: mediaContent.mimeType,
        durationMs: mediaContent.durationMs ?? null,
        sourceCategory,
        sourceLabel,
        sourceConversationId,
        sourceRef: chosenRef,
        provenance,
        permissions: {
          localUseOnly: true,
          externalTransferAuthorized: false,
          paidGenerationAuthorized: false,
          flowRawOrigin: flowOrigin.fromFlow,
          originalSourceCategory: sourceCategory,
        },
        notice: "该历史素材此前已在本会话以 library_import 本地引入，已幂等复用现有修订（保留原来源与权限边界，不授予外发或付费权限）。",
      };
    }

    // C) 沿用现有 library_import 机制物化新 artifact + revision（共享不可变 blob，自动登记 revision_blob_links，不改原会话）。
    const artifactId = newAgentId("art");
    stmt(db, `
      INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)
    `).run(
      artifactId,
      context.conversationId,
      context.actorId,
      verified.title,
      verified.kind,
      effectiveWorkId,
      nextSeq(db, "artifacts", context.conversationId),
      now,
      now,
    );
    const createdArt = getArtifactRow(db, context.actorId, artifactId)!;
    const revision = insertRevision(
      db,
      now,
      createdArt,
      null,
      { title: verified.title, kind: verified.kind, content: mediaContent },
      context.requestId,
      "library_import",
    );
    insertEvent(db, now, {
      ownerId: context.actorId,
      conversationId: context.conversationId,
      kind: "artifact.delivered",
      entityId: artifactId,
      entityVersion: revision.revision_number,
      notification: "new_output",
    });

    return {
      imported: true,
      reusedExisting: false,
      inOriginalConversation: false,
      artifactId,
      revisionId: revision.id,
      digest: revision.digest,
      title: verified.title,
      mediaKind: verified.kind,
      blobId: mediaContent.blobId,
      mimeType: mediaContent.mimeType,
      durationMs: mediaContent.durationMs ?? null,
      sourceCategory,
      sourceLabel,
      sourceConversationId,
      sourceRef: chosenRef,
      provenance,
      permissions: {
        localUseOnly: true,
        externalTransferAuthorized: false,
        paidGenerationAuthorized: false,
        flowRawOrigin: flowOrigin.fromFlow,
        originalSourceCategory: sourceCategory,
      },
      notice: flowOrigin.fromFlow
        ? "已将该历史 Flow 原片以 library_import 本地引入当前会话（仅限本地只读/授权剪辑，保留原来源与 Flow 原片剪辑边界，未授予外发或付费生成权限）。"
        : "已将该历史素材以 library_import 本地引入当前会话（仅限本地使用，保留原来源与署名，未授予外发画面/音频或付费生成权限）。",
    };
  }).immediate();
}
