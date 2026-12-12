import { ChevronRight, FileText, Film, Image, AudioLines, Sparkles } from "lucide-react";
import type { ArtifactHead } from "./api.js";
import type { Work } from "../../shared/agent/generated/contracts.js";

export function ArtifactIcon({ kind }: { kind: ArtifactHead["kind"] }) {
  const Icon = kind === "video" ? Film : kind === "image" ? Image : kind === "audio" ? AudioLines : FileText;
  return <Icon aria-hidden="true" />;
}

export const artifactLabel = (kind: ArtifactHead["kind"]) => ({ prompt: "Prompt", script: "脚本", analysis: "分析", storyboard: "分镜", image: "图片", video: "视频", audio: "音频", project: "工程", file: "文件" }[kind] ?? "内容");

export const REVIEW_ROLE_LABELS = {
  content: "内容", plan: "方案", character: "角色", scene: "场景", storyboard: "分镜",
  voice: "配音", music: "音乐", clip: "片段", video: "成片", subtitle: "字幕", other: "素材",
} as const;

// 归属派生标签：被某个审阅事项引用的产物按角色称呼；其余产物沿用 kind 标签。
// 同一产物先后承担多个角色时取最新归属（后面的覆盖前面的）。
export function stageOwnedLabel(works: readonly Work[], artifact: ArtifactHead): string {
  let owned: string | null = null;
  for (const work of works) for (const group of work.reviewGroups) for (const item of group.items) {
    for (const source of [item.draft, item.approved]) {
      if (source?.kind === "artifact_revision" && source.artifactId === artifact.id) owned = REVIEW_ROLE_LABELS[item.role];
    }
  }
  return owned ?? artifactLabel(artifact.kind);
}

export function FrameWelcome({ simulated = false, onChoose }: { simulated?: boolean; onChoose: (text: string) => void }) {
  // 离线替身装配把演示口令放进首屏示例，开箱即可建立多作品总览；在线装配不受影响。
  const examples = [...(simulated ? ["演示多作品总览与审片工作台"] : []),
    "我想做一条视频，先一起聊聊想法", "帮我写三种不同方向的 Prompt，先不要制作", "把我上传的视频剪掉开头 3 秒，保留原声"];
  return <div className="agent-welcome">
    <span className="agent-intro-mark"><Sparkles aria-hidden="true" /></span>
    <h2>今天，想一起做些什么？</h2>
    <p>聊想法、看作品、改一改。<br />事情可以一件件来，也可以交错着做。</p>
    <div className="agent-examples">{examples.map((text, index) => <button type="button" key={text} onClick={() => onChoose(text)}>
      <span className="agent-example-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
      <span>{text}</span><ChevronRight aria-hidden="true" />
    </button>)}</div>
  </div>;
}

// 切换已有会话快照未落定前的轻量骨架：避免短暂误闪欢迎页或空作品中心。
export function ConversationSkeleton() {
  return <div className="agent-skeleton-thread" role="status" aria-label="正在加载会话内容">
    <span className="agent-skeleton-line w-40" />
    <span className="agent-skeleton-bubble" />
    <span className="agent-skeleton-line w-75" />
    <span className="agent-skeleton-line w-60" />
  </div>;
}

export function StageSkeleton() {
  return <div className="agent-skeleton-stage" role="status" aria-label="正在加载作品区">
    <div className="agent-skeleton-bar" />
    <div className="agent-skeleton-card" />
    <div className="agent-skeleton-card short" />
  </div>;
}

// 空态时间线监视舱：三帧现代分镜与音画波形示意（零点阵背景、零复古纸边）。
export function FrameEmptyPreview() {
  return <div className="agent-empty-workspace">
    <div className="agent-empty-visual" aria-hidden="true">
      <svg className="agent-contact-sheet" viewBox="0 0 360 118">
        <rect className="sheet-base" x="2" y="2" width="356" height="114" rx="12" />
        <g className="sheet-frame">
          <rect x="16" y="18" width="100" height="56" rx="5" />
          <path className="sheet-glyph" d="M26 32h72M26 44h52M26 56h64" />
          <text x="16" y="92">01 · SCRIPT</text>
        </g>
        <g className="sheet-frame">
          <rect x="130" y="18" width="100" height="56" rx="5" />
          <path className="sheet-glyph" d="M130 56h100" />
          <circle className="sheet-glyph" cx="208" cy="32" r="5" />
          <rect className="sheet-subject" x="148" y="34" width="28" height="18" rx="3" />
          <text x="130" y="92">02 · SCENE</text>
        </g>
        <g className="sheet-frame">
          <rect x="244" y="18" width="100" height="56" rx="5" />
          <path className="sheet-glyph" d="M254 58V42h7v16h7V32h7v26h7V45h7v13h7V30h7v28h7V43h7v15h7V36h7v22" />
          <text x="244" y="92">03 · TIMELINE</text>
        </g>
      </svg>
    </div>
    <span className="agent-empty-divider" aria-hidden="true" />
    <h2>聊着聊着，作品就有了形状。</h2>
    <p>脚本、分析和不同的作品，都留在这里。</p>
  </div>;
}
