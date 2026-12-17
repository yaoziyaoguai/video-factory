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
import { getMessageRow, getRequestRow, nextSeq } from "./conversation-store.js";
import { requireWork } from "./creative-work.js";
import { stmt, type AgentDatabase } from "./db.js";
import { requireLiveContinuation } from "./director/continuation.js";
import { AgentError, AgentToolError } from "./errors.js";
import { insertEvent } from "./event-log.js";
import {
  collectOwnerLibraryIndex,
  isTimestampInLibraryWindow,
  matchesLibrarySubjectQuery,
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

const BULK_ACCOUNT_IMPORT_CUE = /(?:(?:把|将)?(?:整个|全部|所有|全|整套)(?:账号|账户|历史|作品库)(?:里的?)?(?:所有|全部)?(?:素材|原片|视频|音频|图片|文件)?(?:都|全都|统一|一次性)?(?:复制|拷贝|导入|引入|复用|同步|搬过来)|(?:复制|导入|搬运|同步)(?:整个|全部|所有)(?:账号|账户|作品库|历史素材)|\b(?:import|copy|sync|pull)\s+(?:all|every|the\s+entire)\s+(?:account|library|history|historical)\s+(?:assets?|clips?|files?|media)\b)/i;

const NEGATED_OR_READONLY_REUSE_CUE = /(?:(?:不要|不用|别|勿|先别|暂不|禁止|拒绝|别自动|不要自动)(?:帮我)?(?:复用|沿用|导入|引入|引用|调入|拿来|搬过来|动)(?:之前|历史|旧|昨天|上次|作品库|跨会话|那|这)?(?:的)?(?:素材|原片|视频|音频|图片)?|(?:只|仅)(?:查|找|搜|看|列|检索|查看|浏览)(?:一下|一?眼|看)?(?:历史|昨天|上次|作品库)?(?:素材|原片|列表|元数据)?(?:就好|就行|即可|，?先别|，?不要)?|先(?:帮我)?(?:找|查|搜|列出来?|给我看看?|确认)(?:[^,。!?;；\n]{0,12})(?:再(?:决定|说|导入|复用|引用)|，?先别(?:导入|复用|引用))|(?:等|待)我(?:确认|看完|选完|挑完)后?(?:再|才)(?:导入|复用|引用)|\b(?:don'?t|do\s+not|never|skip|avoid)\s+(?:import|reuse|pull\s+in|bring\s+in)\b|\b(?:just|only)\s+(?:list|search|find|look\s+up|check|show)\b)/i;

const EXPLICIT_LOCAL_REUSE_CUE = /(?:复用|沿用|导入|引入|调入|用回|继续用|拿来(?:直接)?(?:用|剪|剪辑|合并|拼接|混剪|配音|配乐|当|做)|把[^,。!?;；\n]{0,36}(?:拿来|调出来?|引过来?|导进来?)(?:直接)?(?:用|剪|剪辑|合并|拼接|混剪|配|做)?|(?:直接|本地)?用(?:昨天|前天|上次|上回|之前|先前|历史|作品库|旧会话|另一个对话)[^,。!?;；\n]{0,24}(?:原片|视频|镜头|片段|素材|配音|配乐|音乐|图片|成片|那条|那段|那个|这版|v\d+)|就用(?:这|那|刚才|上面)(?:一条|一段|一个|版|个|条|段)?|确认(?:复用|导入|引入)|\b(?:reuse|import|bring\s+in|pull\s+in)\b|\buse\s+(?:the\s+)?(?:yesterday'?s|previous|earlier|historical|library)\b)/i;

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

function extractReuseClauses(rawText: string): string {
  const clauses = rawText
    .normalize("NFKC")
    .split(/[。!！?？;；\n,，]+/u)
    .map(c => c.trim())
    .filter(Boolean);
  if (clauses.length <= 1) return rawText.normalize("NFKC").trim();

  const picked: string[] = [];
  const pickedIdx = new Set<number>();
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!;
    if (!EXPLICIT_LOCAL_REUSE_CUE.test(stripQuoted(clause))) continue;
    // 若触发子句本身不含任何主题词（例如“昨天「作品A」的原片，直接复用剪辑”），连带取紧邻前句以保留用户明确线索。
    const hasOwnSubject = extractQuotedSubjectSpans(clause).length > 0 || extractSubjectDescriptor(clause).length > 0;
    if (!hasOwnSubject && i > 0 && !pickedIdx.has(i - 1)) {
      pickedIdx.add(i - 1);
      picked.push(clauses[i - 1]!);
    }
    if (!pickedIdx.has(i)) {
      pickedIdx.add(i);
      picked.push(clause);
    }
  }
  return picked.length > 0 ? picked.join(" ") : rawText.normalize("NFKC").trim();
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
    String.raw`请|帮我|帮忙|麻烦|确认(?:复用|导入|引入)|复用|沿用|导入|引入|引用|调入|调出来?|引过来?|导进来?|搬过来?|用回|继续用|拿来|用来|直接|本地|再次|重新|就用|选用|采用|使用|剪辑|合并|拼接|混剪|把|将|从|给|用`,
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

function parseOptionalJsonObject<T extends object>(raw: string | null | undefined, fieldLabel: string): T | null {
  if (raw === null || raw === undefined) return null;
  if (raw.trim() === "") {
    throw new AgentToolError("INVALID_INPUT", `本轮消息的${fieldLabel}内容为空，无法核实目标作品范围，已中止复用。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AgentToolError("INVALID_INPUT", `本轮消息的${fieldLabel}数据损坏，无法核实目标作品范围，已中止复用。`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentToolError("INVALID_INPUT", `本轮消息的${fieldLabel}结构异常，无法核实目标作品范围，已中止复用。`);
  }
  return parsed as T;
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
  if (BULK_ACCOUNT_IMPORT_CUE.test(cleaned)) {
    return {
      allowed: false,
      reason: "不支持默认批量复制全账号历史素材；请明确指定需要复用的单条素材。",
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
  if (!EXPLICIT_LOCAL_REUSE_CUE.test(cleaned)) {
    return {
      allowed: false,
      reason: `本轮未见明确的本地复用指令（仅检索不等于授权引入）；${NATIVE_PICKER_HINT}`,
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
    // 模型传的 query 可以包含来源/日期/标题等检索词，对照全量检索语料核实与用户目标一致。
    const tokens = input.query
      .trim()
      .normalize("NFKC")
      .toLocaleLowerCase()
      .split(/[\s,，、；;·|/+()（）【】[\]「」『』《》"']+/)
      .filter(Boolean);
    const matched = tokens.every(token => {
      if (entry.searchText.includes(token)) return true;
      const compact = token.replace(/[\s,，、；;·|/+()（）【】[\]「」『』《》"'`\-—_:.。!！?？]+/gu, "");
      return compact.length > 0 && entry.searchCompact.includes(compact);
    });
    if (!matched) return false;
  }
  return true;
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

  // 4) 严格基于“本轮用户明确线索”在当前账号全量索引（非前 6 条！）上独立重解析。
  const allAssets = collectOwnerLibraryIndex(db, blobs, context.actorId);
  const reuseClauseText = extractReuseClauses(sourceMsg.text);
  const unquotedReuse = stripQuoted(reuseClauseText);
  const userDateFilter = extractUserDateFilter(reuseClauseText, now);
  if (userDateFilter.kind === "ambiguous") {
    throw new AgentToolError("INVALID_INPUT", `本轮消息同时包含多个日期范围，存在歧义，不能猜测复用；${NATIVE_PICKER_HINT}`);
  }
  const userMediaKind = extractUserMediaKind(unquotedReuse);
  const userSourceCategory = extractUserSourceCategory(unquotedReuse);
  const userQuotedSpans = extractQuotedSubjectSpans(reuseClauseText);
  const userDescriptor = extractSubjectDescriptor(reuseClauseText);

  let pool = allAssets.filter(entry => {
    if (userMediaKind && entry.asset.mediaKind !== userMediaKind) return false;
    if (userSourceCategory && entry.asset.sourceCategory !== userSourceCategory) return false;
    if (userDateFilter.kind === "exact_date") {
      const hitDate = entry.localDate === userDateFilter.date || entry.versionLocalDates.includes(userDateFilter.date);
      if (!hitDate) return false;
    } else if (userDateFilter.kind === "range") {
      const inWindow = entry.asset.versions.some(v => isTimestampInLibraryWindow(v.createdAt, userDateFilter.window));
      if (!inWindow) return false;
    }
    return true;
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

  const resolvedEntry = pool[0]!;
  const resolvedAsset = resolvedEntry.asset;

  // 5) 核对模型传入的 ref / 检索条件必须与用户唯一重解析的条目一致（杜绝用户要 A、模型传 B 绕过）。
  if (input.ref) {
    const matchedByRef = resolvedAsset.versions.find(v => refsEqual(v.ref, input.ref!));
    if (!matchedByRef) {
      // 检查 ref 是否指向同一资产的另一版本 vs 完全不同的另一件资产。
      const sameAssetRef = allAssets.find(entry => entry.asset.versions.some(v => refsEqual(v.ref, input.ref!)));
      if (sameAssetRef && sameAssetRef.asset.id !== resolvedAsset.id) {
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          `模型传入的素材引用指向「${sameAssetRef.asset.title}」，与本轮用户明确要求复用的「${resolvedAsset.title}」不一致，禁止跨素材替换。`,
        );
      }
    }
  }
  if (hasFilter && !matchesModelFilter(resolvedEntry, now, input)) {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      `模型传入的检索条件与本轮用户明确要求复用的「${resolvedAsset.title}」不一致，禁止跨素材替换。`,
    );
  }

  // 6) 版本解析：用户明确版本绝对优先，模型 versionLabel / latest / ref 不可覆盖或绕过多版本确认。
  const userVersionCue = authCheck.explicitVersionCue;
  if (userVersionCue.status === "ambiguous") {
    throw new AgentToolError(
      "INVALID_INPUT",
      `本轮用户消息同时提到多个版本，存在歧义，不能猜测复用；${NATIVE_PICKER_HINT}`,
    );
  }

  const normalizedInputVersion = input.versionLabel?.trim() ? normalizeVersionLabel(input.versionLabel) : null;
  let pickedVersion = resolvedAsset.latestVersion;

  if (userVersionCue.status === "explicit") {
    if (normalizedInputVersion && normalizedInputVersion !== userVersionCue.value) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户已明确指定版本「${userVersionCue.value}」，不能由输入参数 versionLabel「${input.versionLabel}」覆盖。`,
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
        `传入的素材引用版本与本轮用户明确指定的版本「${userVersionCue.value}」不一致，禁止覆盖用户版本。`,
      );
    }
  } else {
    // 用户本轮未指明具体版本：多版本资产一律要求用户明确确认，禁止模型用 versionLabel="latest" 或 ref 越权代选。
    if (resolvedAsset.versions.length > 1) {
      const labels = resolvedAsset.versions.slice(0, 6).map(v => v.versionLabel).join(" / ");
      throw new AgentToolError(
        "INVALID_INPUT",
        `素材「${resolvedAsset.title}」存在多个版本（${labels}），本轮用户未指明具体版本或“最新版”，不能由模型参数代选；${NATIVE_PICKER_HINT}`,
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
