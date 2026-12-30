import { stereoWav } from "./media-probe.js";
import { renderedCues } from "./subtitle-service.js";
import { subtitleText } from "./subtitle-track.js";
import { frame } from "./cut-clock.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import type {
  FramingPreset,
  MediaContent,
  MixedConcatAudioMix,
  MixedConcatDataCards,
  MixedConcatMusic,
  MixedConcatVisualPatches,
  RenderParameters,
  SubtitleLayout,
} from "../../shared/agent/generated/contracts.js";
import { FRAMING_PRESETS, isFramingPreset } from "../../shared/agent/edit-assembly.js";
import { buildSidechainHoldControlFilters, resolveAudioMixConfig } from "./finishing-rhythm.js";
import { musicFilters, musicEnvelope, musicWindows } from "./music-timeline.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import {
  archiveBlob,
  attribution,
  zipStream,
  type ArchiveEntry,
} from "./export-bundle.js";
import { blobSources } from "./material-store.js";
import {
  probeAudioOutputFile,
  probeImageFile,
  probeVideoFile,
} from "./media-probe.js";
import type { ProductionBlobs, BlobRow } from "./production-blobs.js";
import { operationsFor, runRow, snapshotFor } from "./production-store.js";
import { codeProjectInputPath } from "./creative-runner.js";
import { digestOf } from "./util.js";

interface Asset {
  id: string;
  name: string;
  path: string;
  disk: string;
  duration: number | null;
  width: number;
  height: number;
  audio: boolean;
  kind: "video" | "audio" | "image";
  blobId: string;
  rate: number | null;
}
interface Cut {
  asset: Asset;
  at: number;
  start: number;
  length: number;
  gain: number;
  offsetMs?: number;
  envelope?: ReturnType<typeof musicEnvelope>;
  fadeIn?: number;
  fadeOut?: number;
  duck?: boolean;
  fit?: string;
  motion?: string;
  framing?: FramingPreset;
}
type UnsupportedFinishingEffect = "timeAnchors" | "flipHorizontal" | "visualPatches" | "lipSync";

interface FinishingExportFallback {
  effects: UnsupportedFinishingEffect[];
  notice: string;
  renderedMaster: string;
  originalMedia: Array<{ slot: number; name: string; media: string; kind: Asset["kind"] }>;
  visualPatches?: MixedConcatVisualPatches;
}

const FINISHING_EFFECT_LABELS: Record<UnsupportedFinishingEffect, string> = {
  timeAnchors: "分段画面重定时",
  flipHorizontal: "水平镜像",
  visualPatches: "画面遮罩与贴片",
  lipSync: "口型同步",
};

function detectNonLosslessFinishingEffects(
  pars: RenderParameters | undefined,
): UnsupportedFinishingEffect[] {
  if (!pars || pars.assembly !== "mixed_concat") return [];
  const effects: UnsupportedFinishingEffect[] = [];
  if (pars.segments.some((s) => s.kind === "video" && "timeAnchors" in s && Boolean(s.timeAnchors?.length))) {
    effects.push("timeAnchors");
  }
  if (pars.segments.some((s) => "flipHorizontal" in s && s.flipHorizontal === true)) {
    effects.push("flipHorizontal");
  }
  if (pars.visualPatches?.length) {
    effects.push("visualPatches");
  }
  const legacyLip = (pars as { lipSync?: unknown }).lipSync;
  if (
    legacyLip === true
    || (typeof legacyLip === "object" && legacyLip !== null && (legacyLip as { enabled?: unknown }).enabled === true)
  ) {
    effects.push("lipSync");
  }
  return effects;
}

interface Timeline {
  name: string;
  fps: number;
  width: number;
  height: number;
  duration: number;
  visual: Cut[];
  bridgeAudio: Cut[];
  voice: Cut[];
  music: Cut[];
  bed?: MixedConcatMusic;
  audioMix?: MixedConcatAudioMix;
  dataCards?: MixedConcatDataCards;
  subtitleLayout?: SubtitleLayout;
  finishingFallback?: FinishingExportFallback;
  assets: Asset[];
  subtitles?: string;
}

