import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import { motion } from "motion/react";
import { ArrowLeft, ArrowUpRight, Search, X } from "lucide-react";
import { agentApi, type ArtifactRevision, type LibraryVideo } from "./api.js";
import type { ContentSource, LibraryMaterial, LibraryProjectFile, ReviewInput } from "../../shared/agent/generated/contracts.js";
import type { LibraryPick } from "./workspace-state.js";
import { MarkdownBody, MarkdownText } from "./markdown.js";
import { AudioSummaryView } from "./AudioSummaryView.js";
import { MediaPreview, ProjectFileDisclosure, RevisionBody } from "./ProductionCards.js";
import { RevisionCover } from "./RevisionCover.js";
import { blobUrl, useNearViewport, useStageRevision } from "./review-content.js";
import { describeDeliveryFacts } from "./work-workbench-model.js";
import "./work-library.css";

// 作品库（§6）：只收用户定稿的最终视频，条目身份是 video.revisionId；
// 列表只给缩略图/标题/定稿时间，详情给播放/下载、采用的文稿与方案、回到对话。
// 不放认可按钮、预算卡或技术字段；来源缺失就标“未记录”，不拿当前稿补齐。

// G4-2 带入对话：勾选的是定稿当时的留存素材/封存工程文件，只随下一条消息带入，不是采用清单。
const MATERIAL_KIND_LABEL: Record<LibraryMaterial["kind"], string> = { image: "图片", audio: "音频", video: "视频", script: "脚本", prompt: "Prompt", analysis: "分析", project: "工程" };

// §11.7 来源3/8/9：勾选构造与工程分组在库详情页和输入框选择弹层共用，保持同一接受键集合。
function libraryFileGroups(entry: LibraryVideo): { files: LibraryProjectFile[]; main: boolean }[] {
  return entry.projectFiles.reduce<{ files: LibraryProjectFile[]; main: boolean }[]>((groups, file) => {
    const last = groups.at(-1);
    if (last && last.files[0]!.project.revisionId === file.project.revisionId) last.files.push(file);
    else groups.push({ files: [file], main: file.project.revisionId === entry.project?.revisionId });
    return groups;
  }, []);
}

const materialPickKey = (source: LibraryMaterial["source"]) => "kind" in source
  ? `r:${source.runId}:${source.operationId}:${source.inputIndex}:${source.blobId}`
  : `m:${source.artifactId}:${source.revisionId}`;

function formatMaterialChipLabel(material: LibraryMaterial): string {
  // 去掉服务端来源串尾部冗余的“（现名）（提供给工程）”括号堆叠，仅保留清晰名称 + 类型标签。
  const base = material.label
    .replace(/（现名）（提供给工程）$/, "")
    .replace(/（提供给工程）$/, "")
    .trim();
  return `${base || material.label}（${MATERIAL_KIND_LABEL[material.kind]}）`;
}

const seconds = (ms?: number | null) => ms == null ? "" : ` · ${ms / 1000} 秒`;

function buildLibraryPicks(entry: LibraryVideo, pickedKeys: string[]): LibraryPick[] {
  const fileGroups = libraryFileGroups(entry);
  return [
    ...(pickedKeys.includes("final") ? [{ label: `${entry.title} · 定稿成片${seconds(entry.durationMs)}`,
      selection: { sourceVideo: entry.video, source: { kind: "finalized_video" as const } } }] : []),
    ...entry.materials
      .filter(material => pickedKeys.includes(materialPickKey(material.source)))
      .map(material => ({
        label: formatMaterialChipLabel(material) + seconds(material.durationMs),
        selection: { sourceVideo: entry.video, source: "kind" in material.source ? material.source
          : { kind: "artifact_revision" as const, artifactId: material.source.artifactId, revisionId: material.source.revisionId } },
      })),
    ...entry.projectFiles
      .filter(file => pickedKeys.includes(`f:${file.project.revisionId}:${file.relativePath}`))
      .map(file => ({
        label: fileGroups.length > 1 ? `${file.relativePath}（${file.project.revisionId === entry.project?.revisionId ? "主工程" : "来源工程"}）` : file.relativePath,
        selection: { sourceVideo: entry.video, source: { kind: "project_file" as const, project: file.project, relativePath: file.relativePath } },
      })),
  ];
}

