import "./social-publish-trigger.css";
import { lazy, Suspense, useRef, useState } from "react";
import { revisionFileName } from "../../shared/agent/download-name.js";
import { Download, Share2 } from "lucide-react";
import type { ArtifactRevision, RevisionRef } from "../../shared/agent/generated/contracts.js";
import { blobUrl } from "./review-content.js";
import { subtitleDownloadUrl } from "./review-edits.js";

const loadSocialPublishDrawer = () => import("./SocialPublishDrawer.js");
const LazySocialPublishDrawer = lazy(() =>
  loadSocialPublishDrawer().then(mod => ({ default: mod.SocialPublishDrawer })),
);

const timelines = [["fcpxml", "Final Cut Pro XML"], ["otio", "OpenTimelineIO"], ["jianying", "剪映草稿"]] as const;

export function RevisionExports({ title, revision, mainProject, projects = [], finalized = false, hideDirectDownload = false }: {
  title?: string | undefined; revision: ArtifactRevision; mainProject?: RevisionRef | null | undefined; projects?: RevisionRef[] | undefined; finalized?: boolean | undefined; hideDirectDownload?: boolean | undefined;
}) {
  const [publishOpen, setPublishOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { content, creationBinding, runId } = revision;
  const media = content.format === "media" ? content : null;
  const isMarkdown = content.format === "markdown";
  const isImageSet = content.format === "image_set";
  const canSocialPublish = Boolean(
    !revision.archivedAt
    && (
      (media && (media.mimeType.startsWith("video/") || media.mimeType.startsWith("image/") || media.mimeType.startsWith("audio/")))
      || isMarkdown
      || isImageSet
    ),
  );
  const documentBaseUrl = isMarkdown
    ? `/api/agent/v1/artifacts/${encodeURIComponent(revision.artifactId)}/revisions/${encodeURIComponent(revision.revisionId)}/document`
    : null;
  const imageSetZipUrl = isImageSet
    ? `/api/agent/v1/artifacts/${encodeURIComponent(revision.artifactId)}/revisions/${encodeURIComponent(revision.revisionId)}/images.zip`
    : null;
  const hasDocumentExports = Boolean(isMarkdown && !hideDirectDownload);
  const filename = media && revisionFileName(media.upload?.fileName ?? title ?? "Frame", revision, media.mimeType);
  const primary = content.format === "project" ? revision : creationBinding?.projectRevision ?? mainProject;
  const all = new Map<string, RevisionRef>();
  if (primary) all.set(primary.revisionId, primary);
  for (const ref of [...(creationBinding?.projectRevisions ?? []), ...projects]) all.set(ref.revisionId, ref);
  const publishTrigger = canSocialPublish ? (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="frame-social-publish-trigger"
        aria-haspopup="dialog"
        aria-expanded={publishOpen}
        onMouseEnter={() => { void loadSocialPublishDrawer(); }}
        onFocus={() => { void loadSocialPublishDrawer(); }}
        onClick={() => setPublishOpen(true)}
      >
        <Share2 aria-hidden="true" />
        国内分发
      </button>
      {publishOpen ? (
        <Suspense fallback={null}>
          <LazySocialPublishDrawer
            artifactId={revision.artifactId}
            revisionId={revision.revisionId}
            revisionNumber={revision.revisionNumber}
            fallbackTitle={title}
            fallbackFinalized={finalized}
            onClose={() => {
              setPublishOpen(false);
              triggerRef.current?.focus();
            }}
          />
        </Suspense>
      ) : null}
    </>
  ) : null;
  const hasMediaSecondaryMenu = Boolean(
    media?.subtitles
    || (media?.mimeType.startsWith("video/") && runId)
    || all.size > 0,
  );
  if (media && !finalized && !hasMediaSecondaryMenu) {
    if (hideDirectDownload && !canSocialPublish) return null;
    const directLink = !hideDirectDownload ? (
      <a className="frame-direct-download" href={`${blobUrl(media.blobId)}?download=1`} download={filename ?? undefined}>
        <Download aria-hidden="true" />
        下载文件
      </a>
    ) : null;
    if (!canSocialPublish) return directLink;
    return (
      <span className="frame-export-bar">
        {directLink}
        {publishTrigger}
      </span>
    );
  }
  const hasDirectDownload = Boolean(!hideDirectDownload && (media || isImageSet));
  const hasSecondaryExports = Boolean(
    hasDocumentExports
    || media?.subtitles
    || (media?.mimeType.startsWith("video/") && runId)
    || all.size > 0
    || (media && finalized && !runId),
  );
  if (!hasDirectDownload && !hasSecondaryExports && !canSocialPublish) return null;
  return <span className="frame-export-bar">
    {media && !hideDirectDownload ? <a className="frame-direct-download" download={filename ?? undefined} href={`${blobUrl(media.blobId)}?download=1`}><Download aria-hidden="true" />{media.mimeType === "video/mp4" ? "下载 MP4 成片" : "下载原始文件"}</a> : null}
    {isImageSet && imageSetZipUrl && !hideDirectDownload ? <a className="frame-direct-download" download href={imageSetZipUrl}><Download aria-hidden="true" />打包下载套图 (.zip)</a> : null}
    {hasSecondaryExports ? <details className="frame-export-menu" onToggle={event => {
      if (event.currentTarget.open) event.currentTarget.querySelector(".frame-export-links")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }} onKeyDown={event => {
      if (event.key === "Escape") { event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); }
    }}>
      <summary><Download aria-hidden="true" />导出</summary>
      <div className="frame-export-links" aria-label="当前版本的导出文件">
        {/* 工程包、文稿与字幕的服务器响应携带 attachment，用原生 download 触发直下，避免空新标签页残留。 */}
        {hasDocumentExports && documentBaseUrl ? <><a download href={`${documentBaseUrl}?format=docx`}>下载 Word (.docx)</a><a download href={`${documentBaseUrl}?format=wechat_html`}>下载公众号 HTML</a><a download href={`${documentBaseUrl}?format=md`}>下载 Markdown (.md)</a></> : null}
        {media?.subtitles ? <><a download href={subtitleDownloadUrl(revision,"srt")}>下载 SRT</a><a download href={subtitleDownloadUrl(revision,"vtt")}>下载 VTT</a><a download href={subtitleDownloadUrl(revision,"lrc")}>下载 LRC</a></> : null}
        {media?.mimeType.startsWith("video/") && runId ? timelines.map(([format, label]) => <a key={format} download href={`/api/agent/v1/runs/${encodeURIComponent(runId)}/export?format=${format}&revisionId=${encodeURIComponent(revision.revisionId)}`}>{label} 工程包</a>) : null}
        {[...all.values()].map((ref, index) => {
          const boundRun = content.format !== "project" && primary?.revisionId === ref.revisionId ? runId : null;
          const link = `/api/agent/v1/artifacts/${encodeURIComponent(ref.artifactId)}/revisions/${encodeURIComponent(ref.revisionId)}/archive.zip`;
          const name = all.size === 1 ? "工程 ZIP（含署名）" : primary?.revisionId === ref.revisionId ? "主工程 ZIP（含署名）" : `来源工程 ${primary ? index : index + 1} ZIP（含署名）`;
          return <a download key={ref.revisionId} href={link + (boundRun ? "?runId=" + encodeURIComponent(boundRun) : "")}>{name}</a>;
        })}
        {media && finalized && !runId ? <small>未记录这版成片的制作来源，无法导出剪辑时间线。</small> : null}
      </div>
    </details> : null}
    {publishTrigger}
  </span>;
}