async function timeline(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  owner: string,
  runId: string,
  revisionId?: string,
): Promise<Timeline> {
  const run = runRow(db, runId);
  if (run.owner_id !== owner)
    throw new AgentError("NOT_FOUND", "没有找到这次制作。");
  const spec = snapshotFor(db, run).spec,
    rows = operationsFor(db, run.id);
  const row = revisionId
    ? rows.find((r) => r.output_revision_id === revisionId)
    : rows.find((r) => r.id === spec.finalOutput.operationId);
  if (!row?.output_blob_id || row.state !== "succeeded")
    throw new AgentError("NOT_FOUND", "没有找到可导出的成片修订。");
  const base = blobs.get(owner, row.output_blob_id);
  if (!base.mime_type.startsWith("video/"))
    throw new AgentError("INVALID_INPUT", "请选择视频成片。");
  const final = await probeVideoFile(blobs.filePath(base.digest));
  const op = spec.operations.find((o) => o.operationId === row.id)!;
  const all = new Map<string, Asset>(),
    slots: Asset[] = [];
  async function asset(blob: BlobRow, name: string) {
    const existing = all.get(blob.id);
    if (existing) return existing;
    blobs.verify(blob);
    const disk = blobs.filePath(blob.digest);
    const kind = blob.mime_type.startsWith("video/")
      ? "video"
      : blob.mime_type.startsWith("audio/")
        ? "audio"
        : "image";
    const facts =
      kind === "video"
        ? await probeVideoFile(disk)
        : kind === "image"
          ? await probeImageFile(disk)
          : null;
    const suffix = codeProjectInputPath(
      0,
      blob.mime_type as MediaContent["mimeType"],
    )
      .split(".")
      .at(-1)!;
    const result: Asset = {
      id: "m" + (all.size + 1),
      name,
      path: "media/" + blob.digest + "." + suffix,
      disk,
      kind,
      rate:
        facts && "nominalFrameRate" in facts
          ? (facts.nominalFrameRate ?? facts.frameRate)
          : null,
      width: facts && "displayWidth" in facts ? facts.displayWidth! : facts?.width ?? 0,
      height: facts && "displayHeight" in facts ? facts.displayHeight! : facts?.height ?? 0,
      duration:
        kind === "video" && facts && "videoDurationMs" in facts
          ? facts.videoDurationMs
          : kind === "audio"
            ? (await probeAudioOutputFile(disk)).durationMs
            : blob.duration_ms,
      audio:
        kind === "audio" || !!(facts && "hasAudio" in facts && facts.hasAudio),
      blobId: blob.id,
    };
    all.set(blob.id, result);
    return result;
  }
  const pars = op.kind === "render" ? op.parameters : undefined;
  const visual: Cut[] = [],
    bridgeAudio: Cut[] = [],
    voice: Cut[] = [],
    music: Cut[] = [];
  let at = 0;
  function picture(
    a: Asset,
    start: number,
    length: number,
    gain: number,
    fit?: string,
    motion?: string,
    framing?: FramingPreset,
  ) {
    visual.push({
      asset: a,
      at,
      start,
      length,
      gain,
      ...(fit ? { fit } : {}),
      ...(motion ? { motion } : {}),
      ...(framing ? { framing } : {}),
    });
    at += length;
  }
  let finishingFallback: FinishingExportFallback | undefined;
  if (!pars || pars.assembly === "code_project" || pars.assembly === "audio_podcast")
    picture(await asset(base, run.title), 0, final.durationMs, 1);
  else {
    for (const [i, ref] of op.inputs.entries()) {
      const blob = archiveBlob(
        db,
        blobs,
        owner,
        run.conversation_id,
        ref,
        runId,
        run.work_id,
      );
      const name =
        ref.kind === "artifact_revision"
          ? (db
              .prepare("SELECT title FROM artifacts WHERE id=? AND owner_id=?")
              .pluck()
              .get(ref.artifactId, owner) as string)
          : "素材 " + (i + 1);
      slots.push(await asset(blob, name));
    }
    const nonLosslessEffects = detectNonLosslessFinishingEffects(pars);
    if (nonLosslessEffects.length > 0 && pars.assembly === "mixed_concat") {
      // 外部工程（FCPXML/OTIO/剪映草稿）无法无损表达分段重定时/镜像/贴片/口型；
      // 沿用成片扁平化主轨机制保留可播放精修成片与全部原始素材，不冒充原生可分层效果、不静默丢改动。
      const master = await asset(base, `${run.title}（主轨成片）`);
      picture(master, 0, final.durationMs, 1);
      const labels = nonLosslessEffects.map((effect) => FINISHING_EFFECT_LABELS[effect]).join("、");
      finishingFallback = {
        effects: nonLosslessEffects,
        notice: `${labels} 已合入主轨成片，在外部剪辑软件中无法单独调整。原素材保存在 media/ 目录，署名见 ATTRIBUTION.txt。要修改这些效果，请回到 Frame 的原作品。`,
        renderedMaster: master.path,
        originalMedia: slots.map((item, slot) => ({
          slot,
          name: item.name,
          media: item.path,
          kind: item.kind,
        })),
        ...(pars.visualPatches?.length ? { visualPatches: pars.visualPatches } : {}),
      };
    } else {
      if (pars.assembly === "ordered_concat")
        for (const [i, a] of slots.entries())
          picture(
            a,
            0,
            a.duration!,
            pars.audioMode === "preserve" ? 1 : 0,
            pars.visualStyles?.find((style) => style.inputSlot === i)?.fitMode ??
              pars.fitMode,
          );
      else if (pars.assembly === "narrated_concat")
        for (const slot of pars.videoInputSlots) {
          const a = slots[slot]!;
          picture(
            a,
            0,
            a.duration!,
            0,
            pars.visualStyles?.find((style) => style.inputSlot === slot)
              ?.fitMode ?? pars.fitMode,
          );
        }
      else
        for (const s of pars.segments) {
          const originalGain =
            pars.assembly === "mixed_concat" && s.kind === "video"
              ? "originalGain" in s
                ? (s.originalGain ?? 1)
                : 1
              : 0;
          const framing = pars.assembly === "mixed_concat" && s.kind === "video" && "framing" in s ? s.framing : undefined;
          const picSource = pars.assembly === "mixed_concat" && s.kind === "video" && "pictureSource" in s ? s.pictureSource : undefined;
          const splitPicture = s.kind === "video" && picSource !== undefined && (picSource.inputSlot !== s.inputSlot || picSource.startMs !== s.startMs);
          if (splitPicture && s.kind === "video" && picSource) {
            const audioAsset = slots[s.inputSlot]!;
            if (originalGain > 0 && audioAsset.audio) {
              bridgeAudio.push({
                asset: audioAsset,
                at,
                start: s.startMs,
                length: s.durationMs,
                gain: originalGain,
              });
            }
            picture(
              slots[picSource.inputSlot]!,
              picSource.startMs,
              s.durationMs,
              0,
              s.fitMode ?? pars.fitMode,
              undefined,
              framing,
            );
          } else {
            picture(
              slots[s.inputSlot]!,
              s.kind === "video" ? s.startMs : 0,
              s.durationMs,
              originalGain,
              s.fitMode ?? pars.fitMode,
              s.kind === "image" ? s.kenBurns : undefined,
              framing,
            );
          }
        }
      if (
        pars.assembly === "narrated_concat" &&
        frame(final.videoDurationMs - at, pars.fps) > 0
      ) {
        // 最后一帧停留来自已经冻结的成片，源镜头不必虚构额外的可播放时段。
        picture(
          await asset(base, "旁白尾帧停留"),
          at,
          final.videoDurationMs - at,
          0,
        );
      }
      const narrator =
        pars.assembly === "mixed_concat"
          ? pars.narration
          : "narrationInputSlot" in pars
            ? { inputSlot: pars.narrationInputSlot, timelineStartMs: 0, gain: 1 }
            : undefined;
      if (narrator) {
        const a = slots[narrator.inputSlot]!;
        voice.push({
          asset: a,
          at: narrator.timelineStartMs,
          start: 0,
          length: Math.min(
            a.duration!,
            final.durationMs - narrator.timelineStartMs,
          ),
          gain: narrator.gain,
        });
      }
      if (pars.assembly === "mixed_concat" && pars.music) {
        const m = pars.music,
          a = slots[m.inputSlot]!;
        for (const w of musicWindows(m)) {
          for (let done = 0; done < w.durationMs;) {
            const offset = w.offsetMs + done;
            const phase = offset % m.sourceDurationMs;
            const len = Math.min(m.sourceDurationMs - phase, w.durationMs - done);
            music.push({
              asset: a,
              at: w.timelineStartMs + done,
              start: m.sourceStartMs + phase,
              length: len,
              gain: m.gain, offsetMs: offset, envelope: musicEnvelope(m, offset, len),
              fadeIn: Math.min(len, Math.max(0, m.fadeInMs - offset)),
              fadeOut: Math.min(len, Math.max(0, offset + len - (m.playDurationMs - m.fadeOutMs))),
              duck: m.duckUnderNarration,
            });
            done += len;
          }
        }
      }
    }
  }
  const rate =
    pars && pars.assembly !== "code_project" && pars.assembly !== "audio_podcast"
      ? pars.fps
      : (final.nominalFrameRate ?? final.frameRate);
  if (rate === null || rate <= 0)
    throw new AgentError("INVALID_INPUT", "成片的帧率不可读取。");
  const fps = rate;
  return {
    name: run.title,
    fps,
    width: final.width,
    height: final.height,
    // 老工程可能在画面结束后仍有独立音轨。只有同一帧边界才去掉封装尾差。
    duration: (pars?.assembly === "mixed_concat" || pars?.assembly === "timed_narrated_concat")
      && frame(at, fps) === frame(final.durationMs, fps) ? at : final.durationMs,
    visual,
    bridgeAudio,
    voice,
    music,
    ...(pars?.assembly === "mixed_concat" && pars.music && !finishingFallback ? { bed: pars.music } : {}),
    ...(pars?.assembly === "mixed_concat" && pars.audioMix ? { audioMix: pars.audioMix } : {}),
    ...(pars?.assembly === "mixed_concat" && pars.dataCards ? { dataCards: pars.dataCards } : {}),
    ...((pars?.assembly === "mixed_concat" || pars?.assembly === "timed_narrated_concat") && pars.subtitles?.layout
      ? { subtitleLayout: pars.subtitles.layout }
      : {}),
    ...(finishingFallback ? { finishingFallback } : {}),
    assets: [...all.values()],
    ...((pars?.assembly === "mixed_concat" || pars?.assembly === "timed_narrated_concat") && pars.subtitles ? {
      subtitles: subtitleText(renderedCues(db, { ownerId: owner, conversationId: run.conversation_id }, run.work_id, pars,
        new Map(slots.map((slot, i) => [i, slot.blobId])), { allowUnapprovedHeadDraft: true }).cues, "srt"),
    } : {}),
  };
}