function formatFinalized(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

interface LoadState { phase: "loading" | "ready" | "failed"; items: LibraryVideo[]; nextCursor: string | null }

function mergeLibraryPages(current: LibraryVideo[], incoming: LibraryVideo[]): LibraryVideo[] {
  const revisions = new Map(current.map(item => [item.video.revisionId, item]));
  for (const item of incoming) revisions.set(item.video.revisionId, item);
  return Array.from(revisions.values());
}

export function WorkLibrary({ onBringIn, bringTarget }: { onBringIn: (picks: LibraryPick[]) => void; bringTarget: "current" | "new" }) {
  const [load, setLoad] = useState<LoadState>({ phase: "loading", items: [], nextCursor: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState("");
  const [openRevisionId, setOpenRevisionId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<"recent" | "title">("recent");
  const [revisionCache, setRevisionCache] = useState<Record<string, ArtifactRevision>>({});
  const cacheRevision = useCallback((revision: ArtifactRevision) => {
    const key = `${revision.artifactId}:${revision.revisionId}`;
    setRevisionCache(current => current[key] ? current : { ...current, [key]: revision });
  }, []);

  useEffect(() => {
    let disposed = false;
    agentApi.listLibraryVideos()
      .then(page => { if (!disposed) setLoad({ phase: "ready", items: page.items, nextCursor: page.nextCursor }); })
      .catch(() => { if (!disposed) setLoad({ phase: "failed", items: [], nextCursor: null }); });
    return () => { disposed = true; };
  }, []);

  const loadMore = async () => {
    if (!load.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError("");
    try {
      const page = await agentApi.listLibraryVideos(load.nextCursor);
      setLoad(current => ({ phase: "ready", items: mergeLibraryPages(current.items, page.items), nextCursor: page.nextCursor }));
    } catch (error) {
      setLoadMoreError(error instanceof Error ? error.message : "更早的定稿读取失败，请重试。");
    }
    finally { setLoadingMore(false); }
  };

  const filteredItems = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matched = needle
      ? load.items.filter(item => item.title.toLocaleLowerCase().includes(needle))
      : load.items;
    if (sortBy === "title") {
      return [...matched].sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
    }
    return matched;
  }, [load.items, query, sortBy]);

  const open = load.items.find(item => item.video.revisionId === openRevisionId) ?? null;
  if (open) return <LibraryDetail entry={open} bringTarget={bringTarget} onBringIn={onBringIn} onBack={() => setOpenRevisionId(null)} revisions={revisionCache} onRevisionLoaded={cacheRevision} />;

  return <div className="agent-library">
    {load.phase === "ready" && load.items.length > 0 ? <div className="agent-library-toolbar">
      <span className="agent-library-count">{filteredItems.length === load.items.length ? `${load.items.length} 件定稿作品` : `显示 ${filteredItems.length} / ${load.items.length} 件`}</span>
      <div className="agent-library-controls">
        <label className="agent-library-search"><Search aria-hidden="true" /><input type="search" aria-label="搜索作品库" placeholder="搜索作品标题…" value={query} onChange={event => setQuery(event.target.value)} />{query ? <button type="button" aria-label="清除作品搜索" onClick={() => setQuery("")}><X /></button> : null}</label>
        <select aria-label="排序方式" value={sortBy} onChange={event => setSortBy(event.target.value as "recent" | "title")}>
          <option value="recent">按定稿时间</option>
          <option value="title">按标题排序</option>
        </select>
      </div>
    </div> : null}
    {load.phase === "loading" ? <p className="agent-stage-muted">正在读取作品库…</p> : null}
    {load.phase === "failed" ? <p className="agent-field-error" role="alert">作品库读取失败，请刷新页面重试。</p> : null}
    {load.phase === "ready" && !load.items.length
      ? <p className="agent-stage-muted">还没有定稿的视频。在对话里以某一版成片定稿后，它会出现在这里。</p> : null}
    {load.phase === "ready" && load.items.length > 0 && !filteredItems.length
      ? <div className="agent-settings-empty"><Search aria-hidden="true" /><h3>没有匹配的定稿作品</h3><button type="button" className="agent-secondary-button" onClick={() => setQuery("")}>清除搜索</button></div> : null}
    <div className="agent-library-shelf">{filteredItems.map((entry, index) => <LibraryRow key={entry.video.revisionId} index={index} entry={entry} revisions={revisionCache} onRevisionLoaded={cacheRevision} onOpen={() => setOpenRevisionId(entry.video.revisionId)} />)}</div>
    {loadMoreError ? <p className="agent-field-error" role="alert">{loadMoreError}</p> : null}
    {load.nextCursor ? <button type="button" className="agent-load-older" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? "读取中…" : "更早的定稿"}</button> : null}
  </div>;
}

function LibraryRow({ entry, index, revisions, onRevisionLoaded, onOpen }: {
  entry: LibraryVideo; index: number; revisions: Record<string, ArtifactRevision>;
  onRevisionLoaded: (revision: ArtifactRevision) => void; onOpen: () => void;
}) {
  const [element, visible] = useNearViewport<HTMLButtonElement>();
  const [hovered, setHovered] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  }, []);
  useEffect(() => clearHoverTimer, [clearHoverTimer]);
  const eager = index < 9;
  const { revision, error } = useStageRevision(eager || visible ? entry.video : null, revisions, onRevisionLoaded);
  const coverSource: ContentSource = { kind: "artifact_revision", artifactId: entry.video.artifactId, revisionId: entry.video.revisionId, digest: "" };
  return <button
    ref={element}
    type="button"
    className="agent-library-item"
    onPointerEnter={event => {
      // 仅桌面鼠标悬停超过 220ms 才挂载视频预览，避免快速扫过列表或触屏点击并发拉取大量 MP4。
      if (event.pointerType !== "mouse") return;
      clearHoverTimer();
      hoverTimer.current = setTimeout(() => { hoverTimer.current = null; setHovered(true); }, 220);
    }}
    onPointerLeave={() => { clearHoverTimer(); setHovered(false); }}
    onClick={onOpen}
  >
    <span className="agent-library-thumb"><RevisionCover revision={revision} source={coverSource} eager={eager} unavailable={Boolean(error)} hoverPreview={hovered} /></span>
    <span className="agent-library-meta"><strong>{entry.title}</strong><small>{revision ? `v${revision.revisionNumber} · ` : ""}定稿于 {formatFinalized(entry.finalizedAt)}</small><ArrowUpRight /></span>
  </button>;
}

