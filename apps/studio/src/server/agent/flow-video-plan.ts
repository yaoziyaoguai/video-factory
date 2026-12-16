import type { ProductionSpec, ToolOperationRequest, ToolProductionIntent, ToolRenderProject } from "../../shared/agent/generated/contracts.js";
import type { RenderFileProbe } from "./artifact-store.js";
import { AgentToolError } from "./errors.js";
import { FLOW_VIDEO_BASE_URL, flowVideoHdMaxCredits, flowVideoProfile } from "./media-config.js";
import type { OperationRow } from "./production-store.js";
import { digestOf } from "./util.js";
import { hasFlowSourceVideo, videoImageSlots } from "./video-image-inputs.js";

const MAX_SECONDS = 120;
const MAX_SINGLE_SHOT_CANDIDATES = 4;
const DURATION_ERROR = "Flow 视频目标时长支持 1–120 整数秒。超长请先说明 120 秒上限，不要截短或先生成一部分。";
type Video = Extract<ToolOperationRequest, { kind: "video" }>;

const CANDIDATE_NUM_MAP: Record<string, number> = {
  "2": 2, "3": 3, "4": 4, "两": 2, "二": 2, "三": 3, "四": 4,
};
const MULTI_CANDIDATE_NEGATION_RE =
  /(?:不要|不用|别|勿|无需|不需要|不(?:打算|想要|想|准备)|禁止)[^。！？!?\n；;，,]{0,12}(?:多(?:个|条|份|版)?(?:候选|版本|备选)|多版|(?:重新)?(?:生成|出|做|拍|来|给|准备)[^。！？!?\n；;，,]{0,8}(?:(?:2|3|4|两|二|三|四)\s*(?:个|条|份|版)?\s*(?:候选|版本|备选|版)|多版)|(?:2|3|4|两|二|三|四)\s*(?:个|条|份|版)?\s*(?:候选|版本|备选|版))|(?:只|仅|先)(?:要|做|出|生成|拍|留|给|来)\s*(?:1|一)\s*(?:个|条|份|版)|(?:不要|不用|别)(?:重新)?生成|\b(?:only\s+(?:1|one)|no\s+multiple|don'?t\s+(?:generate|make|create)\s+(?:multiple|[234]))\b/iu;
const AMBIGUOUS_CANDIDATE_COUNT_RE =
  /(?:两三|二三|三四|两四|[234]\s*(?:[-–—~～到至/]|或者|还是|or)\s*[234]|几(?:个|条|份|版)?\s*(?:候选|版本|备选|版)|多(?:几个|个|条|份)?(?:版本|候选|备选)|多版|\b(?:multiple|several|a\s+few|2\s*[-–/]\s*3|3\s*[-–/]\s*4|2\s+or\s+3|3\s+or\s+4)\s+(?:versions?|variants?|variations?|candidates?|takes?)\b)/iu;
const EXISTING_VERSION_REF_RE =
  /(?:昨天|前天|上次|刚才|刚刚|之前|已有|原来|原有|旧的?|那|这)(?:的)?\s*(?:2|3|4|两|二|三|四)\s*(?:个|条|份|版)?\s*(?:候选|版本|备选|版)|(?:2|3|4|两|二|三|四)\s*(?:个|条|份|版)?\s*(?:候选|版本|备选|版)\s*(?:里|中|都不要|不要|哪(?:个|一)?|谁)/u;
const QUESTION_EXISTING_RE = /(?:哪个好|哪一?版(?:更)?好|哪(?:个|一?版)更合适|要不要|能不能|可以吗|行不行|[？?]\s*$)/u;
const ZH_GEN_VERB_RE = /(?:生成|产出|出|做|拍|制作|来|提供|准备|搞|给(?:我|我们)?|要)/u;
const EN_GEN_VERB_RE = /\b(?:generate|create|make|produce|render|give\s+me|want)\b/iu;
const ZH_EXPLICIT_CANDIDATE_RE =
  /(?<![第\d])(2|3|4|两|二|三|四)\s*(?:(?:个|条|份)\s*(?:不同的?)?(?:候选(?:版本|版)?|备选(?:版本|版)?|版本)|(?:不同的?)?(?:候选(?:版本|版)?|备选(?:版本|版)?|版本)|版(?![本\d：:.]))(?!\s*(?:里|中|都不要|不要|哪))/gu;
const EN_EXPLICIT_CANDIDATE_RE =
  /\b(?:(?:versions?|variants?|variations?|candidates?|takes?)\s*(?:x|×|\*)?\s*(2|3|4)|(2|3|4)\s+(?:versions?|variants?|variations?|candidates?|takes?))\b/giu;

/**
 * 识别用户本轮是否明确要求单镜生成 2–4 个候选版本（禁止模型暗自重复生成）。
 * 仅在同时具备“明确生成意图 + 明确唯一数量（2/3/4）”时放行；
 * 序数（第一版/第2版）、已有版本选择/询问、否定、单条限定、多数量修改冲突（如“做2版，改成3版”）及模糊数量（两三个/几个）一律拒绝。
 */
export function detectMultiCandidateIntent(text: string): { requested: boolean; explicitCount: number | null; rejected: boolean } {
  const cleaned = text
    .normalize("NFKC")
    .replace(/[“"「『‘'][^”"」』’']{0,200}[”"」』’']/gu, " ");
  if (MULTI_CANDIDATE_NEGATION_RE.test(cleaned)) {
    return { requested: false, explicitCount: null, rejected: true };
  }
  if (AMBIGUOUS_CANDIDATE_COUNT_RE.test(cleaned)) {
    return { requested: false, explicitCount: null, rejected: false };
  }
  if (QUESTION_EXISTING_RE.test(cleaned) && !/(?:给我|帮我|请)?(?:生成|出|做|拍|制作|准备)\s*(?:2|3|4|两|二|三|四)/u.test(cleaned)) {
    return { requested: false, explicitCount: null, rejected: false };
  }
  // 先扫描整条消息里所有非序数、非否定、非已有版本引用的候选数量；若出现 2 个以上不同数字（如“做2版，改成3版”）保守拒绝。
  const allMentionedCounts = new Set<number>();
  const counts = new Set<number>();
  const clauses = cleaned.split(/[。！？!?\n；;，,]+/u).map(part => part.trim()).filter(Boolean);
  for (const clause of clauses) {
    if (EXISTING_VERSION_REF_RE.test(clause)) continue;
    if (/(?:不要|不用|别|勿|无需|不需要)/u.test(clause)) continue;
    for (const m of clause.matchAll(ZH_EXPLICIT_CANDIDATE_RE)) {
      const n = CANDIDATE_NUM_MAP[m[1]!];
      if (n) allMentionedCounts.add(n);
    }
    for (const m of clause.matchAll(EN_EXPLICIT_CANDIDATE_RE)) {
      const n = CANDIDATE_NUM_MAP[(m[1] ?? m[2])!];
      if (n) allMentionedCounts.add(n);
    }
    const hasZhVerb = ZH_GEN_VERB_RE.test(clause);
    const hasEnVerb = EN_GEN_VERB_RE.test(clause);
    if (!hasZhVerb && !hasEnVerb) continue;
    if (hasZhVerb) {
      for (const m of clause.matchAll(ZH_EXPLICIT_CANDIDATE_RE)) {
        const prefix = clause.slice(0, m.index ?? 0);
        // 紧邻前面是「用/选/看/留/取」而非生成动词时，属于已有版本选取而非新生成候选。
        if (/(?:先?用|选用|选择|挑|留|看|比|按)\s*$/u.test(prefix)) continue;
        const n = CANDIDATE_NUM_MAP[m[1]!];
        if (n) counts.add(n);
      }
    }
    if (hasEnVerb) {
      for (const m of clause.matchAll(EN_EXPLICIT_CANDIDATE_RE)) {
        const n = CANDIDATE_NUM_MAP[(m[1] ?? m[2])!];
        if (n) counts.add(n);
      }
    }
  }
  if (allMentionedCounts.size > 1) {
    return { requested: false, explicitCount: null, rejected: false };
  }
  if (counts.size === 1) {
    return { requested: true, explicitCount: [...counts][0]!, rejected: false };
  }
  return { requested: false, explicitCount: null, rejected: false };
}

function candidatePreviewNote(count: number, seconds: number, isFlow: boolean, videoMode?: "edit" | "extend"): string {
  if (isFlow && videoMode === "extend") {
    return `单镜 ${count} 个延伸候选版本（基于约 ${seconds} 秒源片向后延伸，成品时长以实测为准、互为独立候选），先看原片，等用户选定后另行要求剪辑或合并。`;
  }
  return isFlow
    ? `单镜 ${count} 个候选版本（每版 ${seconds} 秒，互为独立候选、不累加为总时长），先看原片，等用户选定后另行要求剪辑或合并。`
    : `单镜 ${count} 个候选版本（每版 ${seconds} 秒，互为独立候选、不累加为总时长）。`;
}

function describeCandidates(
  intent: ToolProductionIntent,
  count: number,
  seconds: number,
  isFlow: boolean,
  target?: number,
  videoMode?: "edit" | "extend",
): ToolProductionIntent {
  const noteBody = candidatePreviewNote(count, seconds, isFlow, videoMode);
  if (intent.scope.endsWith(noteBody) || intent.title.endsWith(noteBody)) return intent;
  const note = videoMode === undefined && target !== undefined && target !== seconds ? `单镜目标 ${target} 秒，${noteBody}` : noteBody;
  const scope = `${intent.scope}\n${note}`;
  if ([...scope].length <= 2_000) return { ...intent, scope };
  const title = `${intent.title} · ${note}`;
  if ([...title].length <= 120) return { ...intent, title };
  throw new AgentToolError("INVALID_INPUT", "请精简制作范围或标题，为多候选版本说明留出空间。");
}

/** 识别已展开的单镜多候选（2–4 版本）提案或快照，防止前端/披露/护栏把候选数误算成总时长。 */
export function isSingleShotCandidatePlan(
  spec: Pick<ProductionSpec, "operations" | "scope" | "title"> | Pick<ToolProductionIntent, "operations" | "scope" | "title">,
): { count: number; shotSeconds: number } | null {
  if (spec.operations.length < 2 || spec.operations.length > MAX_SINGLE_SHOT_CANDIDATES) return null;
  if (!spec.operations.every(op => op.kind === "video")) return null;
  const videos = spec.operations as Extract<typeof spec.operations[number], { kind: "video" }>[];
  const seconds = videos[0]!.parameters.durationSeconds;
  if (!videos.every(op => op.parameters.durationSeconds === seconds)) return null;
  const hasCandidateOpId = videos.some(op => op.operationId.startsWith("flow-cand-") || op.operationId.startsWith("cand-"));
  const hasCandidateNote = /单镜(?:生成)?\s*\d+\s*个(?:延伸)?候选版本/u.test(`${spec.scope}\n${spec.title}`);
  if (!hasCandidateOpId && !hasCandidateNote) return null;
  return { count: videos.length, shotSeconds: seconds };
}

// 取片时页面可能只显示提示词前 48 个字符，镜次和本镜动作必须先于共用设定。
function shotPrompts(text: string, count: number, lastSeconds: number): string[] {
  const parts = text.split(/^[ \t]*镜头[ \t]*(\d+)[ \t]*[:：]/mu);
  const common = parts[0]!.trim();
  const scripted = parts.length > 1;
  if (!common || (scripted && parts.length !== 1 + 2 * count)) {
    throw new AgentToolError("INVALID_INPUT", `请先写共用主体和场景，再按顺序给出 ${count} 行“镜头1：具体动作和运镜”。`);
  }
  const beats = [
    "用全景交代环境与主体的位置，开始主要动作",
    "中景跟随主体，展示动作的展开",
    "移近到关键细节，突出动作引起的变化",
    "从侧面跟拍，带出主体与环境的关系",
    "从近景平稳拉开，让运动轨迹完整显现",
    "低角度跟随动作，强调空间纵深",
    "缓推到主体近景，呈现动作的结果",
  ];
  const actions = new Set<string>();
  return Array.from({ length: count }, (_, index) => {
    const last = index === count - 1;
    const action = scripted ? parts[index * 2 + 2]!.trim()
      : last ? "完成主要动作，镜头放缓并在结果上停留" : beats[index];
    if (!action || actions.has(action) || (scripted && Number(parts[index * 2 + 1]) !== index + 1)) {
      throw new AgentToolError("INVALID_INPUT", "请从镜头1开始连续编号，每镜写明不同的动作和运镜。");
    }
    actions.add(action);
    const timing = last ? `前${lastSeconds}秒内完成本镜关键动作，随后自然延续。` : "留出下一镜可衔接的动作。";
    const prompt = `第${index + 1}镜，${action}\n${common}\n${timing}主体外观、场景光线与运动方向保持连续。`;
    if ([...prompt].length > 20_000) throw new AgentToolError("INVALID_INPUT", "Flow 单镜提示词超过 20000 字符，请精简后再准备整份提案。");
    return prompt;
  });
}

function previewNote(count: number, seconds: number, videoMode?: "edit" | "extend"): string {
  if (videoMode === "extend") {
    return `先看延伸原片（${count} 条，基于约 ${seconds} 秒源片向后延伸，成品时长以实测为准），等用户另行要求再剪辑或合并。`;
  }
  return `先看原片（${count} 条，每条 ${seconds} 秒），等用户另行要求再剪辑或合并。`;
}

function describeShots(
  intent: ToolProductionIntent,
  count: number,
  seconds: number,
  target?: number,
  videoMode?: "edit" | "extend",
): ToolProductionIntent {
  const preview = previewNote(count, seconds, videoMode);
  // 已展开的镜头只剩原片时长，重放时保留第一次记录的目标。
  if (intent.scope.endsWith(preview) || intent.title.endsWith(preview)) return intent;
  const note = videoMode !== undefined || target === undefined ? preview : `目标 ${target} 秒，${preview}`;
  const scope = `${intent.scope}\n${note}`;
  if ([...scope].length <= 2_000) return { ...intent, scope };
  const title = `${intent.title} · ${note}`;
  if ([...title].length <= 120) return { ...intent, title };
  throw new AgentToolError("INVALID_INPUT", "请精简制作范围或标题，为 Flow 原片数量和后续剪辑说明留出空间。");
}

// 只识别生成时随提案冻结的原片约定，历史成片和没有这项约定的旧提案沿用原行为。
export function flowOriginalPlan(spec: ProductionSpec) {
  const videos = spec.operations.filter(op => op.kind === "video" && op.model.providerId === "flow-browser");
  const first = videos[0];
  if (first?.kind !== "video" || spec.operations.some(op => op.kind === "render")) return null;
  const seconds = first.parameters.durationSeconds;
  const videoMode = first.parameters.videoMode;
  const preview = previewNote(videos.length, seconds, videoMode);
  const label = [spec.scope, spec.title].find(value => value?.endsWith(preview));
  if (label) {
    if (videoMode === "extend") {
      return {
        requestId: spec.requestSource.requestId,
        shotMs: seconds * 1000,
        targetMs: null,
      };
    }
    const target = /目标 (\d+) 秒，$/u.exec(label.slice(0, -preview.length));
    return {
      requestId: spec.requestSource.requestId,
      shotMs: seconds * 1000,
      targetMs: target && videos.length === spec.operations.length ? Number(target[1]) * 1000 : null,
    };
  }
  const candPreview = candidatePreviewNote(videos.length, seconds, true, videoMode);
  if ([spec.scope, spec.title].some(value => value?.endsWith(candPreview))) {
    // 单镜多候选原片同样受 Flow 剪辑授权保护，但绝不把候选数拼成多镜目标总时长。
    return {
      requestId: spec.requestSource.requestId,
      shotMs: seconds * 1000,
      targetMs: null,
    };
  }
  return null;
}

export function matchFlowOriginals(
  input: ToolRenderProject, text: string, plan: NonNullable<ReturnType<typeof flowOriginalPlan>>,
  shots: OperationRow[],
) {
  const { shotMs, targetMs } = plan;
  const op = input.operations[0];
  const params = op.parameters;
  if (targetMs === null || shots.length < 2 || Math.ceil(targetMs / shotMs) !== shots.length
    || input.operations.length !== 1 || op.inputs.length !== shots.length
    || params.assembly !== "mixed_concat" || params.segments.length !== shots.length || params.music || params.narration || params.subtitles) return null;

  // 仅按原目标自动分配。用户指定的剪点、分镜时长或严格区间仍逐毫秒校验。
  const instruction = text.normalize("NFKC").replace(/\s+/gu, "").replace(new RegExp(`${targetMs / 1000}(?:秒|s)`, "iu"), "");
  if (!/按(?:照)?原(?:定|来)?的?(?:目标|时长)/u.test(instruction)
    || /[\d秒帧:]|严格|精确|起止|区间|剪点|第[一二三四五六七八][镜段条]/u.test(instruction)) return null;

  for (const [i, segment] of params.segments.entries()) {
    const shot = shots[i]!;
    const ref = op.inputs[i]!;
    const blobId = shot.output_blob_id;
    const sameShot = ref.kind === "blob" ? ref.blobId === blobId : ref.kind === "artifact_revision" && ref.revisionId === shot.output_revision_id;
    if (!blobId || !sameShot
      || segment.kind !== "video" || segment.pictureSource || segment.inputSlot !== i || segment.startMs !== 0
      || segment.durationMs !== Math.min(shotMs, targetMs - i * shotMs)) return null;
  }
  return params;
}

export function alignFlowOriginals(
  input: ToolRenderProject, text: string, plan: NonNullable<ReturnType<typeof flowOriginalPlan>>,
  shots: OperationRow[], probes: ReadonlyMap<string, RenderFileProbe>,
): ToolRenderProject {
  const params = matchFlowOriginals(input, text, plan, shots);
  if (!params) return input;
  const segments = structuredClone(params.segments);
  let carry = 0;
  for (const [i, segment] of segments.entries()) {
    const facts = probes.get(shots[i]!.output_blob_id!);
    if (!facts?.ok || facts.kind !== "video") return input;
    const wanted = segment.durationMs + carry;
    segment.durationMs = Math.min(wanted, facts.videoDurationMs);
    carry = wanted - segment.durationMs;
    const fps = "frameRate" in facts ? facts.frameRate : null;
    if (carry && (typeof fps !== "number" || !Number.isFinite(fps) || fps <= 0 || carry > Math.ceil(1000 / fps))) return input;
  }
  if (carry) return input;
  return { ...input, operations: [{ ...input.operations[0], parameters: { ...params, segments } }] };
}

function prefixCandidatePrompt(video: Video, index: number, isFlow: boolean): Video["inputs"] {
  const mediaSlots = new Set<number>([
    ...videoImageSlots(video.parameters).map(item => item.slot),
    ...(video.parameters.sourceVideoSlot !== undefined ? [video.parameters.sourceVideoSlot] : []),
  ]);
  const textIndex = video.inputs.findIndex((_, slot) => !mediaSlots.has(slot));
  if (textIndex < 0) {
    if (isFlow) {
      throw new AgentToolError("INVALID_INPUT", "Flow 单镜多候选（2–4 版本）必须提供一份直接文字描述，以便 Frame 为各候选生成可区分的结果。");
    }
    return video.inputs;
  }
  const textInput = video.inputs[textIndex]!;
  if (textInput.kind !== "text") {
    if (isFlow) {
      throw new AgentToolError(
        "INVALID_INPUT",
        "Flow 单镜多候选（2–4 版本）需要为每个候选生成可区分的文字描述，否则 Frame 在 Flow 里无法准确区分同名结果、会导致首条扣分后后续候选失败；请先读取该文稿内容，再以直接文字描述提交多候选提案（单版本仍可直接引用文稿修订）。",
      );
    }
    return video.inputs;
  }
  const prefix = `候选${index + 1}：`;
  const nextText = textInput.text.startsWith(prefix) ? textInput.text : `${prefix}${textInput.text}`;
  if ([...nextText].length > 20_000) {
    throw new AgentToolError("INVALID_INPUT", "单镜多候选提示词超过 20000 字符上限，请精简后再准备提案。");
  }
  return video.inputs.map((item, slot) => (slot === textIndex ? { kind: "text" as const, text: nextText } : item)) as Video["inputs"];
}

function expandNonFlowCandidates(intent: ToolProductionIntent): ToolProductionIntent {
  const candidateOps = intent.operations.filter(
    (op): op is Video => op.kind === "video" && op.model.providerId !== "flow-browser" && (op.parameters.outputCount ?? 1) > 1,
  );
  if (!candidateOps.length) return intent;
  const video = candidateOps[0]!;
  const requestedCount = video.parameters.outputCount ?? 1;
  if (!Number.isInteger(requestedCount) || requestedCount < 2 || requestedCount > MAX_SINGLE_SHOT_CANDIDATES) {
    throw new AgentToolError("INVALID_INPUT", `单镜多候选仅支持 2–${MAX_SINGLE_SHOT_CANDIDATES} 个版本（outputCount=2..4）。`);
  }
  if (intent.operations.length !== 1) {
    throw new AgentToolError("INVALID_INPUT", "单镜多候选仅支持单条视频操作，不能与其他操作或混剪混在同一提案，避免歧义。");
  }
  if (video.operationId !== intent.finalOutput.operationId || video.outputSlot !== intent.finalOutput.outputSlot) {
    throw new AgentToolError("INVALID_INPUT", "多候选主输出必须指向本次视频操作的输出槽。");
  }
  const key = digestOf(intent.finalOutput).slice(0, 16);
  const { outputCount: _stripCount, ...baseParams } = video.parameters;
  const candidates = Array.from({ length: requestedCount }, (_, index): Video => {
    const id = `cand-${index + 1}-${key}`;
    return {
      ...video,
      ...(index === requestedCount - 1 ? {} : { operationId: id, outputSlot: `${id}-clip` }),
      inputs: prefixCandidatePrompt(video, index, false),
      parameters: baseParams,
    };
  }) as [Video, ...Video[]];
  return describeCandidates({ ...intent, operations: candidates }, requestedCount, video.parameters.durationSeconds, false);
}

export interface ExpandFlowVideoOptions {
  /** 从本地可信源片探测得到的权威源片整数秒（1..15），按 operationId 映射，仅用于 Flow sourceVideo edit/extend。 */
  sourceVideoSecondsByOpId?: ReadonlyMap<string, number>;
}

export function expandFlowVideo(intent: ToolProductionIntent, options?: ExpandFlowVideoOptions): ToolProductionIntent {
  const videos = intent.operations.filter((op): op is Video => op.kind === "video" && op.model.providerId === "flow-browser");
  if (!videos.length) return expandNonFlowCandidates(intent);
  if (intent.operations.some(op => op.kind === "render")) {
    throw new AgentToolError("INVALID_INPUT", "Flow 视频提案只生成原片，不能包含 render。等用户看过原片后另行要求剪辑或合并，再用已有原片本地剪辑。");
  }
  const video = videos[0]!;
  const profile = flowVideoProfile(video.model.modelId, FLOW_VIDEO_BASE_URL);
  if (!profile) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "指定的 Flow 视频型号不可用。");
  const longest = profile.video.durationSecondsMax;
  for (const op of videos) {
    const { parameters } = op;
    if (parameters.outputCount !== undefined) {
      if (!Number.isInteger(parameters.outputCount) || parameters.outputCount < 1 || parameters.outputCount > MAX_SINGLE_SHOT_CANDIDATES) {
        throw new AgentToolError("INVALID_INPUT", `Flow 单镜多候选仅支持 1–${MAX_SINGLE_SHOT_CANDIDATES} 个版本（默认 1，多版本仅支持 2–4）。`);
      }
      if (parameters.outputCount > 1 && intent.operations.length !== 1) {
        throw new AgentToolError("INVALID_INPUT", "单镜多候选仅支持单条视频操作，多操作提案中禁止设置 outputCount>1 以避免歧义。");
      }
    }
    const imageSlots = videoImageSlots(parameters);
    const withSourceVideo = hasFlowSourceVideo(parameters);
    if (withSourceVideo) {
      if (parameters.sourceVideoSlot !== 0 || (parameters.videoMode !== "edit" && parameters.videoMode !== "extend")) {
        throw new AgentToolError("INVALID_INPUT", "Flow 源视频编辑或延伸必须同时提供 sourceVideoSlot: 0 和 videoMode（edit/extend）。");
      }
      if (imageSlots.length > 0) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸不能与首尾帧或参考图混用。");
      }
      if (op.inputs.length !== 2 || op.inputs[0]?.kind === "operation_output" || op.inputs[0]?.kind === "text") {
        throw new AgentToolError("INVALID_INPUT", "Flow 源视频编辑或延伸必须把已有 MP4 放在 0 号槽、提示词放在 1 号槽。");
      }
    }
    if (imageSlots.length > 0) {
      if (parameters.referenceImageSlots && (parameters.firstFrameSlot !== undefined || parameters.lastFrameSlot !== undefined)) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 首尾帧与参考图不能混用。");
      }
      if (parameters.lastFrameSlot !== undefined && parameters.firstFrameSlot === undefined) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 尾帧须和首帧一起使用。");
      }
      if ((parameters.referenceImageSlots?.length ?? 0) > 3) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 每次最多使用 3 张参考图。");
      }
      const uniqueSlots = new Set(imageSlots.map(entry => entry.slot));
      if (
        uniqueSlots.size !== imageSlots.length
        || imageSlots.some(({ slot }) => !Number.isInteger(slot) || slot < 0 || slot >= op.inputs.length)
        || op.inputs.length !== imageSlots.length + 1
      ) {
        throw new AgentToolError("INVALID_INPUT", "请为每张参考图指定独立输入槽，并保留一份镜头提示词。");
      }
      if (imageSlots.some(({ slot }) => op.inputs[slot]?.kind === "operation_output")) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 仅支持已存在的图片作为首尾帧或参考图，不支持尚未生成的上游图片输出。");
      }
    }
  }
  const withHdBudget = (op: Video, durationSeconds: number): Video["parameters"] => {
    const hdMaxCredits = op.parameters.hdMaxCredits
      ?? flowVideoHdMaxCredits(op.model.modelId, durationSeconds, { sourceVideo: hasFlowSourceVideo(op.parameters) });
    return {
      ...op.parameters,
      durationSeconds,
      ...(hdMaxCredits !== null ? { hdMaxCredits } : {}),
    };
  };
  if (intent.operations.length !== 1) {
    const hasSrcVideo = videos.some(op => hasFlowSourceVideo(op.parameters));
    if (hasSrcVideo) {
      // 允许已展开的单镜源视频多候选幂等重入，拒绝非候选的多操作混搭。
      if (!isSingleShotCandidatePlan(intent) || !videos.every(op => hasFlowSourceVideo(op.parameters))) {
        throw new AgentToolError("INVALID_INPUT", "Flow 源视频编辑或延伸是单镜操作，请单独提交单条视频提案；合并剪辑请另一步进行。");
      }
      const mode = videos[0]!.parameters.videoMode;
      const updatedOps = intent.operations.map(op => {
        if (op.kind !== "video" || op.model.providerId !== "flow-browser") return op;
        const resolvedSeconds = options?.sourceVideoSecondsByOpId?.get(op.operationId) ?? op.parameters.durationSeconds;
        if (!Number.isInteger(resolvedSeconds) || resolvedSeconds < 1 || resolvedSeconds > longest) {
          throw new AgentToolError("INVALID_INPUT", `Flow 源视频编辑或延伸的源片时长须为 1–${longest} 整数秒。`);
        }
        return { ...op, parameters: withHdBudget(op, resolvedSeconds) };
      }) as ToolProductionIntent["operations"];
      const shotSeconds = (updatedOps[0] as Video).parameters.durationSeconds;
      return describeCandidates({ ...intent, operations: updatedOps }, videos.length, shotSeconds, true, undefined, mode);
    }
    // 显式操作图不重拆，保留各镜的输入和输出槽，并为新 Flow 镜头补齐默认高清预算上限。
    if (videos.some(op => op.parameters.durationSeconds !== longest)) {
      throw new AgentToolError("INVALID_INPUT", `多操作提案须逐镜声明 ${longest} 秒 Flow 原片。普通文生视频只传一个 video，写目标总秒数（1–120）。`);
    }
    if (!isSingleShotCandidatePlan(intent) && videos.length * longest > MAX_SECONDS) throw new AgentToolError("INVALID_INPUT", DURATION_ERROR);
    const updatedOps = intent.operations.map(op =>
      op.kind === "video" && op.model.providerId === "flow-browser"
        ? { ...op, parameters: withHdBudget(op, op.parameters.durationSeconds) }
        : op,
    ) as ToolProductionIntent["operations"];
    if (isSingleShotCandidatePlan(intent)) {
      return describeCandidates({ ...intent, operations: updatedOps }, videos.length, longest, true);
    }
    return describeShots({ ...intent, operations: updatedOps }, videos.length, longest);
  }
  const { durationSeconds: total } = video.parameters;
  const candidateCount = video.parameters.outputCount ?? 1;
  if (!Number.isInteger(total) || total < 1 || total > MAX_SECONDS) throw new AgentToolError("INVALID_INPUT", DURATION_ERROR);
  if (video.operationId !== intent.finalOutput.operationId || video.outputSlot !== intent.finalOutput.outputSlot) {
    throw new AgentToolError("INVALID_INPUT", "Flow 主输出必须指向本次视频操作的输出槽。");
  }
  const trustedSourceSeconds = hasFlowSourceVideo(video.parameters)
    ? options?.sourceVideoSecondsByOpId?.get(video.operationId)
    : undefined;
  const allowExtendTargetHint = Boolean(
    hasFlowSourceVideo(video.parameters)
    && video.parameters.videoMode === "extend"
    && trustedSourceSeconds !== undefined
    && total <= 30,
  );
  if (candidateCount > 1 && total > longest && !allowExtendTargetHint) {
    throw new AgentToolError("INVALID_INPUT", `单镜多候选仅支持 1–${longest} 秒单个镜头，不能与超过 ${longest} 秒的长片多镜自动拆分混用。`);
  }
  const buildSingleShotOrCandidates = (
    baseVideo: Video,
    clipSeconds: number,
    videoMode?: "edit" | "extend",
  ): ToolProductionIntent => {
    if (candidateCount === 1) {
      const shot: Video = {
        ...baseVideo,
        parameters: { ...withHdBudget(baseVideo, clipSeconds), outputCount: 1 },
      };
      return describeShots({ ...intent, operations: [shot] }, 1, clipSeconds, videoMode ? undefined : total, videoMode);
    }
    const key = digestOf(intent.finalOutput).slice(0, 16);
    const candidates = Array.from({ length: candidateCount }, (_, index): Video => {
      const id = `flow-cand-${index + 1}-${key}`;
      return {
        ...baseVideo,
        ...(index === candidateCount - 1 ? {} : { operationId: id, outputSlot: `${id}-clip` }),
        inputs: prefixCandidatePrompt(baseVideo, index, true),
        parameters: { ...withHdBudget(baseVideo, clipSeconds), outputCount: 1 },
      };
    }) as [Video, ...Video[]];
    return describeCandidates({ ...intent, operations: candidates }, candidateCount, clipSeconds, true, videoMode ? undefined : total, videoMode);
  };
  if (hasFlowSourceVideo(video.parameters)) {
    const mode = video.parameters.videoMode;
    if (mode === "edit" && total > longest) {
      throw new AgentToolError("INVALID_INPUT", `Flow 源视频编辑为单镜操作（源片最长 ${longest} 秒），不支持自动拆成多镜。`);
    }
    if (mode === "extend" && !allowExtendTargetHint && total > longest) {
      throw new AgentToolError("INVALID_INPUT", `Flow 源视频延伸为单镜操作（源片最长 ${longest} 秒），不支持自动拆成多镜。`);
    }
    const promptInput = video.inputs[1];
    if (!promptInput || (promptInput.kind !== "text" && promptInput.kind !== "artifact_revision")) {
      throw new AgentToolError("INVALID_INPUT", "Flow 源视频编辑或延伸的 1 号槽必须是文字或文稿提示词。");
    }
    const resolvedSeconds = trustedSourceSeconds ?? total;
    if (!Number.isInteger(resolvedSeconds) || resolvedSeconds < 1 || resolvedSeconds > longest) {
      throw new AgentToolError("INVALID_INPUT", `Flow 源视频编辑或延伸的源片时长须为 1–${longest} 整数秒。`);
    }
    return buildSingleShotOrCandidates(video, resolvedSeconds, mode);
  }
  const imageSlots = videoImageSlots(video.parameters);
  const count = Math.ceil(total / longest);
  if (imageSlots.length > 0) {
    if ((video.parameters.firstFrameSlot !== undefined || video.parameters.lastFrameSlot !== undefined) && count > 1) {
      throw new AgentToolError("INVALID_INPUT", `Flow 首尾帧仅用于单镜（1–${longest} 秒）；多镜请改用参考图（1–3 张）或显式列出每镜输入。`);
    }
    const designated = new Set(imageSlots.map(entry => entry.slot));
    const textIndex = video.inputs.findIndex((_, slot) => !designated.has(slot));
    const source = textIndex >= 0 ? video.inputs[textIndex] : undefined;
    if (!source || (source.kind !== "text" && !(count === 1 && source.kind === "artifact_revision"))) {
      throw new AgentToolError("INVALID_INPUT", "自动分镜需要一份文本提示词。含修订或其他输入时请明确列出每镜输入。");
    }
    if (count === 1) return buildSingleShotOrCandidates(video, longest);
    const prompts = count > 1 && source.kind === "text" ? shotPrompts(source.text, count, total - (count - 1) * longest) : null;
    const key = digestOf(intent.finalOutput).slice(0, 16);
    const shots = Array.from({ length: count }, (_, index): Video => {
      const id = `flow-shot-${index + 1}-${key}`;
      const shotInputs = prompts
        ? (video.inputs.map((item, slot) => (slot === textIndex ? { kind: "text" as const, text: prompts[index]! } : item)) as Video["inputs"])
        : video.inputs;
      return {
        ...video,
        ...(index === count - 1 ? {} : { operationId: id, outputSlot: `${id}-clip` }),
        inputs: shotInputs,
        parameters: { ...withHdBudget(video, longest), outputCount: 1 },
      };
    }) as [Video, ...Video[]];
    return describeShots({ ...intent, operations: shots }, count, longest, total);
  }
  const source = video.inputs[0];
  if (video.inputs.length !== 1 || (source.kind !== "text" && !(count === 1 && source.kind === "artifact_revision"))) {
    throw new AgentToolError("INVALID_INPUT", "自动分镜需要一份文本提示词。含修订或其他输入时请明确列出每镜输入。");
  }
  if (count === 1) return buildSingleShotOrCandidates(video, longest);
  const prompts = count > 1 && source.kind === "text" ? shotPrompts(source.text, count, total - (count - 1) * longest) : null;
  const key = digestOf(intent.finalOutput).slice(0, 16);
  const shots = Array.from({ length: count }, (_, index): Video => {
    // 末镜沿用调用方的主输出，其他镜头各有独立的产物修订。
    const id = `flow-shot-${index + 1}-${key}`;
    return {
      ...video, ...(index === count - 1 ? {} : { operationId: id, outputSlot: `${id}-clip` }),
      inputs: prompts ? [{ kind: "text", text: prompts[index]! }] : video.inputs,
      parameters: { ...withHdBudget(video, longest), outputCount: 1 },
    };
  }) as [Video, ...Video[]];
  return describeShots({ ...intent, operations: shots }, count, longest, total);
}
