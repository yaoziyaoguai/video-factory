import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Lock, LockOpen, Play } from "lucide-react";
import type { ArtifactHead, ArtifactRevision, EditCandidate, EditCommand, EditDecision, EditJob, Run } from "../../shared/agent/generated/contracts.js";
import { agentApi } from "./api.js";
import { blobUrl } from "./review-content.js";
import { useRevisionCommand } from "./useRevisionCommand.js";
import { captionRows, sentenceIssue } from "../../shared/agent/edit-captions.js";
import { dependencyIssue, sentenceGroups } from "../../shared/agent/edit-evidence.js";
import { batchSize, maxBatches, selectionIssue, editCanvas } from "../../shared/agent/edit-selection.js";
import "./edit-suggestions.css";

const time = (ms: number) => `${String(Math.floor(ms / 60_000)).padStart(2, "0")}:${((ms % 60_000) / 1000).toFixed(3).padStart(6, "0")}`;
type Props = { onStatus?: (status: { conversation: string; label: string }) => void; conversation: string; revision: string; artifacts: ArtifactHead[]; revisions: Record<string, ArtifactRevision>; runs: Run[]; openArtifact: (id: string, version: string) => void; openRun: (id: string) => void };
type Action<T = EditCommand> = T extends EditCommand ? Omit<T, "commandId" | "expectedRevision"> : never;

export function EditSuggestions(props: Props) {
  const [jobs, setJobs] = useState<EditJob[]>([]);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const refresh = () => setReload(n => n + 1);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const load = async () => {
      try {
        const { items } = await agentApi.listEdits(props.conversation, controller.signal);
        if (controller.signal.aborted) return;
        setError("");
        setJobs(items);
        const working = items.find(j => j.state === "running" || j.state === "queued");
        const label = working ? (working.state === "queued" ? "分析排队中" : working.stage) + "，可继续聊天"
          : items.some(j => j.state === "ready") ? "选段等待确认" : "";
        props.onStatus?.({ conversation: props.conversation, label });
        if (items.some(item => item.state === "running" || item.state === "queued")) timer = window.setTimeout(load, 1500);
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError((failure as Error).message);
          props.onStatus?.({ conversation: props.conversation, label: "剪辑进度未同步" });
        }
      }
    };
    void load();
    window.addEventListener("focus", refresh);
    return () => { window.removeEventListener("focus", refresh); controller.abort(); window.clearTimeout(timer); };
  }, [props.conversation, props.revision, reload]);
  return <>{error && <p role="alert">剪辑进度未同步：{error} <button onClick={refresh}>重新读取</button></p>}
    {jobs.map(job => <EditCard key={job.id} {...props} job={job} refresh={refresh} />)}</>;
}

