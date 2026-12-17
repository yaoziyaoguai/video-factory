import { useState } from "react";
import { ChevronRight, FileText, Film, Image, AudioLines, Sparkles, MessageCircle, Scissors, Upload } from "lucide-react";
import type { ArtifactHead } from "./api.js";
import type { PendingUpload } from "./useComposerUploads.js";
import type { Work } from "../../shared/agent/generated/contracts.js";
import { buildDuplicateVideoReviewPrefixes } from "./work-workbench-model.js";

export function ArtifactIcon({ kind }: { kind: ArtifactHead["kind"] }) {
  const Icon = kind === "video" ? Film : kind === "image" ? Image : kind === "audio" ? AudioLines : FileText;
  return <Icon aria-hidden="true" />;
}

export const artifactLabel = (kind: ArtifactHead["kind"]) => ({ prompt: "Prompt", script: "脚本", analysis: "分析", storyboard: "分镜", image: "图片", video: "视频", audio: "音频", project: "工程", file: "文件" }[kind] ?? "内容");

export const REVIEW_ROLE_LABELS = {
  content: "内容", plan: "方案", character: "角色", scene: "场景", storyboard: "分镜",
  voice: "配音", music: "音乐", clip: "片段", video: "成片", subtitle: "字幕", other: "素材",
} as const;

