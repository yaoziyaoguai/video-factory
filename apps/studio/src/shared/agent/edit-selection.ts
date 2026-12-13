import type { EditCandidate, EditJob } from "./generated/contracts.js";
import { formatSecondsShort } from "./edit-presentation.js";

export function cutCount(rows: EditCandidate[]) {
  return rows.reduce((count, row, i) => {
    const prev = rows[i - 1];
    return count + Number(!prev || prev.slot !== row.slot || prev.endMs !== row.startMs);
  }, 0);
}

export function selectionIssue(rows: EditCandidate[], durationMs: number, targetMs: number) {
  if (!rows.length) return "还没有合适的完整片段，请从未选中区间恢复。";
  const count = cutCount(rows);
  if (count > 24) return `相邻区间合并后仍有 ${count} 段，最多 24 段。请恢复相邻片段或减少剪点。`;
  if (durationMs > targetMs) {
    const over = formatSecondsShort(durationMs - targetMs);
    return targetMs === 120_000
      ? `超出本版上限（最长 2 分钟）${over} 秒，请改选后再确认。`
      : `超出本版上限 ${over} 秒，请改选后再确认。`;
  }
  if (rows.every(item => item.kind === "pause" || item.kind === "ambient")) return "没有选中口播，请恢复需要的语句。";
  return null;
}

export function batchSize(mode: EditJob["mode"]) {
  return mode === "highlights" ? 6 : 48;
}

export const maxBatches = 11;

export type HighlightsContentScope = "visual_only" | "visual_and_dialogue";

/** 实拍模式下自动走本地识音的有声素材总时长上限（2 分钟），避免拖慢普通长实拍。 */
export const HIGHLIGHTS_DIALOGUE_MAX_AUDIO_MS = 120_000;
/** 单条实拍候选存储/预览/外发的对白摘录上限，保证预览与实际外发完全一致。 */
export const HIGHLIGHTS_DIALOGUE_ITEM_MAX_CHARS = 280;
/** 单次「画面+对白」联合精选授权的对白总字数硬上限。 */
export const HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS = 6_000;

const HIGHLIGHTS_DIALOGUE_INTENT =
  /(对白|台词|对话|短剧|同一场戏|同场戏|情景剧|接话|铺垫|剧情|口播|说话|讲话|旁白|念白|问答|采访|人物对话|故事线|聊天内容|讲清)/u;

const TAIL_TOPIC =
  /(?:片尾|结尾|末尾|尾段|尾巴|最后)[^，。！？；,.!?;]{0,8}(?:停顿|空等|空白|静止|留白|发呆|拖尾|镜头)/u;
const KEEP_OR_NEGATED_TRIM =
  /(?:保留|留住|留下|别(?:去|删|剪|裁|切|动)|不要(?:去|删|剪|裁|切|动)|不(?:去|删|剪|裁|切)|勿(?:删|剪))/u;
const POSITIVE_TRIM_ACTION =
  /(?:^|[^别不要不勿])(?:去(?:掉|除)?|删(?:掉|去|除)?|剪(?:掉|去)?|裁(?:掉|去)?|切(?:掉|去)?|移除)/u;

function evalTailIntentInText(text: string): "trim" | "keep" | "none" {
  // 逐分句判定，避免跨分句误串联；同分句出现保留或否定删减时一律优先保留。
  const clauses = text.split(/[，。！？；,.!?;|\n]+/u).map(s => s.trim()).filter(Boolean);
  let sawTrim = false;
  for (const clause of clauses) {
    if (!TAIL_TOPIC.test(clause)) continue;
    if (KEEP_OR_NEGATED_TRIM.test(clause)) return "keep";
    if (POSITIVE_TRIM_ACTION.test(clause)) sawTrim = true;
  }
  return sawTrim ? "trim" : "none";
}

/** 仅当同一分句明确要求去片尾停顿/空等且无保留/否定意图（用户原话优先，默认保留）时返回 true。 */
export function wantsTrimStaticTail(goal: string, sourceGoal?: string): boolean {
  const trimmedUser = sourceGoal?.trim();
  if (trimmedUser) {
    const userIntent = evalTailIntentInText(trimmedUser);
    if (userIntent === "keep") return false;
    if (userIntent === "trim") return true;
  }
  return evalTailIntentInText(goal) === "trim";
}

const NEGATED_SPEECH_OR_SUBTITLE =
  /(?:不用|不加|不要|别加|别配|别出|无需|不需要|不必|免|不生成|不要生成|不做)[^，。！？；,.!?;删去丢漏切剪]{0,6}(?:字幕|软字幕|烧录字幕|转写|逐字稿|口播)/gu;
const EXPLICIT_SPEECH_PRIORITY =
  /(口播|字幕|逐字稿|转写|听写|演讲|播报|讲稿|按台词稿|去口误|删口误|加字幕|出字幕|软字幕|烧录字幕)/u;
const LIVE_SCENE_DRAMA =
  /(同一场戏|同场戏|短剧|情景剧|微短剧|实拍|剧情|多机位|镜头衔接|动作衔接)/u;