function LibraryDetail({ entry, bringTarget, onBringIn, onBack, revisions, onRevisionLoaded }: {
  entry: LibraryVideo; bringTarget: "current" | "new"; onBringIn: (picks: LibraryPick[]) => void; onBack: () => void;
  revisions: Record<string, ArtifactRevision>; onRevisionLoaded: (revision: ArtifactRevision) => void;
}) {
  const navigate = useNavigate();
  const cachedVideo = revisions[`${entry.video.artifactId}:${entry.video.revisionId}`] ?? null;
  const [video, setVideo] = useState<{ revision: ArtifactRevision | null; failed: boolean }>(() => ({ revision: cachedVideo, failed: false }));
  const [plan, setPlan] = useState<{ revision: ArtifactRevision | null; state: "loading" | "ready" | "missing" | "failed" }>({ revision: null, state: "loading" });
  const [content, setContent] = useState<{ source: ContentSource | null; revision: ArtifactRevision | null; state: "loading" | "ready" | "missing" | "failed" }>({ source: null, revision: null, state: "loading" });
  const [planExpanded, setPlanExpanded] = useState(false);
  const [reviewSourcesExpanded, setReviewSourcesExpanded] = useState(false);
  const onRevisionLoadedRef = useRef(onRevisionLoaded);
  onRevisionLoadedRef.current = onRevisionLoaded;

  useEffect(() => {
    if (cachedVideo) { setVideo({ revision: cachedVideo, failed: false }); return; }
    let disposed = false;
    setVideo({ revision: null, failed: false });
    agentApi.readRevision(entry.video.artifactId, entry.video.revisionId)
      .then(revision => {
        onRevisionLoadedRef.current(revision);
        if (!disposed) setVideo({ revision, failed: false });
      })
      .catch(() => { if (!disposed) setVideo({ revision: null, failed: true }); });
    return () => { disposed = true; };
  }, [entry.video.artifactId, entry.video.revisionId, cachedVideo]);

  useEffect(() => {
    let disposed = false;
    if (!entry.plan) { setPlan({ revision: null, state: "missing" }); return; }
    setPlan({ revision: null, state: "loading" });
    agentApi.readRevision(entry.plan.artifactId, entry.plan.revisionId)
      .then(revision => { if (!disposed) setPlan({ revision, state: "ready" }); })
      .catch(() => { if (!disposed) setPlan({ revision: null, state: "failed" }); });
    return () => { disposed = true; };
  }, [entry.plan]);

  useEffect(() => {
    let disposed = false;
    if (!entry.content) { setContent({ source: null, revision: null, state: "missing" }); return; }
    if (entry.content.kind === "message_text") { setContent({ source: entry.content, revision: null, state: "ready" }); return; }
    setContent({ source: entry.content, revision: null, state: "loading" });
    agentApi.readRevision(entry.content.artifactId, entry.content.revisionId)
      .then(revision => { if (!disposed) setContent({ source: entry.content, revision, state: "ready" }); })
      .catch(() => { if (!disposed) setContent({ source: entry.content, revision: null, state: "failed" }); });
    return () => { disposed = true; };
  }, [entry.content]);

  const backToConversation = () => {
    navigate(`/agent/${encodeURIComponent(entry.conversationId)}${entry.originMessageId ? `?anchor=${encodeURIComponent(entry.originMessageId)}` : ""}`);
  };

  // G4-2：勾选键对齐服务端入口验证的接受集——素材按留存清单修订、工程文件按封存清单路径。
  // §11.7 来源3：工程文件按行所属工程勾选；多工程合成时同名 relativePath 各自独立。
  const [pickedKeys, setPickedKeys] = useState<string[]>([]);
  const togglePick = (key: string) => setPickedKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  const picks = buildLibraryPicks(entry, pickedKeys);

  const videoFacts = describeDeliveryFacts(video.revision, { revisions });

  return <article className="agent-paper agent-library-detail">
    <header className="agent-preview-header">
      <h2>{entry.title}{video.revision ? <span className="agent-review-version"> v{video.revision.revisionNumber}</span> : null}</h2>
      <button type="button" className="agent-text-link" onClick={onBack}><ArrowLeft />返回作品库</button>
    </header>
    <p className="agent-library-finalized">
      定稿于 {formatFinalized(entry.finalizedAt)}
      {videoFacts?.source ? ` · 来源：${videoFacts.source.label}` : ""}
      {videoFacts?.frameDurationLabel ? ` · ${videoFacts.frameDurationLabel}` : ""}
    </p>
    <div className="agent-preview-body">
      {video.revision?.archivedAt ? <p role="status" className="agent-stage-muted">这版定稿媒体已归档。</p> : video.revision?.content.format === "media"
        ? <MediaPreview title={entry.title} key={video.revision.revisionId} revision={video.revision} content={video.revision.content} simulated={false} finalized mainProject={entry.project} projects={libraryFileGroups(entry).map(group => group.files[0]!.project)} />
        : video.failed ? <p className="agent-field-error" role="alert">这条定稿的视频读取失败，请刷新重试。</p>
          : <p className="agent-stage-muted">正在读取视频…</p>}
      {entry.audioSummary ? <AudioSummaryView summary={entry.audioSummary} title="定稿视频的声音" /> : null}
      <details className="agent-library-source" open={reviewSourcesExpanded} onToggle={event => setReviewSourcesExpanded(event.currentTarget.open)}>
        <summary>本次制作依据{!entry.reviewSources.length && entry.provenanceStatus === "not_recorded" ? " · 未记录" : ""}</summary>
        {reviewSourcesExpanded && (entry.reviewSources.length ? <ul className="agent-library-review-sources">
          {entry.reviewSources.map((input, index) => <LibraryReviewSource key={`${input.groupId}:${input.itemId}`} input={input} ordinal={index + 1} />)}
        </ul> : <p className="agent-stage-muted">{entry.provenanceStatus === "recorded"
          ? "这次制作没有需要逐项认可的制作依据。"
          : "这条定稿没有记录制作依据。"}</p>)}
      </details>
      <details className="agent-library-source">
        <summary>采用的文稿{content.state === "missing" ? " · 未记录" : ""}</summary>
        {content.state === "ready" && content.source?.kind === "message_text"
          ? <div className="agent-library-text"><span className="agent-stage-muted">来自聊天原文</span><MarkdownText text={content.source.text} /></div>
          : content.state === "ready" && content.revision && content.revision.content.format === "markdown"
            ? <div className="agent-library-text"><MarkdownBody content={content.revision.content} /></div>
            : content.state === "failed" ? <p className="agent-field-error" role="alert">采用的文稿读取失败。</p>
              : content.state === "missing" ? <p className="agent-stage-muted">这条定稿没有记录采用的文稿。</p>
                : <p className="agent-stage-muted">正在读取…</p>}
      </details>
      <details className="agent-library-source" open={planExpanded} onToggle={event => setPlanExpanded(event.currentTarget.open)}>
        <summary>采用的画面与声音方案{plan.state === "missing" ? " · 未记录" : ""}</summary>
        {plan.state === "ready" && plan.revision && plan.revision.content.format === "markdown"
          ? <div className="agent-library-text"><MarkdownBody content={plan.revision.content} /></div>
          : plan.state === "failed" ? <p className="agent-field-error" role="alert">采用的方案读取失败。</p>
            : plan.state === "missing" ? <p className="agent-stage-muted">这条定稿没有记录采用的方案。</p>
              : <p className="agent-stage-muted">正在读取…</p>}
        {!entry.audioSummary ? entry.narrationText !== null ? <section className="agent-library-text">
          <h5>本次制作旁白</h5>
          <p style={{ whiteSpace: "pre-wrap" }}>{entry.narrationText}</p>
        </section> : <p className="agent-stage-muted">这次制作没有可核对的逐字旁白记录。</p> : null}
      </details>
      {entry.durationMs != null || entry.materials.length || entry.projectFiles.length ? <section className="agent-library-select">
        <h4>带入对话的素材</h4>
        <p className="agent-stage-muted">勾选只随下一条消息带入对话，不是最终采用清单。</p>
        <LibraryPickLists entry={entry} pickedKeys={pickedKeys} onToggle={togglePick} />
      </section> : null}
    </div>
    <footer className="agent-preview-actions">
      <button type="button" className="agent-library-back" disabled={!picks.length} onClick={() => onBringIn(picks)}>{bringTarget === "current" ? "带入当前对话" : "带入新对话"}{picks.length ? `（${picks.length}）` : ""}</button>
      <button type="button" className="agent-library-back" onClick={backToConversation}>回到来源对话</button>
      {entry.originMessageId ? null : <span className="agent-stage-muted">这条定稿没有可定位的产出消息，将回到对话最新位置。</span>}
    </footer>
  </article>;
}