// 归属派生标签：被某个审阅事项引用的产物按角色称呼（同作品同名独立视频复用稳定前置序「成片 1」「成片 2」）；
// 其余产物沿用 kind 标签。同一产物先后承担多个角色时取最新归属（后面的覆盖前面的）。
export function stageOwnedLabel(works: readonly Work[], artifact: ArtifactHead): string {
  let owned: string | null = null;
  for (const work of works) {
    const videoPrefixes = buildDuplicateVideoReviewPrefixes(work);
    for (const group of work.reviewGroups) for (const item of group.items) {
      for (const source of [item.draft, item.approved]) {
        if (source?.kind === "artifact_revision" && source.artifactId === artifact.id) {
          owned = videoPrefixes.get(`${group.id}:${item.id}`) ?? REVIEW_ROLE_LABELS[item.role];
        }
      }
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
    <p>说说你想做的视频，也可以发来素材让我剪。</p>
    <div className="agent-examples">{examples.map((text, index) => <button type="button" key={text} onClick={() => onChoose(text)}>
      <span className="agent-example-index" aria-hidden="true">{index === 0 ? <MessageCircle /> : index === 1 ? <FileText /> : <Scissors />}</span>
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

const waveform = Array.from({ length: 89 }, (_, i) => {
  const h = 1 + Math.abs(Math.sin(i * .41) * Math.cos(i * 1.39)) * 8;
  return `M${19 + i * 4} ${(126-h).toFixed(1)}v${(2*h).toFixed(1)}`;
}).join("");

// 空舞台提示与对话框上方上传状态同步，每态单句，避免未就绪时诱导发送。
function describeEmptyStageUpload({
  files,
  pending,
  hasPendingRecovery,
  storageUnreadable,
  autoSendArmed,
  canSend,
  chatHidden,
}: {
  files: number;
  pending: readonly Pick<PendingUpload, "phase">[];
  hasPendingRecovery: boolean;
  storageUnreadable: boolean;
  autoSendArmed: boolean;
  canSend: boolean;
  chatHidden: boolean;
}): string {
  if (storageUnreadable) return "无法读取附件草稿，请恢复浏览器本地存储后重试。";
  if (hasPendingRecovery) {
    return chatHidden ? "有素材待核对，请先展开「对话」继续或移除。" : "有素材待核对，请在对话框上方继续或移除。";
  }
  const uploading = pending.some(job => job.phase === "uploading" || job.phase === "queued");
  const selected = pending.some(job => job.phase === "selected");
  const failed = pending.some(job => job.phase === "failed");
  if (uploading) {
    if (failed) {
      return chatHidden ? "部分素材失败，等传输结束后展开「对话」重试或移除。" : "部分素材失败，等传输结束后在对话中重试或移除。";
    }
    if (selected) {
      return chatHidden ? "上传中，新增素材请等传输结束后展开「对话」确认。" : "上传中，新增素材请等传输结束后在对话框上方确认。";
    }
    if (autoSendArmed) return "传完会自动发送，无需再点。";
    if (!canSend) return "上传中，发送前请先配置文本模型。";
    return chatHidden ? "上传中，可展开「对话」先写要求，点「传完发」。" : "上传中，可以先写要求，点「传完发」。";
  }
  if (selected) {
    return chatHidden ? "先展开「对话」，在输入框上方确认上传。" : "先在对话框上方确认上传。";
  }
  if (failed) {
    return chatHidden ? "有素材上传失败，请展开「对话」重试或移除。" : "有素材上传失败，请在对话中重试或移除。";
  }
  if (files > 0) {
    return chatHidden
      ? "素材已就绪。展开「对话」说说想怎么做，发送后开始处理。"
      : "素材已就绪。在对话里说说想怎么做，发送后开始处理。";
  }
  return "在对话里说说想法，或拖入视频、参考图和音频。";
}

export function FrameEmptyPreview({
  onAttach,
  files = 0,
  disabled,
  pending = [],
  hasPendingRecovery = false,
  storageUnreadable = false,
  autoSendArmed = false,
  canSend = true,
  chatHidden = false,
}: {
  onAttach?: (files?: File[]) => void;
  files?: number;
  disabled?: boolean;
  pending?: readonly Pick<PendingUpload, "phase">[];
  hasPendingRecovery?: boolean;
  storageUnreadable?: boolean;
  autoSendArmed?: boolean;
  canSend?: boolean;
  chatHidden?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const active = hover && onAttach && !disabled;
  return <div className="agent-empty-workspace" data-drop={active || undefined}
    onDragOver={e => {
      if (!e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = disabled || !onAttach ? "none" : "copy";
      setHover(true);
    }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHover(false); }}
    onDrop={e => {
      setHover(false);
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      if (!disabled) onAttach?.(Array.from(e.dataTransfer.files));
    }}>
    <svg className="agent-contact-sheet" viewBox="0 0 390 151" aria-hidden="true">
      <rect x="1" y="1" width="388" height="149" rx="15" fill="#0b0d11" stroke="#303238" />
      <path d="M16 17H375" stroke="#666c76" strokeWidth="5" strokeDasharray="1 8" />
      <svg x="16" y="31" width="358" height="80" viewBox="0 0 358 80">
        <rect width="358" height="80" fill="#434a54" />
        <circle cx="221" cy="26" r="15" fill="#f4f5f7" />
        <path d="M0 30 41 7 70 32 97 20 144 48 182 27 217 46 239 40 289 18 309 30 358 3V80H0" fill="#747c86" />
        <path d="M0 10 65 48 97 37 162 58 195 47 220 53 275 36 298 40 358 20V80H0" fill="#2a3039" />
        <path d="M0 58H358V80H0" fill="#606974" />
        <path d="M213 60h17m-22 4h28m-19 4h10m-16 4h20" stroke="#dfe3e9" strokeLinecap="round" />
        <path d="M0 33 27 51 106 66 29 73 4 80H0M358 39 300 61 247 67 304 72 327 80H358" fill="#11151b" />
        <path d="M157 58h25l-5 5h-15zm14-2V35l-12 21z" fill="#fbfbfc" />
        <path d="M112 0V80M246 0V80" stroke="#0b0d11" strokeWidth="5" />
      </svg>
      <path d={waveform} stroke="#818895" strokeWidth="2" />
      <g className="sheet-playhead"><path d="M185 10h10v7l-5 5-5-5z" fill="currentColor" /><path d="M190 20V139" stroke="currentColor" strokeWidth="1.5" /></g>
    </svg>
    <h2>{active ? "松开，添加到当前对话" : files ? `已选择 ${files} 件素材` : "有个想法就能做视频"}</h2>
    {onAttach && !disabled ? <>
      <p>{describeEmptyStageUpload({ files, pending, hasPendingRecovery, storageUnreadable, autoSendArmed, canSend, chatHidden })}</p>
      <button className="agent-stage-attach" type="button" onClick={() => onAttach()}><Upload aria-hidden="true" />{files ? "继续添加素材" : "选择素材"}</button>
    </> : <p>脚本、片段和成片会显示在这里。</p>}
  </div>;
}