const escapeXml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&apos;");
function frameFraction(rate: number): [number, number] {
  if (Number.isInteger(rate)) return [1, rate];
  for (const base of [24, 30, 48, 60, 120])
    if (Math.abs(rate - (base * 1000) / 1001) < 0.001)
      return [1001, base * 1000];
  return [1_000_000, Math.round(rate * 1_000_000)];
}
function fcpxml(t: Timeline) {
  const [num, den] = frameFraction(t.fps),
    time = (f: number) => (f === 0 ? "0s" : f * num + "/" + den + "s");
  const sequenceFrames = frame(t.duration, t.fps);
  const startFrame = (c: Cut) => frame(c.at, t.fps);
  const endFrame = (c: Cut) => frame(c.at + c.length, t.fps);
  const fmt = `<format id="f0" frameDuration="${time(1)}" width="${t.width}" height="${t.height}" colorSpace="1-1-1 (Rec. 709)"/>`;
  const sourceFormats = t.assets
    .filter((a) => a.kind !== "audio")
    .map(
      (a) =>
        `<format id="f${a.id}" frameDuration="${frameFraction(a.rate ?? t.fps).join("/")}s" width="${a.width}" height="${a.height}" colorSpace="1-1-1 (Rec. 709)"/>`,
    )
    .join("");
  const assets = t.assets
    .map((a) => {
      let duration = "3600s";
      if (a.duration !== null) {
        const rate = a.rate ?? t.fps;
        const [numerator, denominator] = frameFraction(rate);
        duration = a.kind === "audio" ? a.duration + "/1000s"
          : Math.max(1, frame(a.duration, rate)) * numerator + "/" + denominator + "s";
      }
      return `<asset id="${a.id}" name="${escapeXml(a.name)}" start="0s" duration="${duration}" hasVideo="${a.kind === "audio" ? 0 : 1}" hasAudio="${a.audio ? 1 : 0}"${a.kind === "audio" ? "" : ' format="f' + a.id + '"'}><media-rep kind="original-media" src="${a.path}"/></asset>`;
    })
    .join("");
  function clip(c: Cut, lane: number, anchor = 0, children = "", audioOnly = false) {
    const length = (lane ? Math.min(sequenceFrames, endFrame(c)) : endFrame(c)) - startFrame(c);
    if (length <= 0) return "";
    const isAudio = audioOnly || c.asset.kind === "audio";
    const db = c.gain > 0 ? (20 * Math.log10(c.gain)).toFixed(3) : "-96";
    const fades = [
      ["fadeIn", c.fadeIn],
      ["fadeOut", c.fadeOut],
    ]
      .map(([tag, ms]) =>
        typeof ms === "number" && ms > 0
          ? `<${tag} type="linear" duration="${ms}/1000s"/>`
          : "",
      )
      .join("");
    const vol =
      c.asset.audio && (c.gain !== 1 || fades)
        ? `<adjust-volume amount="${db}dB">${fades ? `<param name="amount" value="${db}dB">${fades}</param>` : ""}</adjust-volume>`
        : "";
    const conform =
      !isAudio && c.fit
        ? `<adjust-conform type="${c.fit === "cover_crop" ? "fill" : "fit"}"/>`
        : "";
    let transform = "";
    if (!isAudio && c.framing && isFramingPreset(c.framing)) {
      const preset = FRAMING_PRESETS[c.framing];
      const posX = Number(((0.5 - preset.anchorX) * (preset.scale - 1) * (t.width / t.height) * 100).toFixed(3));
      const posY = Number((-((0.5 - preset.anchorY) * (preset.scale - 1) * 100)).toFixed(3));
      transform = `<adjust-transform position="${posX} ${posY}" scale="${preset.scale} ${preset.scale}"/>`;
    }
    return `<asset-clip ref="${c.asset.id}" name="${escapeXml(c.asset.name)}" offset="${time(frame(c.at, t.fps) + anchor)}" start="${time(frame(c.start, t.fps))}" duration="${time(length)}"${lane ? ' lane="' + lane + '"' : ""}${isAudio ? ' srcEnable="audio"' : c.gain === 0 ? ' srcEnable="video"' : ""}>${conform}${transform}${vol}${children}</asset-clip>`;
  }
  const anchoredAudio = (begin: number, end: number, anchor: number) =>
    [t.voice, t.music, ...(t.bridgeAudio.length ? [t.bridgeAudio] : [])].map((tracks, index) => tracks
      .filter(track => startFrame(track) >= begin && startFrame(track) < end)
      .map(track => clip(track, -1 - index, anchor, "", true)).join("")).join("");
  let pictureEnd = 0;
  const items = t.visual.map(c => {
    const begin = startFrame(c), end = endFrame(c);
    pictureEnd = end;
    return clip(c, 0, 0, anchoredAudio(begin, end, frame(c.start, t.fps) - begin));
  }).join("");
  // 相连音频的起点要在其锚点范围内。尾部还有成片时长时，用实际序列空段承接。
  const tail = pictureEnd < sequenceFrames
    ? `<gap name="片尾" offset="${time(pictureEnd)}" start="0s" duration="${time(sequenceFrames - pictureEnd)}">${anchoredAudio(pictureEnd, sequenceFrames, -pictureEnd)}</gap>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10"><resources>${fmt}${sourceFormats}${assets}</resources><library><event name="Frame"><project name="${escapeXml(t.name)}"><sequence format="f0" duration="${time(sequenceFrames)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k"><spine>${items}${tail}</spine></sequence></project></event></library></fcpxml>`;
}
function otio(t: Timeline) {
  const rt = (n: number) => ({
    OTIO_SCHEMA: "RationalTime.1",
    rate: t.fps,
    value: n,
  });
  const range = (start: number, len: number) => ({
    OTIO_SCHEMA: "TimeRange.1",
    start_time: rt(start),
    duration: rt(len),
  });
  function track(name: string, kind: string, cuts: Cut[]) {
    const children: object[] = [];
    let before = 0;
    for (const c of cuts) {
      const begin = frame(c.at, t.fps),
        end = frame(c.at + c.length, t.fps);
      if (end <= begin) continue;
      if (begin > before)
        children.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          metadata: {},
          source_range: range(0, begin - before),
          effects: [],
          markers: [],
        });
      const a = c.asset;
      children.push({
        OTIO_SCHEMA: "Clip.2",
        name: a.name,
        metadata: {
          Frame: {
            gain: c.gain,
            fit: c.fit,
            motion: c.motion,
            ...(c.framing ? { framing: c.framing } : {}),
            duckUnderNarration: c.duck,
            fadeInMs: c.fadeIn,
            fadeOutMs: c.fadeOut,
          },
        },
        source_range: range(frame(c.start, t.fps), end - begin),
        effects: [],
        markers: [],
        active_media_reference_key: "DEFAULT_MEDIA",
        media_references: {
          DEFAULT_MEDIA: {
            OTIO_SCHEMA: "ExternalReference.1",
            name: a.name,
            target_url: a.path,
            metadata: {},
            available_range:
              a.duration === null ? null : range(0, frame(a.duration, t.fps)),
          },
        },
      });
      before = end;
    }
    return {
      OTIO_SCHEMA: "Track.1",
      name,
      kind,
      metadata: {},
      source_range: null,
      effects: [],
      markers: [],
      children,
    };
  }
  return JSON.stringify(
    {
      OTIO_SCHEMA: "Timeline.1",
      name: t.name,
      metadata: t.finishingFallback
        ? {
            Frame: {
              exportMode: "flattened_finishing_master",
              unsupportedEffects: t.finishingFallback.effects,
              exportLimitation: t.finishingFallback.notice,
              renderedMaster: t.finishingFallback.renderedMaster,
              originalMedia: t.finishingFallback.originalMedia,
            },
          }
        : {},
      global_start_time: rt(0),
      tracks: {
        OTIO_SCHEMA: "Stack.1",
        name: "tracks",
        metadata: {},
        source_range: null,
        markers: [],
        effects: [],
        children: [
          track("画面", "Video", t.visual),
          ...(t.bridgeAudio.length ? [track("原声错位", "Audio", t.bridgeAudio)] : []),
          ...(t.voice.length ? [track("旁白", "Audio", t.voice)] : []),
          ...(t.music.length ? [track("音乐", "Audio", t.music)] : []),
        ],
      },
    },
    null,
    2,
  );
}
function jianying(t: Timeline) {
  const id = (parts: unknown) => {
    const s = digestOf(parts);
    return [
      s.slice(0, 8),
      s.slice(8, 12),
      s.slice(12, 16),
      s.slice(16, 20),
      s.slice(20, 32),
    ]
      .join("-")
      .toUpperCase();
  };
  const material = (a: Asset) => ({
    id: id(a.blobId),
    type:
      a.kind === "audio"
        ? "extract_music"
        : a.kind === "image"
          ? "photo"
          : "video",
    path: a.path,
    material_name: a.name,
    name: a.name,
    duration: (a.duration ?? t.duration) * 1000,
    width: a.width,
    height: a.height,
    has_audio: a.audio,
    local_material_id: "",
    category_name: "local",
    source_platform: 0,
  });
  const fades = t.music
    .filter((c) => c.fadeIn || c.fadeOut)
    .map((c) => ({
      id: id(["fade", c.at]),
      type: "audio_fade",
      fade_type: 0,
      fade_in_duration: (c.fadeIn ?? 0) * 1000,
      fade_out_duration: (c.fadeOut ?? 0) * 1000,
    }));
  function track(
    name: string,
    type: "audio" | "video",
    cuts: Cut[],
    order: number,
    bridge = false,
  ) {
    return {
      id: id([name, order]),
      name,
      type,
      flag: 0,
      attribute: 0,
      is_default_name: false,
      segments: cuts.map((c, i) => {
        const preset = type === "video" && c.framing && isFramingPreset(c.framing) ? FRAMING_PRESETS[c.framing] : null;
        return {
          id: id([order, i, c.asset.id]),
          material_id: bridge && c.asset.kind !== "audio" ? id(["bridge_audio", c.asset.blobId]) : id(c.asset.blobId),
          target_timerange: { start: c.at * 1000, duration: c.length * 1000 },
          source_timerange: { start: c.start * 1000, duration: c.length * 1000 },
          speed: 1,
          volume: c.gain,
          visible: true,
          reverse: false,
          render_index: order * 10000,
          track_render_index: order,
          extra_material_refs: c.fadeIn || c.fadeOut ? [id(["fade", c.at])] : [],
          common_keyframes: [],
          keyframe_refs: [],
          clip: {
            alpha: 1,
            flip: { horizontal: false, vertical: false },
            rotation: 0,
            scale: preset ? { x: preset.scale, y: preset.scale } : { x: 1, y: 1 },
            transform: preset
              ? {
                  x: Number(((0.5 - preset.anchorX) * (preset.scale - 1) * 2).toFixed(4)),
                  y: Number((-((0.5 - preset.anchorY) * (preset.scale - 1) * 2)).toFixed(4)),
                }
              : { x: 0, y: 0 },
          },
          enable_video_mask: true,
        };
      }),
    };
  }
  const bridgeAudioAssets = [...new Map(t.bridgeAudio.filter((c) => c.asset.kind !== "audio").map((c) => [c.asset.blobId, c.asset])).values()];
  const projectId = id([
      t.name,
      t.visual.map((c) => [c.asset.id, c.start, c.at]),
    ]),
    platform = {
      app_id: 3704,
      app_source: "lv",
      app_version: "5.9.0",
      os: "windows",
    };
  const draft = {
    id: projectId,
    name: t.name,
    version: 360000,
    new_version: "110.0.0",
    platform,
    last_modified_platform: platform,
    duration: t.duration * 1000,
    fps: t.fps,
    canvas_config: { width: t.width, height: t.height, ratio: "original" },
    materials: {
      videos: t.assets.filter((a) => a.kind !== "audio").map(material),
      audios: [
        ...t.assets.filter((a) => a.kind === "audio").map(material),
        ...bridgeAudioAssets.map((a) => ({ ...material(a), id: id(["bridge_audio", a.blobId]), type: "extract_music" })),
      ],
      speeds: [],
      audio_fades: fades,
      canvases: [],
      texts: [],
      effects: [],
      transitions: [],
    },
    tracks: [
      track("画面", "video", t.visual, 0),
      ...(t.voice.length ? [track("旁白", "audio", t.voice, 1)] : []),
      ...(t.music.length ? [track("音乐", "audio", t.music, 2)] : []),
      ...(t.bridgeAudio.length ? [track("原声错位", "audio", t.bridgeAudio, 3, true)] : []),
    ],
    keyframes: {
      videos: [],
      audios: [],
      texts: [],
      adjusts: [],
      effects: [],
      filters: [],
      handwrites: [],
      stickers: [],
    },
    config: {},
    color_space: 0,
  };
  return [
    { name: "draft_content.json", text: JSON.stringify(draft) },
    {
      name: "draft_meta_info.json",
      text: JSON.stringify({
        draft_id: projectId,
        draft_name: t.name,
        draft_fold_path: ".",
        draft_root_path: ".",
        tm_duration: t.duration * 1000,
        draft_materials: [],
      }),
    },
  ];
}