// 勾选清单：素材按留存修订、工程文件按封存路径，多工程时按来源分组；库详情与输入框选择弹层共用。
function LibraryPickLists({ entry, pickedKeys, onToggle }: { entry: LibraryVideo; pickedKeys: string[]; onToggle: (key: string) => void }) {
  const fileGroups = libraryFileGroups(entry);
  return <>
    {entry.durationMs != null && <ul><li><label><input type="checkbox" checked={pickedKeys.includes("final")} onChange={() => onToggle("final")} />定稿成片{seconds(entry.durationMs)}</label></li></ul>}
    {entry.materials.length ? <ul>
      {entry.materials.map(material => {
        const key = materialPickKey(material.source);
        return <li key={key}>
          <label><input type="checkbox" checked={pickedKeys.includes(key)} onChange={() => onToggle(key)} />{material.label}<small>{MATERIAL_KIND_LABEL[material.kind]}{material.durationMs != null && ` · 原料${seconds(material.durationMs)}`}</small></label>
          <LibraryMaterialPreview material={material} />
        </li>;
      })}
    </ul> : null}
    {fileGroups.length ? fileGroups.map((group, index) => <ul key={group.files[0]!.project.revisionId}>
      {fileGroups.length > 1 ? <li className="agent-library-project-group">{index === 0 && group.main ? "主工程" : `来源工程 ${index + 1}`}</li> : null}
      {group.files.map(file => {
        const key = `f:${file.project.revisionId}:${file.relativePath}`;
        return <li key={key}><label><input type="checkbox" checked={pickedKeys.includes(key)} onChange={() => onToggle(key)} />{file.relativePath}<small>{file.mimeType}</small></label>
          <ProjectFileDisclosure file={file} label="预览与下载" /></li>;
      })}
    </ul>) : null}
  </>;
}