function EditCard({ conversation, artifacts, revisions, runs, job, openArtifact, openRun, refresh }: Props & { job: EditJob; refresh: () => void }) {
  const [old, setOld] = useState<EditDecision>();
  const [warning, setWarning] = useState("");
  const [selected, setSelected] = useState<EditCandidate>();
  const [subtitleMode, setSubtitleMode] = useState<"soft" | "burn_in">("soft");
  const [approved, setApproved] = useState("");
  const [checked, setChecked] = useState("");
  const join = useRef<HTMLAudioElement | null>(null);
  const stopJoin = () => {
    const audio = join.current;
    if (!audio) return;
    join.current = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  };
  const [transfer, setTransfer] = useState("");
  const [part, setPart] = useState(0);
  const [reading, setReading] = useState(false);
  const versionRequest = useRef(0);
  const [split, setSplit] = useState<{ id: string; seconds: string }>();
  const player = useRef<HTMLVideoElement>(null);
  const keptList = useRef<HTMLOListElement>(null);
  const comparison = useRef<HTMLDetailsElement>(null);
  const keywords = useRef<HTMLInputElement>(null);
  const confirmArea = useRef<HTMLDivElement>(null);
  const stopAt = useRef(0);
  const command = useRevisionCommand<EditJob>();
  const plan = old ?? job.decision;
  const [trackCache, setTrackCache] = useState<Record<string, ArtifactRevision>>({});
  const [trackAttempt, setTrackAttempt] = useState(0);
  const [trackFailed, setTrackFailed] = useState(false);
  const heads = plan?.captions.map(ref => old ? ref.revisionId :
    job.confirmedCaptions?.find(c => c.artifactId === ref.artifactId)?.revisionId ??
    artifacts.find(a => a.id === ref.artifactId)?.revisionId ?? ref.revisionId) ?? [];
  const trackKey = heads.join(",");
  useEffect(() => {
    let active = true;
    setTrackFailed(false);
    plan?.captions.forEach(({artifactId}, i) => {
      const id = heads[i]!;
      if (revisions[`${artifactId}:${id}`] || trackCache[id]) return;
      void agentApi.readRevision(artifactId, id).then(rev => {
        if (active) setTrackCache(cache => ({ ...cache, [id]: rev }));
      }, () => { if (active) setTrackFailed(true); });
    });
    return () => { active = false; };
  }, [trackKey, plan?.revision, trackAttempt]);
  useEffect(() => {
    setSelected(undefined); setChecked(""); setApproved(""); setTransfer(""); setPart(0);
    setWarning(""); stopAt.current = 0;
    const video = player.current;
    return () => { video?.pause(); stopJoin(); };
  }, [job.revision, plan?.revision, trackKey]);
  const writable = !old && job.state === "ready" && !command.busy && !reading;
  const submit = async (action: Action) => {
    stopJoin(); player.current?.pause();
    const receipt = await command.submit({ ...action, expectedRevision: job.revision }, input => agentApi.changeEdit(conversation, job.id, input));
    if (receipt) { setSplit(undefined); setTransfer(""); setApproved(""); }
    refresh();
    if (receipt?.runId) openRun(receipt.runId);
  };
  const changeVersion = async (n: number) => {
    stopJoin();
    const request = ++versionRequest.current;
    setReading(true); setSplit(undefined); setTransfer(""); setApproved("");
    setWarning(""); setSelected(undefined); player.current?.pause();
    try {
      const snapshot = n === job.decision?.revision ? undefined : (await agentApi.readEdit(conversation, job.id, n)).decision;
      if (request === versionRequest.current) setOld(snapshot);
    } catch (error) {
      if (request === versionRequest.current) setWarning((error as Error).message);
    } finally { if (request === versionRequest.current) setReading(false); }
  };
  const title = job.mode === "speech" ? "口播剪辑" : "实拍选段";
  const run = runs.find(r => r.id === job.runId);
  const errors = <>{warning && <p role="alert">{warning}</p>}{command.error && <p role="alert">{command.error}</p>}</>;
  if (!plan || job.contentConsent) return <section className="frame-edits"><header><strong>{title}</strong><button disabled={command.busy} onClick={refresh}>刷新</button></header>
    <div>{job.goal}</div><p role="status">{job.stage}</p>{errors}
    {job.contentConsent && <small>已发起 {job.sentCalls ?? 0} 次模型请求。取消仅停止后续请求。</small>}
    {job.state === "failed" && <button disabled={command.busy} onClick={() => void submit({ action: "retry" })}>重试分析</button>}
    {job.state === "cancelled" && <button disabled={command.busy} onClick={() => void submit({ action: "reopen" })}>重新分析原片</button>}
    {job.state !== "cancelled" && <button disabled={command.busy} onClick={() => void submit({ action: "cancel" })}>取消分析</button>}
  </section>;
  const tracks = plan.captions.map((ref, slot) => {
    const head = artifacts.find(a => a.id === ref.artifactId);
    const confirmed = job.confirmedCaptions?.find(c => c.artifactId === ref.artifactId);
    const revisionId = old ? ref.revisionId : confirmed?.revisionId ?? head?.revisionId ?? ref.revisionId;
    const revision = revisions[`${ref.artifactId}:${revisionId}`] ?? trackCache[revisionId];
    return { artifactId: ref.artifactId, revisionId, number: head?.revisionId === revisionId ? head.revisionNumber : revision?.revisionNumber,
      slot, changed: revisionId !== ref.revisionId, content: revision?.content };
  });
  const projection = captionRows(plan.items, tracks.map(t => t.content?.format === "subtitles" ? t.content : undefined));
  const byId = new Map(projection.rows.map(item => [item.id, item]));
  const kept = plan.order.map(id => byId.get(id)!);
  const chosen = new Set(plan.order);
  const removed = projection.rows.filter(item => !chosen.has(item.id));
  const checks = [...kept,...removed].filter(item => item.reviewHint || item.risks?.length);
  const uncertain = checks.filter(item => item.reviewHint === "low_confidence").length;
  const currentCheck = checks.findIndex(item => item.id === selected?.id);
  const nextCheck = currentCheck + 1 === checks.length ? 0 : currentCheck + 1;
  const locked = plan.items.filter(item => item.locked).map(item => item.id);
  const slots = new Set(kept.map(item => item.slot));
  const captions = tracks.filter(t => slots.has(t.slot)).map(({ artifactId, revisionId }) => ({ artifactId, revisionId }));
  const consent = JSON.stringify([job.revision, plan.plan, captions, subtitleMode, plan.budgetMs, plan.coverage, plan.canvas]);
  const analysisCaptions = plan.captions.map(ref => {
    const head = artifacts.find(a => a.id === ref.artifactId);
    return head ? { artifactId: head.id, revisionId: head.revisionId } : ref;
  });
  const changed = tracks.some(t => t.changed);
  const binding = { plan: plan.plan, captions: analysisCaptions };
  const choose = (variant: "target" | "complete" | "refresh") => void submit({ action: "choose", variant, ...binding });
  const canvas = editCanvas(job.sources, kept, plan.canvas);
  const requirements = plan.coverage ?? [];
  const needsCheck = requirements.some(c => /金额|批准/.test(c.requirement) || c.state === "conflict");
  const size = batchSize(job.mode);
  const limit = size * maxBatches;
  const parts = Math.ceil(plan.items.length / limit);
  const first = part * limit, last = Math.min(first + limit, plan.items.length) - 1;
  const range = parts > 1 ? { first, last } : undefined;
  const batches = Math.ceil((last - first + 1) / size);
  const transferKey = JSON.stringify([job.revision, plan.plan, job.model, analysisCaptions, range]);
  const indices = new Map(plan.items.map((item, index) => [item.id, index + 1]));
  const revise = (order: string[], required = locked) => {
    const problem = sentenceIssue(projection.rows, order) ?? dependencyIssue(projection.rows, order);
    if (problem || changed) { setWarning(problem ?? "请先更新字幕依据。"); return; }
    setWarning("");
    void submit({ action: "revise", order, locked: required });
  };
  const move = (i: number, to: number) => {
    const order = [...plan.order]; order.splice(to, 0, ...order.splice(i, 1)); revise(order);
  };
  const play = (item: EditCandidate, context: boolean) => {
    stopJoin();
    const video = player.current!;
    const source = job.sources[item.slot]!;
    const url = blobUrl(source.previewBlobId);
    if (video.getAttribute("src") !== url) video.src = url;
    setSelected(item); setWarning("");
    video.scrollIntoView?.({ block: "nearest" });
    video.currentTime = Math.max(0, item.startMs - (context ? 700 : 0)) / 1000;
    stopAt.current = (item.endMs + (context ? 700 : 0)) / 1000;
    void video.play().catch(error => { if (error.name !== "AbortError") setWarning("原片暂时无法播放，请重新打开素材。"); });
  };
  const hearJoin = (i: number) => {
    stopJoin(); player.current?.pause();
    const audio = new Audio(`/api/agent/v1/conversations/${encodeURIComponent(conversation)}/edits/${encodeURIComponent(job.id)}/join?revision=${plan.revision}&right=${i}`);
    join.current = audio;
    setSelected(kept[i]);
    setWarning("正在试听剪后接点 · 两侧各最多 1 秒，使用预览原声，未混音。");
    audio.onended = () => { if (join.current === audio) setWarning(""); };
    void audio.play().catch(() => { if (join.current === audio) setWarning("接点未能播放，请允许播放或检查原片声音。"); });
  };
  const sentences = new Map<string, string[]>();
  for (const group of sentenceGroups(projection.rows, chosen)) {
    const ids = group.map(c => c.id);
    for (const item of group) if (item.kind === "speech" || item.sentence) sentences.set(item.id, ids);
  }
  const row = (item: EditCandidate, i: number, keep: boolean) => {
    const source = job.sources[item.slot]!;
    const previous = kept[i-1];
    const group = sentences.get(item.id) ?? [item.id];
    const moveGroup = (at: number) => {
      const rest = plan.order.filter(id => !group.includes(id));
      rest.splice(at, 0, ...group);
      revise(rest);
    };
    return <li key={item.id} aria-current={selected?.id === item.id}>
      {item.frameMs !== undefined && <span className="edit-strip">{[item.startMs, item.frameMs, Math.max(item.startMs,item.endMs-100)].map((at,j) =>
        <img key={j} loading="lazy" width={60} height={40} alt={["开始","中间","结束"][j]} src={`${blobUrl(source.previewBlobId, "poster")}?atMs=${at}`} />)}</span>}
      <button className="edit-range" onClick={() => play(item, false)}><Play size={14} />{time(item.startMs)} – {time(item.endMs)}</button>
      <div className="edit-line">{keep ? `${i + 1}. ` : ""}{item.label}</div>
      {(job.sources.length > 1 || parts > 1) && <small className="edit-source">来源 {item.slot + 1} · {source.name} · {source.durationMs / 1000} 秒{parts > 1 && ` · 原序 ${indices.get(item.id)}`}</small>}
      <small>{item.reason}{!source.hasAudio && " · 无声原片"}</small>
      <nav><button onClick={() => play(item, true)}>{source.hasAudio ? "听原片前后" : "看原片前后"}</button>
        {keep && previous && (previous.slot !== item.slot || previous.endMs !== item.startMs) &&
          (source.hasAudio && job.sources[previous.slot]!.hasAudio ? <button onClick={() => hearJoin(i)}>试听剪后接点</button> : <small>接点含无声段</small>)}
        {keep && writable && item.kind === "speech" && group[0] === item.id && <>
          <button disabled={!i} onClick={() => moveGroup(0)}>整句移到开头</button>
          <label>移至 <input key={plan.revision} type="number" aria-label="整句移至" min={1} max={kept.length-group.length+1}
            defaultValue={i+1} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
            onBlur={e => {
              const to = e.currentTarget.valueAsNumber - 1;
              if (Number.isInteger(to) && e.currentTarget.validity.valid && to !== i) moveGroup(to);
              else e.currentTarget.value = String(i+1);
            }} /></label></>}
        {writable && item.kind === "scene" && !item.locked && item.endMs - item.startMs >= 500 &&
          <button onClick={() => setSplit({ id: item.id, seconds: String(item.frameMs! / 1000) })}>分割</button>}
        {keep && writable && <><button disabled={item.requiredRange} aria-label={item.locked ? "解锁" : "锁定必留"} onClick={() => revise(plan.order, item.locked ? locked.filter(id => id !== item.id) : [...locked, item.id])}>
          {item.locked ? <Lock size={14} /> : <LockOpen size={14} />}{item.locked ? "必留" : "锁定"}</button>
          <button disabled={!i} aria-label="上移" onClick={() => move(i, i - 1)}><ArrowUp size={15} /></button>
          <button disabled={i + 1 === kept.length} aria-label="下移" onClick={() => move(i, i + 1)}><ArrowDown size={15} /></button></>}
        {writable && <button disabled={keep && (group.some(id => byId.get(id)!.locked) || kept.length <= group.length)} onClick={() => {
          const ids = new Set(group);
          const order = plan.order.filter(id => !ids.has(id));
          if (keep) return revise(order);
          const prev = projection.rows.slice(0, projection.rows.indexOf(byId.get(group[0]!)!)).reverse().find(c => chosen.has(c.id));
          order.splice(prev ? order.indexOf(prev.id) + 1 : 0, 0, ...group); revise(order);
        }}>{keep ? "删去" : "恢复"}{group.length > 1 && "整句"}</button>}
      </nav>
      {writable && split?.id === item.id && <form onSubmit={event => {
        event.preventDefault();
        void submit({ action: "split", candidateId: item.id, atMs: Math.round(Number(split.seconds) * 1000) });
      }}>
        <label>原片秒数 <input required type="number" step="0.001" min={(item.startMs + 250) / 1000}
          max={(item.endMs - 250) / 1000} value={split.seconds} onChange={e => setSplit({ id: item.id, seconds: e.target.value })} /></label>
        <button>确认分割</button><button type="button" onClick={() => setSplit(undefined)}>取消</button>
      </form>}
    </li>;
  };
  const pendingTracks = tracks.some(t => t.content?.format !== "subtitles");
  const issue = (pendingTracks ? (trackFailed ? "尚未读取全部字幕。" : "正在核对字幕版本。") : null)
    ?? (changed ? "字幕已更新，请先按校对版更新依据。" : null)
    ?? projection.issue ?? sentenceIssue(projection.rows, plan.order) ?? dependencyIssue(projection.rows, plan.order)
    ?? selectionIssue(kept, plan.durationMs, plan.budgetMs ?? job.targetMs)
    ?? (requirements.some(c => c.state === "missing" || c.state === "omitted" || (c.state === "conflict" && !c.candidates.some(id => chosen.has(id)))) ? "仍有缺项。请恢复原句、调整要求或选择保全版。" : null);
  const missing = requirements.filter(c => c.state === "missing");
  const jumpToKeywords = (keyword: string) => {
    if (!comparison.current || !keywords.current) return;
    comparison.current.open = true;
    const input = keywords.current;
    input.focus();
    const start = input.value.indexOf(keyword);
    if (start !== -1) input.setSelectionRange(start, start + keyword.length);
  };
  const failed = run?.state === "failed" || run?.state === "cancelled";
  return <details className="frame-edits" data-ready={writable || undefined} open={job.state === "ready" || failed}>
    <summary>{title} · v{plan.revision} · {plan.durationMs / 1000} 秒{old ? " · 历史" : job.state === "submitted" ? failed ? " · 剪辑未完成" : run?.state === "succeeded" ? " · 已剪辑" : " · 已提交" : job.state === "cancelled" ? " · 已取消" : " · 待确认"}</summary>
    <header><strong>保留 {kept.length} 段 · 建议删去 {removed.length} 段</strong><select aria-label="选段版本" value={plan.revision} onChange={event => void changeVersion(Number(event.target.value))}>
      {Array.from({ length: job.decision!.revision }, (_, i) => <option key={i} value={i + 1}>v{i + 1}</option>)}
    </select></header>
    {job.sources.length === 1 && <small className="edit-source">{job.sources[0]!.name} · 原片 {job.sources[0]!.durationMs / 1000} 秒</small>}
    <p>{plan.summary}</p>
    {pendingTracks && trackFailed && <p role="alert">字幕加载失败。<button onClick={() => setTrackAttempt(n => n + 1)}>重新读取字幕</button></p>}
    <details className="edit-brief"><summary>剪辑目标 · {job.targetMs / 1000} 秒{plan.budgetMs !== undefined && plan.budgetMs !== job.targetMs && ` · 本版 ${plan.budgetMs/1000} 秒`}</summary>
      <p>{job.sourceGoal ?? job.goal}</p>{job.sourceGoal && job.sourceGoal !== job.goal && <p>分析目标 · {job.goal}</p>}
      {job.sentCalls !== undefined && !old && <p>上次精选已发起 {job.sentCalls} 次模型请求。</p>}
    </details>
    {!old && job.confirmedReview && <p>确认时已声明回听核对该版原声。</p>}
    {job.mode === "speech" && !plan.coverage && <p>历史建议未核对内容。</p>}
    {changed && writable && <p><button onClick={() => choose("refresh")}>更新字幕依据，保留选段</button>
      <button onClick={() => choose("target")}>用校对稿重新选段</button></p>}
    {!changed && requirements.length > 0 && <div className="edit-facts">{requirements.map(({ requirement, candidates, state }) => {
      const keptHere = candidates.filter(id => chosen.has(id));
      const label = { review: !old && job.confirmedReview ? "已保留，已确认回听" : "已保留，待核对", missing: "未定位", omitted: "本版未保留", conflict: "说法有差异，请逐处核对" }[state];
      return <div className="edit-fact" data-state={state} key={requirement}><span>{requirement} · {label}</span>
        {writable && state === "missing" && <button onClick={() => jumpToKeywords(requirement)}>改用字幕原词</button>}
        {state === "conflict" && `（保留 ${keptHere.length}/${candidates.length}）`}
        {(state === "conflict" ? candidates : [keptHere[0] ?? candidates[0]]).map(id => {
          const item = id && byId.get(id);
          return item && <button key={id} onClick={() => play(item,true)}>回听 {item.startMs / 1000} 秒附近{!chosen.has(item.id) && "（未保留）"}</button>;
        })}</div>;
    })}</div>}
    {writable && !changed && missing.length > 0 && <p className="edit-next">没找到对应原句。识音有误时先校对字幕，意思相同的说法可以改用字幕里的关键词。</p>}
    {writable && job.mode === "speech" && <details ref={comparison} className="edit-compare"><summary>比较两版与调整要求</summary>
      {plan.complete && !changed ? plan.complete.order.join() === plan.order.join()
        ? <p>{plan.variant === "target" ? "目标版与当前最短候选相同" : "本版已采用当前最短候选"}，保留待听原句。</p> :
        <><p>保全版保留全部核对事项的待听原句，相比本版增加 {plan.complete.order.filter(id => !chosen.has(id)).length} 段，去掉 {plan.order.length - plan.complete.order.filter(id => chosen.has(id)).length} 段。</p>
        <button onClick={() => choose("complete")}>选择保全版 · 当前最短候选 {plan.complete.durationMs/1000} 秒</button></> :
        <p>尚无可核对的保全版。请补充要求、校对或缩小范围。</p>}
      <button onClick={() => choose("target")}>重选目标版 · {job.targetMs / 1000} 秒内</button>
      <form key={plan.revision} onSubmit={e => {
        e.preventDefault();
        const values = String(new FormData(e.currentTarget).get("requirements")).split(/[，,、]/).map(s=>s.trim()).filter(Boolean);
        void submit({ action: "requirements", ...binding, requirements: values });
      }}><label>核对事项，用逗号分开<input ref={keywords} name="requirements" defaultValue={requirements.map(c=>c.requirement).join("，")} /></label><button>按新要求重选</button></form>
    </details>}
    {canvas && <label>画幅 {canvas.width} × {canvas.height} · 等比补边
      <select disabled={!writable || changed} value={plan.canvas ?? "auto"} onChange={e => void submit({ action: "canvas", ...binding, canvas: e.target.value as NonNullable<EditDecision["canvas"]> })}>
        <option value="auto">按保留时长</option><option value="landscape">横屏</option><option value="portrait">竖屏</option><option value="source">主素材原比例</option>
      </select></label>}
    {job.mode === "highlights" && <p>{plan.semantic
      ? "模型参考了每段的首、中、尾缩略图。请回放核对动作衔接和音量。"
      : "画质初筛无法判断具体动作。请回放核对，也可手动调整选段。"}</p>}
    {writable && !job.model && <p>没有可用的精选连接，可以手动改选。</p>}
    {!old && job.state === "ready" && job.stage !== "等待确认选段" && <p role="alert">{job.stage}</p>}
    {!old && failed && <p role="alert">{run?.issue?.message ?? "本次剪辑未完成。"}
      <button disabled={command.busy} onClick={() => { setSubtitleMode("soft"); void submit({ action: "reopen" }); }}>重开同版建议，改用软字幕后确认</button></p>}
    {writable && !pendingTracks && job.model && <details className="edit-consent">
      <summary>按目标精选 · {job.mode === "speech" ? "语义" : "画面"}</summary>
      <p>聊天已使用指令和附件信息。本次另发候选编号、时码、音轨状态、锁定情况和内容，用于建议取舍。共 {last-first+1} 项。</p>
      {[...new Set(plan.items.slice(first,last+1).map(c=>c.slot))].map(slot=>{
        const rangeItems = plan.items.slice(first,last+1).filter(c=>c.slot===slot);
        return <small key={slot}>来源 {slot+1} · {time(rangeItems[0]!.startMs)}–{time(rangeItems.at(-1)!.endMs)} </small>;
      })}
      {range && <label>本次范围 <select value={part} onChange={e => { setPart(Number(e.target.value)); setTransfer(""); }}>
        {Array.from({ length: parts }, (_, i) => <option key={i} value={i}>原序 {i * limit + 1}–{Math.min((i + 1) * limit, plan.items.length)} / {plan.items.length}</option>)}
      </select>范围外保留原选择，每次单独授权。</label>}
      <p>向 {job.model.providerId} · {job.model.modelId} 发送目标、时间位置和{job.mode === "speech" ? (range ? "范围内当前字幕文本" : "所有原片当前字幕文本") : `每段 3 张缩略图（共 ${(last - first + 1) * 3} 张）`}。不传原始音视频。最多 {batches + Number(batches > 1)} 次模型请求，可能计费。只生成新建议，不剪片。</p>
      <label><input type="checkbox" checked={transfer === transferKey} onChange={e => setTransfer(e.target.checked ? transferKey : "")} />允许本次发送与分析</label>
      <button disabled={transfer !== transferKey} onClick={() => {
        setTransfer("");
        void submit({ action: "analyze_content", model: job.model!, plan: plan.plan, captions: analysisCaptions, allowTransfer: true, ...(range ? { range } : {}) });
      }}>开始内容分析</button>
    </details>}
    {kept.length > 0 && kept.length <= 12 && <div className="edit-timeline" role="group" aria-label="按成片顺序回放选段">
      {kept.map((item, i) => <button type="button" key={item.id} aria-current={selected?.id === item.id}
        title={item.label} aria-label={`播放第 ${i + 1} 段，${time(item.startMs)} 至 ${time(item.endMs)}`}
        style={{ flexGrow: item.endMs - item.startMs }} onClick={() => play(item, false)}>{i + 1}</button>)}
    </div>}
    <video style={canvas ? { aspectRatio: `${canvas.width}/${canvas.height}`, objectFit: "contain" } : undefined} onPlay={stopJoin} ref={player} controls playsInline preload="metadata" aria-label="播放原片区间" src={blobUrl(job.sources[selected?.slot ?? 0]!.previewBlobId)}
      onTimeUpdate={e => { if (stopAt.current && e.currentTarget.currentTime >= stopAt.current) { e.currentTarget.pause(); stopAt.current = 0; } }} />
    <header className="edit-kept"><strong>保留 {kept.length}</strong>
      {writable && <button onClick={() => { confirmArea.current?.focus(); confirmArea.current?.scrollIntoView?.({ block: "nearest" }); }}>去核对与剪辑</button>}
    </header>
    <div className="edit-options"><ol ref={keptList}>{kept.map((item, i) => row(item, i, true))}</ol>
      {writable && kept.length === 1 && <small>至少保留一段。要换掉最后一段，请先恢复其他片段。</small>}
      {removed.length > 0 && <><strong>建议删去 {removed.length}</strong><ol>{removed.map((item, i) => row(item, i, false))}</ol></>}
    </div>
    {checks.length > 0 && <div className="edit-checks">
      <strong>建议核对 {checks.length} 处{uncertain > 0 && `，其中 ${uncertain} 处识音存疑`}</strong>
      <button onClick={() => {
        const item = checks[nextCheck]!;
        play(item, true);
        keptList.current?.children[plan.order.indexOf(item.id)]?.scrollIntoView({ block: "nearest" });
      }}>回听第 {nextCheck + 1} 处</button>
      {currentCheck >= 0 && <div aria-live="polite">{time(checks[currentCheck]!.startMs)} · {checks[currentCheck]!.label}{!chosen.has(checks[currentCheck]!.id) && " · 未保留"}</div>}
    </div>}
    <div className="edit-finish" tabIndex={-1} ref={confirmArea}>
    {tracks.map(track => <button key={track.artifactId} onClick={() => openArtifact(track.artifactId, track.revisionId)}>校对字幕 · {job.sources[track.slot]!.name}{track.number && ` v${track.number}`}{!slots.has(track.slot) && "（未入选）"}</button>)}
    {errors}
    {writable && <>{captions.length > 0 && <div className="edit-caption-mode"><select aria-label="呈现字幕" value={subtitleMode} onChange={e => setSubtitleMode(e.target.value as typeof subtitleMode)}><option value="soft">软字幕</option><option value="burn_in">烧录字幕</option></select>
      <label><input type="checkbox" disabled={pendingTracks} checked={approved === consent} onChange={e => setApproved(e.target.checked ? consent : "")} />认可{tracks.length === captions.length ? "上列" : "入选"}字幕版本</label></div>}
      {needsCheck && <label><input type="checkbox" checked={checked === consent} onChange={e=>setChecked(e.target.checked ? consent : "")} />我已回听并核对本版所列事实和原声</label>}
      {issue ? <p role="alert">{issue}</p> : <p>预计 {plan.durationMs / 1000} 秒 · 原声 · 不消耗生成额度</p>}
      {!issue && ((captions.length > 0 && approved !== consent) || (needsCheck && checked !== consent)) && <p className="edit-next">核对后勾选上方确认项，即可剪辑。</p>}
      <footer><button onClick={() => void submit({ action: "cancel" })}>取消</button>
        <button className="edit-confirm" disabled={issue !== null || (needsCheck && checked !== consent) || (captions.length > 0 && approved !== consent)}
          onClick={() => void submit({ action: "confirm", plan: plan.plan, captions, subtitleMode, ...(checked === consent ? { reviewed: true as const } : {}) })}>确认这版并剪辑</button></footer></>}
    {command.busy && <span role="status">正在保存…</span>}
    {!old && job.state === "cancelled" && <button disabled={command.busy} onClick={() => void submit({ action: "reopen" })}>重开建议</button>}
    {!old && job.runId && <button onClick={() => openRun(job.runId!)}>{run?.state === "succeeded" ? "查看成片" : "查看制作进度"}</button>}
    </div>
  </details>;
}
