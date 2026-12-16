import type { ProductionSpec, ToolOperationRequest, ToolProductionIntent, ToolRenderProject } from "../../shared/agent/generated/contracts.js";
import type { RenderFileProbe } from "./artifact-store.js";
import { AgentToolError } from "./errors.js";
import { FLOW_VIDEO_BASE_URL, flowVideoHdMaxCredits, flowVideoProfile } from "./media-config.js";
import type { OperationRow } from "./production-store.js";
import { digestOf } from "./util.js";
import { videoImageSlots } from "./video-image-inputs.js";

const MAX_SECONDS = 120;
const DURATION_ERROR = "Flow 视频目标时长支持 1–120 整数秒。超长请先说明 120 秒上限，不要截短或先生成一部分。";
type Video = Extract<ToolOperationRequest, { kind: "video" }>;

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

function previewNote(count: number, seconds: number): string {
  return `先看原片（${count} 条，每条 ${seconds} 秒），等用户另行要求再剪辑或合并。`;
}

function describeShots(intent: ToolProductionIntent, count: number, seconds: number, target?: number): ToolProductionIntent {
  const preview = previewNote(count, seconds);
  // 已展开的镜头只剩原片时长，重放时保留第一次记录的目标。
  if (intent.scope.endsWith(preview) || intent.title.endsWith(preview)) return intent;
  const note = target === undefined ? preview : `目标 ${target} 秒，${preview}`;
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
  const preview = previewNote(videos.length, seconds);
  const label = [spec.scope, spec.title].find(value => value?.endsWith(preview));
  if (!label) return null;
  const target = /目标 (\d+) 秒，$/u.exec(label.slice(0, -preview.length));
  return {
    requestId: spec.requestSource.requestId,
    shotMs: seconds * 1000,
    targetMs: target && videos.length === spec.operations.length ? Number(target[1]) * 1000 : null,
  };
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

export function expandFlowVideo(intent: ToolProductionIntent): ToolProductionIntent {
  const videos = intent.operations.filter((op): op is Video => op.kind === "video" && op.model.providerId === "flow-browser");
  if (!videos.length) return intent;
  if (intent.operations.some(op => op.kind === "render")) {
    throw new AgentToolError("INVALID_INPUT", "Flow 视频提案只生成原片，不能包含 render。等用户看过原片后另行要求剪辑或合并，再用已有原片本地剪辑。");
  }
  const video = videos[0]!;
  const profile = flowVideoProfile(video.model.modelId, FLOW_VIDEO_BASE_URL);
  if (!profile) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "指定的 Flow 视频型号不可用。");
  const longest = profile.video.durationSecondsMax;
  for (const { parameters } of videos) {
    if (videoImageSlots(parameters).length) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 不支持首尾帧或参考图，不能丢图生成。");
    if (parameters.outputCount !== undefined && parameters.outputCount !== 1) {
      throw new AgentToolError("INVALID_INPUT", "Flow 每镜只接受单份输出，不能按镜头扩增多份生成。");
    }
  }
  const withHdBudget = (op: Video, durationSeconds: number): Video["parameters"] => {
    const hdMaxCredits = op.parameters.hdMaxCredits ?? flowVideoHdMaxCredits(op.model.modelId, durationSeconds);
    return {
      ...op.parameters,
      durationSeconds,
      ...(hdMaxCredits !== null ? { hdMaxCredits } : {}),
    };
  };
  if (intent.operations.length !== 1) {
    // 显式操作图不重拆，保留各镜的输入和输出槽，并为新 Flow 镜头补齐默认高清预算上限。
    if (videos.some(op => op.parameters.durationSeconds !== longest)) {
      throw new AgentToolError("INVALID_INPUT", `多操作提案须逐镜声明 ${longest} 秒 Flow 原片。普通文生视频只传一个 video，写目标总秒数（1–120）。`);
    }
    if (videos.length * longest > MAX_SECONDS) throw new AgentToolError("INVALID_INPUT", DURATION_ERROR);
    const updatedOps = intent.operations.map(op =>
      op.kind === "video" && op.model.providerId === "flow-browser"
        ? { ...op, parameters: withHdBudget(op, op.parameters.durationSeconds) }
        : op,
    ) as ToolProductionIntent["operations"];
    return describeShots({ ...intent, operations: updatedOps }, videos.length, longest);
  }
  const { durationSeconds: total } = video.parameters;
  if (!Number.isInteger(total) || total < 1 || total > MAX_SECONDS) throw new AgentToolError("INVALID_INPUT", DURATION_ERROR);
  if (video.operationId !== intent.finalOutput.operationId || video.outputSlot !== intent.finalOutput.outputSlot) {
    throw new AgentToolError("INVALID_INPUT", "Flow 主输出必须指向本次视频操作的输出槽。");
  }
  const source = video.inputs[0];
  const count = Math.ceil(total / longest);
  if (video.inputs.length !== 1 || (source.kind !== "text" && !(count === 1 && source.kind === "artifact_revision"))) {
    throw new AgentToolError("INVALID_INPUT", "自动分镜需要一份文本提示词。含修订或其他输入时请明确列出每镜输入。");
  }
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