let preparingBeds = 0;
async function musicStem(t: Timeline, plan: MixedConcatMusic) {
  if (preparingBeds >= 2) throw new AgentError("QUEUE_FULL", "配乐导出繁忙，请稍后再试。");
  preparingBeds++;
  try {
    const track = t.music[0]!.asset;
    const filters = musicFilters(plan, 0, t.duration / 1000);
    const args = ["-nostdin", "-v","error","-protocol_whitelist","file,pipe","-i",track.disk];
    let output = "[music]";
    const mixConfig = resolveAudioMixConfig(t.audioMix);
    const voice = t.voice[0];
    const duckByNarration = Boolean(plan.duckUnderNarration && voice && voice.gain > 0);
    const originalAudioCuts = [
      ...t.visual.filter((c) => c.gain > 0 && c.asset.audio && c.length > 0),
      ...t.bridgeAudio.filter((c) => c.gain > 0 && c.asset.audio && c.length > 0),
    ].sort((a, b) => a.at - b.at);
    const duckByOriginal = Boolean(mixConfig.duckMusicUnderOriginal && originalAudioCuts.length > 0);
    if (duckByNarration || duckByOriginal) {
      const durationSec = t.duration / 1000;
      const controlPadSec = durationSec + 1;
      const lock48k = "aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo";
      const controlPadTail = `${lock48k},apad=whole_dur=${controlPadSec},atrim=duration=${controlPadSec},asetpts=N/SR/TB`;
      // 与 local-render.ts 保持一致的对白清晰化与原声/旁白双控闪避链，避免导出配乐轨与成片避让深度漂移
      const enhanceFilter = mixConfig.dialogueEnhance
        ? ",highpass=f=85,acompressor=threshold=-20dB:ratio=2.5:attack=12:release=140:makeup=1.5"
        : "";
      const sidechainMix = mixConfig.duckMix < 1 ? `:mix=${mixConfig.duckMix}` : "";
      let nextInputIndex = 1;
      const inputIndexByDisk = new Map<string, number>();
      const addInput = (disk: string): number => {
        const existing = inputIndexByDisk.get(disk);
        if (existing !== undefined) return existing;
        const idx = nextInputIndex++;
        inputIndexByDisk.set(disk, idx);
        args.push("-protocol_whitelist", "file,pipe", "-i", disk);
        return idx;
      };

      if (duckByOriginal) {
        for (const [index, cut] of originalAudioCuts.entries()) {
          const inIdx = addInput(cut.asset.disk);
          const startSec = cut.start / 1000;
          const endSec = (cut.start + cut.length) / 1000;
          const lenSec = cut.length / 1000;
          filters.push(
            `[${inIdx}:a:0]atrim=start=${startSec}:end=${endSec},asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,${lock48k},volume=${cut.gain},apad=whole_dur=${lenSec},atrim=duration=${lenSec},adelay=delays=${cut.at}:all=1,asetpts=N/SR/TB[origCut${index}]`,
          );
        }
        if (originalAudioCuts.length === 1) {
          filters.push(
            `[origCut0]${lock48k}${enhanceFilter},apad=whole_dur=${durationSec},atrim=duration=${durationSec},asetpts=N/SR/TB[origControl]`,
          );
        } else {
          filters.push(
            `${originalAudioCuts.map((_, index) => `[origCut${index}]`).join("")}amix=inputs=${originalAudioCuts.length}:duration=longest:normalize=0,${lock48k}${enhanceFilter},apad=whole_dur=${durationSec},atrim=duration=${durationSec},asetpts=N/SR/TB[origControl]`,
          );
        }
      }

      if (duckByNarration && voice) {
        const narIdx = addInput(voice.asset.disk);
        filters.push(
          `[${narIdx}:a]asetpts=PTS-STARTPTS,aresample=48000,${lock48k}${enhanceFilter},volume=${voice.gain},adelay=delays=${voice.at}:all=1,asetpts=N/SR/TB,apad=whole_dur=${durationSec},atrim=duration=${durationSec},asetpts=N/SR/TB[narControl]`,
        );
      }

      let controlRawLabel: string;
      if (duckByNarration && duckByOriginal) {
        filters.push("[origControl][narControl]amix=inputs=2:duration=first:normalize=0[controlRaw]");
        controlRawLabel = "controlRaw";
      } else if (duckByNarration) {
        controlRawLabel = "narControl";
      } else {
        controlRawLabel = "origControl";
      }

      filters.push(
        ...buildSidechainHoldControlFilters(controlRawLabel, "control", mixConfig.duckHoldMs, controlPadTail),
        `[music][control]sidechaincompress=threshold=${mixConfig.duckThreshold}:ratio=${mixConfig.duckRatio}:attack=${mixConfig.duckAttackMs}:release=${mixConfig.duckReleaseMs}:makeup=1${sidechainMix},atrim=duration=${durationSec}[ducked]`,
      );
      output = "[ducked]";
    }
    const { stdout } = await promisify(execFile)("ffmpeg", [...args, "-filter_complex", filters.join(";"), "-map", output,
      "-t", String(t.duration/1000), "-ar","48000","-ac","2","-f","s16le","pipe:1"],
      { encoding: "buffer", maxBuffer: 24 * 1024 * 1024, timeout: 60000 });
    if (!stdout.length) throw new AgentError("INVALID_INPUT", "没有生成可用的配乐音轨。");
    return stereoWav(stdout);
  } finally { preparingBeds--; }
}