const VISUAL_DUPLICATE_ACTION =
  /(重复(?:的)?动作|动作重复|重复镜头)/u;

function hasPositiveSpeechPriority(text: string): boolean {
  const cleaned = text.replace(NEGATED_SPEECH_OR_SUBTITLE, "");
  return EXPLICIT_SPEECH_PRIORITY.test(cleaned);
}

/** 仅用于本地判断是否对多段有声实拍启动本地 ASR；绝不将 sourceGoal 外发给远端模型。 */
export function wantsHighlightsDialogue(goal: string, sourceGoal?: string): boolean {
  return HIGHLIGHTS_DIALOGUE_INTENT.test(goal) || Boolean(sourceGoal && HIGHLIGHTS_DIALOGUE_INTENT.test(sourceGoal));
}

/**
 * 窄的确定性模式纠正：仅当多段视频且真实用户原话明确为同场戏/短剧/实拍或去重复动作、
 * 且未明确要求口播/字幕/转写优先（优先用户文本并排除“不加/不用/不要字幕”等明确否定）时，
 * 纠正模型误选 speech 的情况；绝不泛匹配“对白”。
 */
export function resolveSuggestMode(
  requestedMode: EditJob["mode"],
  sourceCount: number,
  userText: string,
  goal: string,
): EditJob["mode"] {
  if (requestedMode !== "speech" || sourceCount < 2) return requestedMode;
  const trimmedUser = userText.trim();
  if (trimmedUser) {
    if (hasPositiveSpeechPriority(trimmedUser)) return "speech";
    const userExplicitlyNegated = NEGATED_SPEECH_OR_SUBTITLE.test(trimmedUser);
    NEGATED_SPEECH_OR_SUBTITLE.lastIndex = 0;
    if (!userExplicitlyNegated && hasPositiveSpeechPriority(goal)) return "speech";
  } else if (hasPositiveSpeechPriority(goal)) {
    return "speech";
  }
  const basis = trimmedUser || goal;
  if (LIVE_SCENE_DRAMA.test(basis) || VISUAL_DUPLICATE_ACTION.test(basis)) {
    return "highlights";
  }
  return "speech";
}

export interface HighlightsDialoguePreviewEntry {
  id: string;
  slot: number;
  sourceIndex: number;
  startMs: number;
  endMs: number;
  dialogue: string;
}

export interface HighlightsDialogueRangeStats {
  candidateCount: number;
  dialogueCount: number;
  totalChars: number;
  exceedsCharLimit: boolean;
  entries: HighlightsDialoguePreviewEntry[];
}

/** 服务端校验与前端授权预览共用同一口径，确保范围边界、条数、字数和实际外发文本严格一致。 */
export function highlightsDialogueRangeStats(items: readonly EditCandidate[]): HighlightsDialogueRangeStats {
  const entries: HighlightsDialoguePreviewEntry[] = [];
  let totalChars = 0;
  for (const item of items) {
    const text = item.dialogue?.trim();
    if (!text) continue;
    entries.push({
      id: item.id,
      slot: item.slot,
      sourceIndex: item.slot + 1,
      startMs: item.startMs,
      endMs: item.endMs,
      dialogue: text,
    });
    totalChars += text.length;
  }
  return {
    candidateCount: items.length,
    dialogueCount: entries.length,
    totalChars,
    exceedsCharLimit: totalChars > HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS,
    entries,
  };
}

export function editCanvas(sources: EditJob["sources"], rows: Pick<EditCandidate,"slot"|"startMs"|"endMs">[],
  mode: NonNullable<EditJob["decision"]>["canvas"]) {
  if (mode === "portrait") return { width: 720, height: 1280 };
  if (mode === "landscape") return { width: 1280, height: 720 };
  const groups = new Map<string, { width: number; height: number; total: number; first: number }>();
  for (const { slot, startMs, endMs } of rows) {
    const source = sources[slot];
    if (!source || !source.width || !source.height) continue;
    const { width, height } = source;
    const ratios = [[16,9],[9,16],[1,1],[4,3],[3,4]] as const;
    const distance = ([w,h]: readonly number[]) => Math.abs(Math.log(width * h! / height / w!));
    const [w,h] = mode === "source" ? [width, height] : ratios.reduce((a,b) => distance(a) <= distance(b) ? a : b);
    const key = String(w/h);
    const tier = Math.min(width,height) >= 1080 ? 1080 : 720;
    const scale = Math.min(tier/Math.min(w,h),1920/Math.max(w,h));
    const group = groups.get(key) ?? { width: 0, height: 0, first: slot, total: 0 };
    group.width = Math.max(group.width, Math.max(360, Math.floor(w*scale/2)*2));
    group.height = Math.max(group.height, Math.max(360, Math.floor(h*scale/2)*2));
    group.first = Math.min(group.first, slot);
    group.total += endMs - startMs;
    groups.set(key,group);
  }
  const best = [...groups.values()].sort((a,b) => b.total - a.total || a.first - b.first)[0];
  return best && { width: best.width, height: best.height };
}
