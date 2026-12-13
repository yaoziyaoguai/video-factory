import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Maximize2, Minimize2, Pause, Play, RotateCcw, SkipBack, SkipForward, VolumeX } from "lucide-react";
import type { EditCandidate, EditSource } from "../../shared/agent/generated/contracts.js";
import {
  formatCandidateSource,
  formatClockMs,
  formatDurationText,
  mapOutputTimeToPosition,
  type EditTimeline,
  type TimelineGroup,
} from "../../shared/agent/edit-presentation.js";
import { blobUrl } from "./review-content.js";

export interface SourceInspectRequest {
  candidate: EditCandidate;
  source: EditSource;
  withContext: boolean;
  nonce: number;
}

export interface EditProxyPlayerProps {
  timeline: EditTimeline;
  canvas?: { width: number; height: number } | undefined;
  versionKey: string;
  onOutputTimeChange?: ((outputMs: number, subIndex: number, groupIndex: number) => void) | undefined;
  seekRequest?: { outputMs: number; autoplay?: boolean; nonce: number } | null | undefined;
  inspectRequest?: SourceInspectRequest | null | undefined;
  onExitInspect?: (() => void) | undefined;
  onPlayStart?: (() => void) | undefined;
}

const CUT_EPSILON_MS = 25;
const CONTEXT_PAD_MS = 700;

/**
 * 连续代理预览播放器（E2）：
 * - 仅按需读取已有 previewBlobId（当前段 + 下一跨源/非相邻段），绝不触发渲染、模型请求或新建 run；
 * - 双槽位静音切换（备用槽始终 muted + paused，出段先 pause + mute 再切入），避免串音与跳回起点；
 * - 高频 rAF + timeupdate + ended 联合判定切点，支持跨源 seek、同源非相邻、末尾 ended、快速拖动、自动播放拒绝、加载失败重试与版本切换清理。
 */