export async function exportTimeline(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  owner: string,
  runId: string,
  format: string,
  revisionId?: string,
) {
  if (!["fcpxml", "otio", "jianying"].includes(format))
    throw new AgentError("INVALID_INPUT", "请选择 FCPXML、OTIO 或剪映草稿。");
  const t = await timeline(db, blobs, owner, runId, revisionId),
    prefix = format === "fcpxml" ? "Frame.fcpxmld/" : "";
  // 不同用户素材条目可能指向同一原件；编辑资源保留各自名称，原字节只打包一次。
  const mediaFiles = new Map(t.assets.map((a) => [a.path, a.disk]));
  const entries: ArchiveEntry[] = Array.from(mediaFiles, ([name, file]) => ({
    name: prefix + name,
    file,
  }));
  const originalMusic = t.music;
  let stemPath: string | undefined;
  // 从包络中途切入或在循环中间跨过淡变时，片段级淡入淡出无法表达原播放轴。
  if (t.bed && t.music.length && (t.bed.windows || t.music.some(c => c.envelope?.some(p => p.gain > 0 && p.gain < c.gain)))) {
    const bytes = await musicStem(t, t.bed);
    const hash = createHash("sha256").update(bytes).digest("hex");
    stemPath = "media/" + hash + ".wav";
    const stem = { ...t.music[0]!.asset, id: "bed", blobId: "stem-" + hash, name: "配乐（已应用包络）", path: stemPath, duration: t.duration };
    if (!mediaFiles.has(stemPath)) entries.push({ name: prefix + stemPath, bytes });
    t.music = [{ asset: stem, at: 0, start: 0, length: t.duration, gain: 1 }];
    t.assets.push(stem);
  }
  if (t.subtitles !== undefined) entries.push({ name: prefix + "Frame.srt", text: t.subtitles });
  if (format === "fcpxml")
    entries.push({ name: prefix + "Info.fcpxml", text: fcpxml(t) });
  else if (format === "otio")
    entries.push({ name: "Frame.otio", text: otio(t) });
  else entries.push(...jianying(t));
  const cutInfo = ({ asset, ...timing }: Cut) => ({
    media: asset.path,
    ...timing,
  });
  entries.push({
    name: prefix + "Frame-timeline.json",
    text: JSON.stringify(
      {
        fps: t.fps,
        width: t.width,
        height: t.height,
        durationMs: t.duration,
        visual: t.visual.map(cutInfo),
        ...(t.bridgeAudio.length ? { bridgeAudio: t.bridgeAudio.map(cutInfo) } : {}),
        narration: t.voice.map(cutInfo),
        music: originalMusic.map(cutInfo),
        musicStem: stemPath,
        ...(t.audioMix ? { audioMix: t.audioMix } : {}),
        ...(t.dataCards ? { dataCards: t.dataCards } : {}),
        ...(t.subtitleLayout ? { subtitleLayout: t.subtitleLayout } : {}),
        ...(t.finishingFallback
          ? {
              exportMode: "flattened_finishing_master",
              unsupportedEffects: t.finishingFallback.effects,
              exportLimitation: t.finishingFallback.notice,
              renderedMaster: t.finishingFallback.renderedMaster,
              originalMedia: t.finishingFallback.originalMedia,
              ...(t.finishingFallback.visualPatches ? { visualPatches: t.finishingFallback.visualPatches } : {}),
            }
          : {}),
      },
      null,
      2,
    ),
  });
  if (t.finishingFallback) {
    entries.push({
      name: prefix + "EXPORT-LIMITATIONS.txt",
      text: `Frame · 导出说明\n\n${t.finishingFallback.notice}\n\n主轨成片：${t.finishingFallback.renderedMaster}\n原素材：\n${t.finishingFallback.originalMedia.map((m) => `- [${m.slot}] ${m.name} (${m.kind}) -> ${m.media}`).join("\n")}\n`,
    });
  }
  entries.push({
    name: "ATTRIBUTION.txt",
    text: attribution(t.assets.filter(a => a.id !== "bed").map((a) => blobSources(db, a.blobId))),
  });
  return zipStream(entries);
}