// 素材修订按需只读展示。simulated={false} 是已知限制：ArtifactRevision DTO 没有模拟标记，
// 这里无法从数据判断内容是否来自 Faux/模拟通道，只能按读取到的真实修订渲染。
function LibraryMaterialPreview({ material }: { material: LibraryMaterial }) {
  const source = material.source;
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<{ revision: ArtifactRevision | null; failed: boolean }>({ revision: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open || "kind" in source) return;
    let disposed = false;
    setRead({ revision: null, failed: false });
    agentApi.readRevision(source.artifactId, source.revisionId)
      .then(revision => { if (!disposed) setRead({ revision, failed: false }); })
      .catch(() => { if (!disposed) setRead({ revision: null, failed: true }); });
    return () => { disposed = true; };
  }, [source, open, attempt]);
  return <details className="agent-library-material-preview" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>预览与下载</summary>
    {open ? "kind" in source ? <div className="agent-preview-media">
      {material.kind === "video" ? <video controls playsInline preload="metadata" src={blobUrl(source.blobId)} poster={blobUrl(source.blobId, "poster")} aria-label="视频预览" />
        : material.kind === "image" ? <img src={blobUrl(source.blobId)} alt={material.label} loading="lazy" />
        : material.kind === "audio" ? <audio controls preload="metadata" src={blobUrl(source.blobId)} aria-label="音频预览" /> : null}
      <a href={`${blobUrl(source.blobId)}?download=1`} download>下载文件</a>
    </div> : read.revision ? <RevisionBody title={material.label} revision={read.revision} simulated={false} />
      : read.failed ? <p role="status">素材读取失败。<button type="button" onClick={() => setAttempt(value => value + 1)}>重试读取素材</button></p>
      : <p className="agent-stage-muted">正在读取…</p> : null}
  </details>;
}