export function EditProxyPlayer({
  timeline,
  canvas,
  versionKey,
  onOutputTimeChange,
  seekRequest = null,
  inspectRequest = null,
  onExitInspect,
  onPlayStart,
}: EditProxyPlayerProps) {
  const deck0Ref = useRef<HTMLVideoElement | null>(null);
  const deck1Ref = useRef<HTMLVideoElement | null>(null);
  const inspectVideoRef = useRef<HTMLVideoElement | null>(null);
  const mountedVideosRef = useRef<Set<HTMLVideoElement>>(new Set());

  const releaseVideoNode = useCallback((video: HTMLVideoElement | null) => {
    if (!video) return;
    video.pause();
    video.muted = true;
    video.removeAttribute("src");
    video.load?.();
    mountedVideosRef.current.delete(video);
  }, []);

  const bindDeck0Ref = useCallback((node: HTMLVideoElement | null) => {
    const prev = deck0Ref.current;
    if (prev && prev !== node) releaseVideoNode(prev);
    deck0Ref.current = node;
    if (node) mountedVideosRef.current.add(node);
  }, [releaseVideoNode]);

  const bindDeck1Ref = useCallback((node: HTMLVideoElement | null) => {
    const prev = deck1Ref.current;
    if (prev && prev !== node) releaseVideoNode(prev);
    deck1Ref.current = node;
    if (node) mountedVideosRef.current.add(node);
  }, [releaseVideoNode]);

  const bindInspectRef = useCallback((node: HTMLVideoElement | null) => {
    const prev = inspectVideoRef.current;
    if (prev && prev !== node) releaseVideoNode(prev);
    inspectVideoRef.current = node;
    if (node) mountedVideosRef.current.add(node);
  }, [releaseVideoNode]);

  const [activeDeck, setActiveDeck] = useState<0 | 1>(0);
  const activeDeckRef = useRef<0 | 1>(0);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(false);
  const [ended, setEnded] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const cuedVersionRef = useRef<string>("");
  const [outputMs, setOutputMs] = useState(0);
  const outputMsRef = useRef(0);
  const [activeGroupIdx, setActiveGroupIdx] = useState(0);
  const activeGroupIdxRef = useRef(0);
  const [activeSubIdx, setActiveSubIdx] = useState(0);
  const activeSubIdxRef = useRef(0);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [mediaError, setMediaError] = useState<{ groupIndex: number; sourceIndex: number; message: string } | null>(null);

  // 原片查看模式：进入时暂存整版输出位置，退出后精确恢复。
  const savedOutputMsRef = useRef<number | null>(null);
  const [inspectPlaying, setInspectPlaying] = useState(false);
  const [inspectError, setInspectError] = useState("");
  const inspectStopAtMsRef = useRef(0);
  const inspectRafRef = useRef<number | null>(null);

  const seekEpochRef = useRef(0);
  const seekingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const onOutputTimeChangeRef = useRef(onOutputTimeChange);
  onOutputTimeChangeRef.current = onOutputTimeChange;
  const onPlayStartRef = useRef(onPlayStart);
  onPlayStartRef.current = onPlayStart;

  const getDeck = useCallback((idx: 0 | 1) => (idx === 0 ? deck0Ref.current : deck1Ref.current), []);

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const stopInspectRaf = useCallback(() => {
    if (inspectRafRef.current !== null) {
      cancelAnimationFrame(inspectRafRef.current);
      inspectRafRef.current = null;
    }
  }, []);

  const pauseAllProxyDecks = useCallback(() => {
    stopRaf();
    playingRef.current = false;
    setPlaying(false);
    for (const idx of [0, 1] as const) {
      const video = getDeck(idx);
      if (video) {
        video.pause();
        video.muted = true;
      }
    }
  }, [getDeck, stopRaf]);

  const preloadNextGroup = useCallback((currentGroupIndex: number, currentDeck: 0 | 1) => {
    const nextGroup = timelineRef.current.groups[currentGroupIndex + 1];
    const standbyIdx: 0 | 1 = currentDeck === 0 ? 1 : 0;
    const standby = getDeck(standbyIdx);
    if (!standby) return;
    standby.pause();
    standby.muted = true;
    if (!nextGroup) return;
    const url = blobUrl(nextGroup.source.previewBlobId);
    const targetSec = nextGroup.sourceStartMs / 1000;
    if (standby.getAttribute("src") !== url) {
      standby.preload = "auto";
      standby.src = url;
      const onLoaded = () => {
        if (activeDeckRef.current === standbyIdx) return;
        standby.muted = true;
        standby.pause();
        try {
          if (Math.abs(standby.currentTime - targetSec) > 0.02) standby.currentTime = targetSec;
        } catch { /* metadata 未就绪时等待真正切换再定位 */ }
      };
      standby.addEventListener("loadedmetadata", onLoaded, { once: true });
      standby.load?.();
    } else if (standby.readyState >= 1) {
      try {
        if (Math.abs(standby.currentTime - targetSec) > 0.02) standby.currentTime = targetSec;
      } catch { /* 忽略预定位失败 */ }
    }
  }, [getDeck]);

  const reportPosition = useCallback((ms: number, subIndex: number, groupIndex: number) => {
    outputMsRef.current = ms;
    activeSubIdxRef.current = subIndex;
    activeGroupIdxRef.current = groupIndex;
    setOutputMs(ms);
    setActiveSubIdx(subIndex);
    setActiveGroupIdx(groupIndex);
    onOutputTimeChangeRef.current?.(ms, subIndex, groupIndex);
  }, []);

  const safePlayDeck = useCallback((video: HTMLVideoElement, epoch: number) => {
    if (epoch !== seekEpochRef.current) return;
    video.muted = false;
    onPlayStartRef.current?.();
    const promise = video.play();
    if (promise && typeof promise.catch === "function") {
      void promise.catch((error: Error) => {
        if (epoch !== seekEpochRef.current) return;
        if (error?.name === "AbortError") return;
        video.pause();
        playingRef.current = false;
        setPlaying(false);
        setAutoplayBlocked(true);
      });
    }
  }, []);

  const cueGroupAt = useCallback((
    group: TimelineGroup,
    sourceTimeMs: number,
    targetOutputMs: number,
    subIndex: number,
    autoplay: boolean,
    preferStandby = false,
  ) => {
    const epoch = ++seekEpochRef.current;
    setMediaError(null);
    setAutoplayBlocked(false);
    setEnded(false);

    const outgoingIdx = activeDeckRef.current;
    const outgoing = getDeck(outgoingIdx);
    const standbyIdx: 0 | 1 = outgoingIdx === 0 ? 1 : 0;
    const standby = getDeck(standbyIdx);

    const url = blobUrl(group.source.previewBlobId);
    const targetSec = Math.max(0, sourceTimeMs / 1000);

    // 出段先停再静音，杜绝切点串音。
    if (outgoing) {
      outgoing.pause();
      outgoing.muted = true;
    }

    const canUseStandby = Boolean(
      preferStandby
        && standby
        && standby.getAttribute("src") === url
        && standby.readyState >= 1
        && !standby.error,
    );
    const targetIdx: 0 | 1 = canUseStandby ? standbyIdx : outgoingIdx;
    const targetVideo = getDeck(targetIdx);

    activeDeckRef.current = targetIdx;
    setActiveDeck(targetIdx);
    reportPosition(targetOutputMs, subIndex, group.groupIndex);
    playingRef.current = autoplay;
    setPlaying(autoplay);

    if (!targetVideo) return;

    const applySeekAndStart = () => {
      if (epoch !== seekEpochRef.current) return;
      try {
        if (Math.abs(targetVideo.currentTime - targetSec) > 0.015) {
          seekingRef.current = true;
          const finishSeek = () => {
            if (epoch !== seekEpochRef.current) return;
            seekingRef.current = false;
            if (autoplay && playingRef.current) safePlayDeck(targetVideo, epoch);
          };
          targetVideo.addEventListener("seeked", finishSeek, { once: true });
          targetVideo.currentTime = targetSec;
          // jsdom / 立即就绪环境未必派发 seeked；同步释放保护。
          if (Math.abs(targetVideo.currentTime - targetSec) <= 0.05 && targetVideo.seeking === false) {
            targetVideo.removeEventListener("seeked", finishSeek);
            finishSeek();
          }
          return;
        }
      } catch {
        seekingRef.current = false;
      }
      seekingRef.current = false;
      if (autoplay && playingRef.current) safePlayDeck(targetVideo, epoch);
    };

    if (targetVideo.getAttribute("src") !== url) {
      seekingRef.current = true;
      targetVideo.preload = "auto";
      targetVideo.src = url;
      const onLoaded = () => {
        if (epoch !== seekEpochRef.current) return;
        applySeekAndStart();
      };
      targetVideo.addEventListener("loadedmetadata", onLoaded, { once: true });
      targetVideo.load?.();
      // 若浏览器/测试环境同步已有元数据，立即定位。
      if (targetVideo.readyState >= 1) {
        targetVideo.removeEventListener("loadedmetadata", onLoaded);
        applySeekAndStart();
      }
    } else if (targetVideo.readyState >= 1) {
      applySeekAndStart();
    } else {
      seekingRef.current = true;
      const onLoaded = () => {
        if (epoch !== seekEpochRef.current) return;
        applySeekAndStart();
      };
      targetVideo.addEventListener("loadedmetadata", onLoaded, { once: true });
    }

    preloadNextGroup(group.groupIndex, targetIdx);
  }, [getDeck, preloadNextGroup, reportPosition, safePlayDeck]);

  const seekToOutputMs = useCallback((targetMs: number, autoplay?: boolean) => {
    const tl = timelineRef.current;
    const mapped = mapOutputTimeToPosition(tl, targetMs);
    if (!mapped) return;
    const shouldPlay = autoplay ?? playingRef.current;
    cueGroupAt(mapped.group, mapped.sourceTimeMs, mapped.clampedOutputMs, mapped.subIndex, shouldPlay, false);
  }, [cueGroupAt]);

  const advanceAfterCurrentGroup = useCallback(() => {
    const tl = timelineRef.current;
    const nextGroupIndex = activeGroupIdxRef.current + 1;
    if (nextGroupIndex < tl.groups.length) {
      const nextGroup = tl.groups[nextGroupIndex]!;
      const nextSubIndex = tl.subSegments.findIndex(sub => sub === nextGroup.subSegments[0]);
      cueGroupAt(
        nextGroup,
        nextGroup.sourceStartMs,
        nextGroup.outputStartMs,
        Math.max(0, nextSubIndex),
        true,
        true,
      );
      return;
    }
    // 到达整版末尾：停止在总时长处，不循环也不跳回 0。
    pauseAllProxyDecks();
    setEnded(true);
    const lastSub = Math.max(0, tl.subSegments.length - 1);
    const lastGroup = Math.max(0, tl.groups.length - 1);
    reportPosition(tl.totalDurationMs, lastSub, lastGroup);
  }, [cueGroupAt, pauseAllProxyDecks, reportPosition]);

  const checkPlaybackTick = useCallback(() => {
    if (!playingRef.current || seekingRef.current) return;
    const tl = timelineRef.current;
    const group = tl.groups[activeGroupIdxRef.current];
    const video = getDeck(activeDeckRef.current);
    if (!group || !video) return;

    const mediaMs = video.currentTime * 1000;
    if (mediaMs >= group.sourceEndMs - CUT_EPSILON_MS) {
      advanceAfterCurrentGroup();
      return;
    }
    const clampedMediaMs = Math.max(group.sourceStartMs, Math.min(group.sourceEndMs, mediaMs));
    const currentOutputMs = group.outputStartMs + (clampedMediaMs - group.sourceStartMs);
    const mapped = mapOutputTimeToPosition(tl, currentOutputMs);
    if (mapped) {
      reportPosition(currentOutputMs, mapped.subIndex, group.groupIndex);
    }
  }, [advanceAfterCurrentGroup, getDeck, reportPosition]);

  // 高频 rAF 循环检测切点与更新输出时钟，避免仅依赖低频 timeupdate。
  useEffect(() => {
    if (!playing || inspectRequest) {
      stopRaf();
      return;
    }
    let active = true;
    const loop = () => {
      if (!active || !playingRef.current) return;
      checkPlaybackTick();
      if (active && playingRef.current) {
        rafRef.current = requestAnimationFrame(loop);
      }
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => {
      active = false;
      stopRaf();
    };
  }, [playing, inspectRequest, checkPlaybackTick, stopRaf]);

  // 版本/选段切换时暂停双槽位、重置时钟与错误态；若此时处于原片查看态，仅重置版本标记，
  // 退出原片查看、整版双槽位重新挂载后由下方 effect 立即绑定新版本 src，避免黑屏。
  const isInspecting = Boolean(inspectRequest);
  useEffect(() => {
    seekEpochRef.current++;
    pauseAllProxyDecks();
    setEnded(false);
    setExpanded(false);
    setMediaError(null);
    setAutoplayBlocked(false);
    savedOutputMsRef.current = null;
    cuedVersionRef.current = "";
    if (isInspecting) {
      reportPosition(0, 0, 0);
      return;
    }
    if (timeline.groups.length > 0) {
      const first = timeline.groups[0]!;
      cuedVersionRef.current = versionKey;
      cueGroupAt(first, first.sourceStartMs, 0, 0, false, false);
    } else {
      reportPosition(0, 0, 0);
    }
  }, [versionKey, timeline.totalDurationMs, timeline.groups.length]);

  // 响应外部跳段/定位请求。
  useEffect(() => {
    if (!seekRequest || inspectRequest) return;
    seekToOutputMs(seekRequest.outputMs, seekRequest.autoplay);
  }, [seekRequest?.nonce]);

  // 原片查看模式：暂停整版预览、记录原位置、播放准确原片区间或上下文区间；
  // 退出原片查看后双槽位重新挂载，无论期间是否发生版本切换都保证立即为活动槽位绑定并加载有效 src。
  useEffect(() => {
    stopInspectRaf();
    if (!inspectRequest) {
      const inspectVideo = inspectVideoRef.current;
      if (inspectVideo) inspectVideo.pause();
      setInspectPlaying(false);
      setInspectError("");
      const tl = timelineRef.current;
      if (tl.groups.length > 0) {
        const activeVideo = getDeck(activeDeckRef.current);
        const needsCue = cuedVersionRef.current !== versionKey || !activeVideo?.getAttribute("src");
        if (savedOutputMsRef.current !== null && cuedVersionRef.current === versionKey) {
          const restoreMs = Math.max(0, Math.min(tl.totalDurationMs, savedOutputMsRef.current));
          savedOutputMsRef.current = null;
          seekToOutputMs(restoreMs, false);
        } else if (needsCue) {
          savedOutputMsRef.current = null;
          const first = tl.groups[0]!;
          cuedVersionRef.current = versionKey;
          cueGroupAt(first, first.sourceStartMs, 0, 0, false, false);
        }
      } else {
        savedOutputMsRef.current = null;
        reportPosition(0, 0, 0);
      }
      return;
    }

    if (savedOutputMsRef.current === null) {
      savedOutputMsRef.current = outputMsRef.current;
    }
    pauseAllProxyDecks();
    setInspectError("");
    const { candidate, source, withContext } = inspectRequest;
    const startMs = Math.max(0, candidate.startMs - (withContext ? CONTEXT_PAD_MS : 0));
    const endMs = Math.min(source.durationMs, candidate.endMs + (withContext ? CONTEXT_PAD_MS : 0));
    inspectStopAtMsRef.current = endMs;

    const video = inspectVideoRef.current;
    if (!video) return;
    const url = blobUrl(source.previewBlobId);
    const applyStartTime = () => {
      try {
        video.currentTime = startMs / 1000;
      } catch { /* 忽略初始未加载错误 */ }
    };
    if (video.getAttribute("src") !== url) {
      video.src = url;
      video.load?.();
    }
    applyStartTime();
    let onMeta: (() => void) | null = null;
    if (video.readyState < 1) {
      onMeta = () => applyStartTime();
      video.addEventListener("loadedmetadata", onMeta, { once: true });
    }
    onPlayStartRef.current?.();
    setInspectPlaying(true);
    const p = video.play();
    if (p && typeof p.catch === "function") {
      void p.catch((error: Error) => {
        if (error?.name === "AbortError") return;
        setInspectPlaying(false);
        setInspectError("原片暂时无法自动播放，请点击播放器上的播放键继续。");
      });
    }
    return () => {
      if (onMeta) video.removeEventListener("loadedmetadata", onMeta);
    };
  }, [inspectRequest?.nonce, inspectRequest ? 1 : 0]);

  useEffect(() => {
    if (!inspectRequest || !inspectPlaying) {
      stopInspectRaf();
      return;
    }
    let active = true;
    const tick = () => {
      if (!active) return;
      const video = inspectVideoRef.current;
      if (video && inspectStopAtMsRef.current > 0 && video.currentTime * 1000 >= inspectStopAtMsRef.current - CUT_EPSILON_MS) {
        video.pause();
        setInspectPlaying(false);
        return;
      }
      inspectRafRef.current = requestAnimationFrame(tick);
    };
    inspectRafRef.current = requestAnimationFrame(tick);
    return () => {
      active = false;
      stopInspectRaf();
    };
  }, [inspectRequest, inspectPlaying, stopInspectRaf]);

  // 卸载清理：停止循环、暂停并清掉所有挂过的媒体源（兼容 React 19 卸载先置空 ref）。
  useEffect(() => () => {
    seekEpochRef.current++;
    stopRaf();
    stopInspectRaf();
    for (const video of Array.from(mountedVideosRef.current)) {
      releaseVideoNode(video);
    }
  }, [releaseVideoNode, stopRaf, stopInspectRaf]);

  const togglePlayPause = () => {
    if (timeline.groups.length === 0) return;
    if (playingRef.current) {
      pauseAllProxyDecks();
      return;
    }
    if (ended || outputMsRef.current >= timeline.totalDurationMs - CUT_EPSILON_MS) {
      seekToOutputMs(0, true);
      return;
    }
    seekToOutputMs(outputMsRef.current, true);
  };

  const jumpGroup = (delta: -1 | 1) => {
    const nextIdx = Math.max(0, Math.min(timeline.groups.length - 1, activeGroupIdxRef.current + delta));
    const group = timeline.groups[nextIdx];
    if (!group) return;
    seekToOutputMs(group.outputStartMs, playingRef.current);
  };

  const retryFailedSegment = () => {
    const group = timeline.groups[mediaError?.groupIndex ?? activeGroupIdxRef.current];
    if (!group) return;
    const subIndex = timeline.subSegments.findIndex(sub => sub === group.subSegments[0]);
    cueGroupAt(group, group.sourceStartMs, group.outputStartMs, Math.max(0, subIndex), true, false);
  };

  const aspectStyle = canvas ? { aspectRatio: `${canvas.width} / ${canvas.height}`, objectFit: "contain" as const } : undefined;
  const currentGroup = timeline.groups[activeGroupIdx];

  // 原片查看模式
  if (inspectRequest) {
    const { candidate, source, withContext } = inspectRequest;
    const inspectStartMs = Math.max(0, candidate.startMs - (withContext ? CONTEXT_PAD_MS : 0));
    const inspectEndMs = Math.min(source.durationMs, candidate.endMs + (withContext ? CONTEXT_PAD_MS : 0));
    const inspectDurationMs = Math.max(0, inspectEndMs - inspectStartMs);
    return (
      <section className="edit-proxy-player edit-inspect-mode" aria-label="原片查看">
        <div className="edit-inspect-header">
          <div>
            <strong>
              原片查看 · {formatCandidateSource(candidate, "source")}
              {withContext ? "（含前后上下文）" : ""}
            </strong>
            <small>
              当前播放器时长 {formatDurationText(inspectDurationMs)} · {source.name}
              {!source.hasAudio ? " · 无声原片" : ""}
            </small>
          </div>
          {onExitInspect && (
            <button type="button" className="edit-primary-btn" onClick={onExitInspect}>
              <ArrowLeft size={14} />返回整版预览（{formatClockMs(savedOutputMsRef.current ?? outputMs)}）
            </button>
          )}
        </div>
        <div className="edit-player-stage">
          <video
            ref={bindInspectRef}
            style={aspectStyle}
            controls
            playsInline
            preload="metadata"
            aria-label="播放原片区间"
            src={blobUrl(source.previewBlobId)}
            onPlay={() => { setInspectPlaying(true); setInspectError(""); }}
            onPause={() => setInspectPlaying(false)}
            onTimeUpdate={e => {
              if (inspectStopAtMsRef.current > 0 && e.currentTarget.currentTime * 1000 >= inspectStopAtMsRef.current - CUT_EPSILON_MS) {
                e.currentTarget.pause();
                setInspectPlaying(false);
              }
            }}
            onError={() => {
              setInspectPlaying(false);
              setInspectError(`来源 ${candidate.slot + 1} 预览加载失败，请重试或检查原素材。`);
            }}
          />
        </div>
        {inspectError && <p role="alert" className="edit-player-alert">{inspectError}</p>}
      </section>
    );
  }

  return (
    <section
      className="edit-proxy-player"
      aria-label="整版连续代理预览"
      data-playing={playing || undefined}
      data-ended={ended || undefined}
      data-expanded={expanded || undefined}
    >
      <div className="edit-player-stage">
        {([0, 1] as const).map(deckIdx => {
          const isActive = activeDeck === deckIdx;
          return (
            <video
              key={deckIdx}
              ref={deckIdx === 0 ? bindDeck0Ref : bindDeck1Ref}
              className={isActive ? "edit-deck-active" : "edit-deck-standby"}
              hidden={!isActive}
              aria-hidden={!isActive || undefined}
              tabIndex={isActive ? undefined : -1}
              muted={!isActive}
              playsInline
              preload={isActive ? "auto" : "metadata"}
              style={aspectStyle}
              aria-label={isActive ? "整版预览播放器" : undefined}
              onTimeUpdate={() => { if (isActive) checkPlaybackTick(); }}
              onEnded={() => {
                if (isActive && playingRef.current) advanceAfterCurrentGroup();
              }}
              onError={() => {
                if (!isActive) return;
                const failedGroup = timelineRef.current.groups[activeGroupIdxRef.current];
                if (!failedGroup) return;
                seekEpochRef.current++;
                pauseAllProxyDecks();
                setMediaError({
                  groupIndex: failedGroup.groupIndex,
                  sourceIndex: failedGroup.sourceIndex,
                  message: `素材 ${failedGroup.sourceIndex} 预览加载失败，未跳过该段。请重试加载或检查原素材。`,
                });
              }}
            />
          );
        })}
        {!playing && !mediaError && timeline.totalDurationMs > 0 && (
          <button
            type="button"
            className="edit-player-overlay-btn"
            onClick={togglePlayPause}
          >
            {ended ? <RotateCcw size={16} /> : <Play size={16} />}
            {ended
              ? `重播整版 · ${formatDurationText(timeline.totalDurationMs)}`
              : outputMs > 0
                ? `继续预览 · ${formatClockMs(outputMs)} / ${formatClockMs(timeline.totalDurationMs, true)}`
                : `整版预览 · 点击播放（${formatDurationText(timeline.totalDurationMs)}）`}
          </button>
        )}
      </div>

      <div className="edit-player-controls">
        <button
          type="button"
          className="edit-primary-btn"
          aria-label={playing ? "暂停整版预览" : ended ? "重播整版预览" : "播放整版预览"}
          disabled={timeline.totalDurationMs <= 0}
          onClick={togglePlayPause}
        >
          {playing ? <Pause size={14} /> : ended ? <RotateCcw size={14} /> : <Play size={14} />}
          {playing ? "暂停" : ended ? "重播" : "播放"}
        </button>
        <button
          type="button"
          aria-label="上一连续段"
          disabled={activeGroupIdx <= 0}
          onClick={() => jumpGroup(-1)}
        >
          <SkipBack size={14} />
        </button>
        <button
          type="button"
          aria-label="下一连续段"
          disabled={activeGroupIdx >= timeline.groups.length - 1}
          onClick={() => jumpGroup(1)}
        >
          <SkipForward size={14} />
        </button>
        <time className="edit-player-clock" aria-label="当前整版播放进度">
          {formatClockMs(outputMs)} / {formatClockMs(timeline.totalDurationMs, true)}
        </time>
        <button
          type="button"
          className="edit-player-expand-btn"
          aria-label={expanded ? "收起预览画面" : "放大预览画面"}
          aria-pressed={expanded}
          title={expanded ? "收起预览画面" : "放大预览画面"}
          onClick={() => setExpanded(value => !value)}
        >
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <input
          type="range"
          className="edit-player-scrubber"
          aria-label="整版预览进度"
          min={0}
          max={Math.max(1, timeline.totalDurationMs)}
          step={50}
          value={Math.min(outputMs, timeline.totalDurationMs)}
          disabled={timeline.totalDurationMs <= 0}
          onChange={event => {
            const target = Number(event.target.value);
            seekToOutputMs(target, playingRef.current);
          }}
        />
      </div>

      <div className="edit-player-footnote">
        <span>
          {currentGroup
            ? `当前：素材 ${currentGroup.sourceIndex}（${formatDurationText(currentGroup.durationMs)}） · 第 ${currentGroup.groupIndex + 1}/${timeline.groups.length} 镜`
            : "暂无可预览片段"}
          {currentGroup && !currentGroup.source.hasAudio && (
            <> · <VolumeX size={12} aria-hidden="true" /> 无声原片</>
          )}
        </span>
        <small>代理预览不含最终混音与字幕烧录效果</small>
      </div>

      {autoplayBlocked && (
        <p role="status" className="edit-player-alert">
          浏览器限制了自动播放，请点击「播放」继续整版预览。
        </p>
      )}
      {mediaError && (
        <div role="alert" className="edit-player-alert">
          <span>{mediaError.message}</span>
          <button type="button" onClick={retryFailedSegment}>重试当前段</button>
        </div>
      )}
    </section>
  );
}