// §4.3：只读取随定稿冻结的修订，ReviewInput 随绑定保存了认可回执。
// 修订没有真实或模拟标记，现有预览仍按记录展示素材署名。
function LibraryReviewSource({ input, ordinal }: { input: ReviewInput; ordinal: number }) {
  const source = input.source;
  const ref = source.kind === "artifact_revision" ? source : null;
  const artifactId = ref?.artifactId;
  const revisionId = ref?.revisionId;
  const [read, setRead] = useState<{ state: "loading" | "failed" } | { state: "ready"; revision: ArtifactRevision }>({ state: "loading" });
  useEffect(() => {
    if (!artifactId || !revisionId) return;
    let disposed = false;
    setRead({ state: "loading" });
    agentApi.readRevision(artifactId, revisionId)
      .then(revision => { if (!disposed) setRead({ state: "ready", revision }); })
      .catch(() => { if (!disposed) setRead({ state: "failed" }); });
    return () => { disposed = true; };
  }, [artifactId, revisionId]);
  const meta = source.kind === "message_text"
    ? `依据 ${ordinal} · 已认可 · 来自${source.author === "user" ? "用户" : "助手"}消息`
    : `依据 ${ordinal} · 已认可${read.state === "ready" ? ` · v${read.revision.revisionNumber}` : ""}`;
  return <li>
    <p className="agent-stage-muted">{meta}</p>
    {source.kind === "message_text"
      ? <div className="agent-library-text"><MarkdownText text={source.text} /></div>
      : read.state === "ready" ? <div className="agent-library-text">
        {read.revision.content.format === "media" ? <p className="agent-stage-muted">真实或模拟来源未知</p> : null}
        <RevisionBody revision={read.revision} simulated={false} />
      </div>
        : read.state === "failed" ? <p className="agent-field-error" role="alert">这条制作依据读取失败。</p>
          : <p className="agent-stage-muted">正在读取…</p>}
  </li>;
}

// §11.7 来源8：输入框旁“从作品库选择”弹层——选视频→勾素材/制作文件→并入当前输入草稿；
// 取消不发送、不导航，正文与阅读位置不动。
export function LibraryPickerDialog({ onClose, onConfirm }: { onClose: () => void; onConfirm: (picks: LibraryPick[]) => void }) {
  const [load, setLoad] = useState<LoadState>({ phase: "loading", items: [], nextCursor: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState("");
  const [openRevisionId, setOpenRevisionId] = useState<string | null>(null);
  const [pickedKeys, setPickedKeys] = useState<string[]>([]);
  const [pickerQuery, setPickerQuery] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  const loadList = useCallback(async () => {
    setLoad({ phase: "loading", items: [], nextCursor: null });
    setLoadMoreError("");
    try {
      const page = await agentApi.listLibraryVideos();
      setLoad({ phase: "ready", items: page.items, nextCursor: page.nextCursor });
    } catch { setLoad({ phase: "failed", items: [], nextCursor: null }); }
  }, []);
  useEffect(() => { void loadList(); }, [loadList]);
  const loadMore = async () => {
    if (!load.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError("");
    try {
      const page = await agentApi.listLibraryVideos(load.nextCursor);
      setLoad(current => ({ phase: "ready", items: mergeLibraryPages(current.items, page.items), nextCursor: page.nextCursor }));
    } catch (error) {
      setLoadMoreError(error instanceof Error ? error.message : "更早的定稿读取失败，请重试。");
    } finally {
      setLoadingMore(false);
    }
  };
  const entry = load.items.find(item => item.video.revisionId === openRevisionId) ?? null;
  const picks = entry ? buildLibraryPicks(entry, pickedKeys) : [];
  const togglePick = (key: string) => setPickedKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab" && dialog.current && !dialog.current.contains(document.activeElement)) {
        const focusables = dialog.current.querySelectorAll<HTMLElement>('a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
        if (focusables.length) {
          event.preventDefault();
          (event.shiftKey ? focusables[focusables.length - 1] : focusables[0])?.focus();
        }
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown, true);
    return () => window.removeEventListener("keydown", handleWindowKeyDown, true);
  }, []);
  useEffect(() => {
    // 切换视频条目后原点击按钮被卸载：若焦点回落到 body，立即拉回弹窗容器以保持键盘焦点陷阱与 Esc 可用。
    if (dialog.current && !dialog.current.contains(document.activeElement)) {
      dialog.current.focus();
    }
  }, [openRevisionId, load.phase]);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    if (event.key !== "Tab") return;
    const focusables = dialog.current?.querySelectorAll<HTMLElement>('a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
    if (!focusables?.length) return;
    const first = focusables[0]!, last = focusables[focusables.length - 1]!;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first.focus(); }
  };
  return <div className="agent-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <motion.div className="agent-modal agent-library-picker" initial={{ scale: 0.975, y: 8 }} animate={{ scale: 1, y: 0 }} transition={{ type: "spring", stiffness: 520, damping: 38 }} role="dialog" aria-modal="true" aria-labelledby="agent-library-picker-title" tabIndex={-1} ref={dialog} onKeyDown={onKeyDown}>
      <header className="agent-modal-header">
        <div><h3 id="agent-library-picker-title">从作品库选择</h3><p>勾选只加入当前输入草稿，随下一条消息带入，不会自动发送</p></div>
        <button type="button" className="agent-icon-button" aria-label="关闭作品库选择" autoFocus onClick={onClose}><X aria-hidden="true" /></button>
      </header>
      {entry ? <div className="agent-library-picker-body">
        <button type="button" className="agent-text-link" onClick={() => { setOpenRevisionId(null); setPickedKeys([]); }}><ArrowLeft />换一个视频</button>
        <h4>{entry.title}</h4>
        {entry.durationMs != null || entry.materials.length || entry.projectFiles.length
          ? <div className="agent-library-select"><LibraryPickLists entry={entry} pickedKeys={pickedKeys} onToggle={togglePick} /></div>
          : <p className="agent-stage-muted">这条定稿没有留存的素材或制作文件。</p>}
      </div>
      : load.phase === "ready" ? <div className="agent-library-picker-body">
        {load.items.length > 3 ? <label className="agent-library-search agent-picker-search"><Search aria-hidden="true" /><input type="search" aria-label="筛选定稿视频" placeholder="搜索定稿作品…" value={pickerQuery} onChange={event => setPickerQuery(event.target.value)} />{pickerQuery ? <button type="button" aria-label="清除搜索" onClick={() => setPickerQuery("")}><X /></button> : null}</label> : null}
        {load.items.length ? (() => {
          const needle = pickerQuery.trim().toLocaleLowerCase();
          const rows = needle ? load.items.filter(item => item.title.toLocaleLowerCase().includes(needle)) : load.items;
          return rows.length ? <ul className="agent-library-picker-list">
            {rows.map(item => <li key={item.video.revisionId}><button type="button" onClick={() => setOpenRevisionId(item.video.revisionId)}>
              <strong>{item.title}</strong><small>定稿于 {formatFinalized(item.finalizedAt)} · {item.materials.length} 项素材 · {item.projectFiles.length} 个制作文件</small>
            </button></li>)}
          </ul> : <p className="agent-stage-muted">没有匹配的定稿作品。</p>;
        })() : <p className="agent-stage-muted">还没有定稿的视频，暂时没有可带入的素材。</p>}
        {loadMoreError ? <p className="agent-field-error" role="alert">{loadMoreError}</p> : null}
        {load.nextCursor ? <button type="button" className="agent-load-older" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? "读取中…" : "更早的定稿"}</button> : null}
      </div>
      : load.phase === "loading" ? <p className="agent-config-note">正在读取作品库…</p>
      : <div className="agent-config-note"><p>作品库读取失败。</p><button type="button" onClick={() => void loadList()}>重试读取</button></div>}
      <footer className="agent-modal-actions">
        <button type="button" className="agent-secondary-button" onClick={onClose}>取消</button>
        <button type="button" className="agent-primary-button" disabled={!picks.length} onClick={() => { onConfirm(picks); onClose(); }}>加入输入框{picks.length ? `（${picks.length}）` : ""}</button>
      </footer>
    </motion.div>
  </div>;
}
