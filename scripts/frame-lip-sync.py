"""
Frame 本地真口型流式检索合成引擎（低内存纯 CPU：numpy + onnxruntime + av + faster_whisper + ffmpeg）。

内存与工程硬边界：
1) 绝不把整段 1080p/4K 视频常驻内存：全程单帧流式解码（单线程解码器），仅保留 192x192 uint8 标准脸裁片（~110KB/帧）并限制口形库最大索引帧数。
2) 仅从原始单人说话视频自身完整音画构建同人口形库，按目标新配音的 ASR 词界 + 频谱共振峰 + 7 类视素做 Viterbi 序列检索。
3) 宽核单掩膜 + YCbCr 2D 光照平面无缝融合，严格保护口外像素、衣着、遮挡物与多人镜头；任何低置信/接缝/发音不达标均保守回退原片并明确披露。
"""
from __future__ import annotations

import argparse
import gc
import importlib.util
import json
import os
import subprocess
import sys
from functools import lru_cache
from pathlib import Path
from typing import Any

# 在加载 BLAS/ORT/Whisper 前强制压低本机线程数，避免并发争抢与内存飙升
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

import numpy as np

# 防止超长 1080p/4K 用户素材打爆本机内存：
# - 口形库按就近授权片段中心有界索引最多 420 帧（~17.5s @ 24fps）；
# - 长目标片段按每块 480 帧（20s @ 24fps）分块流式覆盖全段，绝不静默截断后半段。
MAX_CORPUS_INDEX_FRAMES = 420
TARGET_CHUNK_FRAMES = 480


def _load_sibling(filename: str, mod_name: str):
    path = Path(__file__).resolve().parent / filename
    spec = importlib.util.spec_from_file_location(mod_name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load sibling module: {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod


PHON = _load_sibling("frame-lip-phonetics.py", "frame_lip_phonetics")
VIS = _load_sibling("frame-lip-vision.py", "frame_lip_vision")


def _normalize_corpus_geometry(descriptors: list[dict[str, Any]]) -> dict[str, np.ndarray]:
    """将同人口形库每帧的真实像素嘴型指标归一化为连续物理量 [0..1] 与视觉视素先验。"""
    m = len(descriptors)
    cavity = np.array([d["cavity"] for d in descriptors], dtype=np.float32)
    teeth = np.array([d["teeth"] for d in descriptors], dtype=np.float32)
    lip_h = np.array([d["lip_h"] for d in descriptors], dtype=np.float32)
    lip_w = np.array([d["lip_w"] for d in descriptors], dtype=np.float32)
    inner_h = np.array([d["inner_h"] for d in descriptors], dtype=np.float32)
    aspect = np.array([d["aspect"] for d in descriptors], dtype=np.float32)
    emb = np.stack([d["emb"] for d in descriptors], axis=0).astype(np.float32)
    ring_rgb = np.stack([d["ring_rgb"] for d in descriptors], axis=0).astype(np.float32)

    def robust_norm(x: np.ndarray, lo_p: float = 8.0, hi_p: float = 95.0, min_span: float = 1e-3) -> np.ndarray:
        lo = float(np.percentile(x, lo_p))
        hi = float(np.percentile(x, hi_p))
        return np.clip((x - lo) / max(hi - lo, min_span), 0.0, 1.0).astype(np.float32)

    cav_n = robust_norm(cavity, 5.0, 96.0, 0.025)
    ih_n = robust_norm(inner_h, 5.0, 96.0, 3.0)
    lh_n = robust_norm(lip_h, 8.0, 95.0, 3.5)
    lw_n = robust_norm(lip_w, 8.0, 95.0, 4.0)
    teeth_n = robust_norm(teeth, 10.0, 96.0, 0.015)
    asp_n = robust_norm(aspect, 8.0, 95.0, 0.25)

    open_vis = np.clip(0.45 * cav_n + 0.35 * ih_n + 0.20 * lh_n, 0.0, 1.0)
    close_vis = np.clip(1.0 - np.maximum(open_vis * 1.25, teeth_n * 0.85), 0.0, 1.0)
    round_vis = np.clip((1.0 - lw_n) * 0.50 + (1.0 - asp_n) * 0.35 + (1.0 - teeth_n) * 0.15, 0.0, 1.0) * np.clip(0.35 + 0.65 * open_vis, 0.0, 1.0)
    spread_vis = np.clip(0.45 * lw_n + 0.30 * asp_n + 0.25 * teeth_n, 0.0, 1.0) * np.clip(0.30 + 0.70 * (1.0 - np.abs(open_vis - 0.38)), 0.0, 1.0)

    vis_probs = np.zeros((m, PHON.NUM_VISEMES), dtype=np.float32)
    vis_probs[:, PHON.VISEME_INDEX["SIL"]] = close_vis * (1.0 - 0.6 * teeth_n)
    vis_probs[:, PHON.VISEME_INDEX["MBP"]] = close_vis * (0.95 - 0.5 * teeth_n)
    vis_probs[:, PHON.VISEME_INDEX["FV"]] = np.clip(0.5 * teeth_n + 0.5 * (1.0 - open_vis), 0.0, 1.0) * (1.0 - 0.4 * close_vis)
    vis_probs[:, PHON.VISEME_INDEX["ROUND"]] = round_vis
    vis_probs[:, PHON.VISEME_INDEX["SPREAD"]] = spread_vis
    vis_probs[:, PHON.VISEME_INDEX["OPEN"]] = open_vis * (0.60 + 0.40 * cav_n)
    vis_probs[:, PHON.VISEME_INDEX["MID"]] = np.clip(1.0 - np.abs(open_vis - 0.48) * 1.9, 0.0, 1.0) * 0.75
    vis_probs /= np.maximum(np.sum(vis_probs, axis=1, keepdims=True), 1e-6)

    open_span = float(np.percentile(inner_h, 95) - np.percentile(inner_h, 10))
    cavity_span = float(np.percentile(cavity, 95) - np.percentile(cavity, 10))
    width_span = float(np.percentile(lip_w, 95) - np.percentile(lip_w, 10))

    return {
        "open": open_vis.astype(np.float32),
        "close": close_vis.astype(np.float32),
        "round": round_vis.astype(np.float32),
        "spread": spread_vis.astype(np.float32),
        "teeth": teeth_n.astype(np.float32),
        "aspect": asp_n.astype(np.float32),
        "vis_probs": vis_probs.astype(np.float32),
        "emb": emb,
        "ring_rgb": ring_rgb,
        "open_span_px": np.array(open_span, dtype=np.float32),
        "cavity_span": np.array(cavity_span, dtype=np.float32),
        "width_span_px": np.array(width_span, dtype=np.float32),
        "raw_inner_h": inner_h,
        "raw_lip_w": lip_w,
        "raw_cavity": cavity,
    }


def viterbi_select_mouth_sequence(
    target_feat: dict[str, np.ndarray],
    corpus_geom: dict[str, np.ndarray],
    corpus_aud: dict[str, np.ndarray] | None,
    corpus_orig_indices: np.ndarray,
    target_ring_rgb: np.ndarray,
    target_valid_mask: np.ndarray,
) -> tuple[np.ndarray, dict[str, float]]:
    """Viterbi 动态规划真实口形序列检索（静音严格闭唇、圆/展/开/双唇闭精确分化、连续真帧优先）。"""
    T = int(target_feat["viseme_probs"].shape[0])
    M = int(corpus_geom["open"].shape[0])
    if T == 0 or M == 0:
        return np.zeros(T, dtype=np.int32), {"mean_target_cost": 0.0, "consecutive_ratio": 0.0}

    t_vp = target_feat["viseme_probs"]
    t_open = target_feat["open_target"]
    t_round = target_feat["round_target"]
    t_spread = target_feat["spread_target"]
    t_close = target_feat["close_target"]
    t_vad = target_feat["vad"]
    t_mfcc = target_feat["mfcc"]

    c_open = corpus_geom["open"]
    c_close = corpus_geom["close"]
    c_round = corpus_geom["round"]
    c_spread = corpus_geom["spread"]
    c_vp = corpus_geom["vis_probs"]
    c_emb = corpus_geom["emb"]
    c_ring = corpus_geom["ring_rgb"]

    has_corp_aud = corpus_aud is not None and bool(corpus_aud["has_audio"]) and corpus_aud["viseme_probs"].shape[0] == M
    if has_corp_aud:
        c_aud_vp = corpus_aud["viseme_probs"]  # type: ignore[index]
        c_joint_vp = 0.62 * c_vp + 0.38 * c_aud_vp
        c_joint_vp /= np.maximum(np.sum(c_joint_vp, axis=1, keepdims=True), 1e-6)
        c_mfcc = corpus_aud["mfcc"]  # type: ignore[index]
    else:
        c_joint_vp = c_vp
        c_mfcc = None

    t_dopen = np.gradient(t_open).astype(np.float32) if T >= 2 else np.zeros(T, dtype=np.float32)
    c_dopen = np.zeros(M, dtype=np.float32)
    for k in range(M):
        if k > 0 and corpus_orig_indices[k] == corpus_orig_indices[k - 1] + 1:
            c_dopen[k] = c_open[k] - c_open[k - 1]

    vis_l1 = np.sum(np.abs(t_vp[:, None, :] - c_joint_vp[None, :, :]), axis=2)
    geom_err = (
        1.85 * np.abs(t_open[:, None] - c_open[None, :])
        + 1.75 * np.abs(t_close[:, None] - c_close[None, :])
        + 1.40 * np.abs(t_round[:, None] - c_round[None, :])
        + 1.40 * np.abs(t_spread[:, None] - c_spread[None, :])
    )

    p_sil_mbp = t_vp[:, PHON.VISEME_INDEX["SIL"]] + t_vp[:, PHON.VISEME_INDEX["MBP"]]
    p_open = t_vp[:, PHON.VISEME_INDEX["OPEN"]]
    p_round = t_vp[:, PHON.VISEME_INDEX["ROUND"]]
    p_spread = t_vp[:, PHON.VISEME_INDEX["SPREAD"]]

    hard_pen = (
        p_sil_mbp[:, None] * (3.2 * c_open[None, :] + 1.8 * corpus_geom["teeth"][None, :])
        + p_open[:, None] * (2.3 * c_close[None, :] + 1.1 * np.maximum(0.0, 0.55 - c_open[None, :]))
        + p_round[:, None] * (1.9 * c_spread[None, :] + 1.3 * corpus_geom["teeth"][None, :])
        + p_spread[:, None] * (1.9 * c_round[None, :] + 1.0 * np.maximum(0.0, 0.40 - c_spread[None, :]))
    )

    slope_err = 0.45 * np.abs(t_dopen[:, None] - c_dopen[None, :])
    if c_mfcc is not None:
        t_mn = t_mfcc / np.maximum(np.linalg.norm(t_mfcc, axis=1, keepdims=True), 1e-4)
        c_mn = c_mfcc / np.maximum(np.linalg.norm(c_mfcc, axis=1, keepdims=True), 1e-4)
        mfcc_dist = (1.0 - np.clip(t_mn @ c_mn.T, -1.0, 1.0)) * (0.26 * t_vad[:, None])
    else:
        mfcc_dist = 0.0

    light_dist = np.mean(np.abs(target_ring_rgb[:, None, :] - c_ring[None, :, :]), axis=2) / 90.0
    target_cost = (0.95 * vis_l1 + geom_err + hard_pen + slope_err + mfcc_dist + 0.20 * light_dist).astype(np.float32)

    emb_n = c_emb / np.maximum(np.linalg.norm(c_emb, axis=1, keepdims=True), 1e-4)
    emb_dist = np.maximum(0.0, 1.0 - emb_n @ emb_n.T)
    geom_jump = (
        np.abs(c_open[:, None] - c_open[None, :])
        + 0.7 * np.abs(c_round[:, None] - c_round[None, :])
        + 0.7 * np.abs(c_spread[:, None] - c_spread[None, :])
    )
    trans_base = (0.85 * emb_dist + 0.75 * geom_jump + 0.14).astype(np.float32)
    is_consec = (corpus_orig_indices[None, :] == corpus_orig_indices[:, None] + 1)
    trans_base = np.where(is_consec, 0.0, trans_base)

    diag_idx = np.arange(M)
    trans_speech = trans_base.copy()
    trans_speech[diag_idx, diag_idx] = 0.30
    trans_sil = trans_base.copy()
    trans_sil[diag_idx, diag_idx] = 0.01

    dp = np.zeros((T, M), dtype=np.float32)
    back = np.zeros((T, M), dtype=np.int32)
    dp[0] = target_cost[0]
    for t in range(1, T):
        tr_mat = trans_speech if float(t_vad[t]) > 0.35 else trans_sil
        scores = dp[t - 1][:, None] + tr_mat
        best_prev = np.argmin(scores, axis=0)
        back[t] = best_prev
        dp[t] = scores[best_prev, np.arange(M)] + target_cost[t]

    path = np.zeros(T, dtype=np.int32)
    path[T - 1] = int(np.argmin(dp[T - 1]))
    for t in range(T - 2, -1, -1):
        path[t] = int(back[t + 1, path[t + 1]])

    consec_cnt = sum(1 for t in range(1, T) if corpus_orig_indices[path[t]] == corpus_orig_indices[path[t - 1]] + 1)
    valid_t = np.nonzero(target_valid_mask)[0]
    mean_tc = float(np.mean(target_cost[valid_t, path[valid_t]])) if len(valid_t) else 0.0
    return path, {
        "mean_target_cost": round(mean_tc, 4),
        "consecutive_ratio": round(consec_cnt / max(T - 1, 1), 4),
    }


def _encode_full_mp4(
    out_mp4: str,
    rgb_frames: list[np.ndarray],
    width: int,
    height: int,
    fps: float,
    audio_path: str | None = None,
    audio_start_sec: float = 0.0,
    duration_sec: float | None = None,
    ffmpeg_path: str = "ffmpeg",
) -> None:
    """保留给合成单元测试的轻量工具；正式引擎内部使用流式管道编码不缓存全片帧。"""
    cmd = [
        ffmpeg_path, "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", f"{fps:.6f}",
        "-i", "pipe:0",
    ]
    if audio_path:
        if audio_start_sec > 0:
            cmd += ["-ss", f"{audio_start_sec:.6f}"]
        cmd += ["-i", audio_path]
        if duration_sec is not None:
            cmd += ["-t", f"{duration_sec:.6f}"]
    cmd += ["-map", "0:v:0"]
    if audio_path:
        cmd += ["-map", "1:a:0", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest"]
    else:
        cmd += ["-an"]
    cmd += ["-c:v", "libx264", "-threads", "1", "-preset", "veryfast", "-crf", "18", "-profile:v", "high", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out_mp4]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as proc:
        assert proc.stdin is not None
        try:
            for fr in rgb_frames:
                proc.stdin.write(fr.tobytes())
            proc.stdin.close()
        except BrokenPipeError:
            pass
        err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
        rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"Output MP4 encode failed (rc={rc}): {err.strip()}")


def _freeze_arrays(obj: Any) -> None:
    if isinstance(obj, dict):
        for val in obj.values():
            if hasattr(val, "setflags"):
                val.setflags(write=False)
    elif hasattr(obj, "setflags"):
        obj.setflags(write=False)


def _file_stamp(file_path: str) -> tuple[str, int, int, int, int, int] | None:
    try:
        st = os.stat(file_path)
    except OSError:
        return None
    return (os.path.abspath(file_path), st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)


class LipSession:
    """只在一次授权渲染的串行命令内存活。保留模型、参考脸、单槽语料人脸索引与小型声学特征，绝不保留 PCM 或跨人判定。"""

    def __init__(self):
        self.request: int = 0
        self.detector = lru_cache(maxsize=1)(VIS.YuNetOnnxDetector)
        self.whisper = lru_cache(maxsize=1)(PHON.load_whisper_model)
        self.features: dict[tuple, tuple[dict, int]] = {}
        self.identity_refs: dict[tuple, tuple[Any, Any, str]] = {}
        self.framing_refs: dict[tuple, dict[str, Any] | None] = {}
        # mouth_bank 挂载在同一 corpus_track_cache 中，切换语料/锚点清空 pass2 时同步清空，避免新旧说话人标准脸重叠驻留。
        self.corpus_mouth_cache: dict[tuple, tuple[Any, list[int], list[Any], dict[str, Any] | None]] = {}
        self.corpus_track_cache: dict[str, Any] = {
            "pass1": {},
            "pass2": {},
            "mouth_bank": self.corpus_mouth_cache,
            "last_pass2_key": None,
        }

    def reference_upper_face(self, ref_path: str, detector: Any) -> tuple[Any, Any, str]:
        fstamp = _file_stamp(ref_path)
        key = (fstamp, VIS._detector_cache_key(detector)) if fstamp is not None else None
        if key is not None and key in self.identity_refs:
            return self.identity_refs[key]
        res = VIS.extract_reference_upper_face(ref_path, detector)
        _freeze_arrays(res[0])
        _freeze_arrays(res[1])
        if key is not None:
            if len(self.identity_refs) >= 8:
                self.identity_refs.pop(next(iter(self.identity_refs)))
            self.identity_refs[key] = res
        return res

    def reference_framing_features(self, ref_path: str, detector: Any) -> dict[str, Any] | None:
        fstamp = _file_stamp(ref_path)
        key = (fstamp, VIS._detector_cache_key(detector)) if fstamp is not None else None
        if key is not None and key in self.framing_refs:
            return self.framing_refs[key]
        ref_rgb = VIS.load_reference_rgb_frame(ref_path)
        feat: dict[str, Any] | None = None
        if ref_rgb is not None:
            ref_ds = VIS.filter_inanimate_false_positive_detections(ref_rgb, detector.detect(ref_rgb))
            if len(ref_ds) == 1:
                r0 = ref_ds[0]
                if r0.iod >= 18.0 and abs(r0.roll_deg) <= 25.0 and r0.yaw_ratio <= 0.45:
                    ref_can64 = VIS.warp_canonical(ref_rgb, r0.left_eye, r0.right_eye, size=64)
                    ref_upper_y = (
                        0.299 * ref_can64[8:38, 10:54, 0]
                        + 0.587 * ref_can64[8:38, 10:54, 1]
                        + 0.114 * ref_can64[8:38, 10:54, 2]
                    ).astype(np.float32)
                    ref_cheek = np.mean(
                        np.concatenate(
                            [ref_can64[32:44, 10:22].reshape(-1, 3), ref_can64[32:44, 42:54].reshape(-1, 3)],
                            axis=0,
                        ),
                        axis=0,
                    ).astype(np.float32)
                    ref_emx = 0.5 * (float(r0.left_eye[0]) + float(r0.right_eye[0]))
                    ref_emy = 0.5 * (float(r0.left_eye[1]) + float(r0.right_eye[1]))
                    ref_up_rgb, ref_up_gray, ref_up_vis, ref_up_valid = VIS.extract_chest_roi_48(
                        ref_rgb, ref_emx, ref_emy, float(r0.iod),
                        y_start_iod=1.8, y_end_iod=4.5, x_half_iod=1.25,
                    )
                    ref_badge_rgb, ref_badge_gray, ref_badge_vis, ref_badge_valid = VIS.extract_chest_roi_48(
                        ref_rgb, ref_emx, ref_emy, float(r0.iod),
                        y_start_iod=4.5, y_end_iod=8.3, x_half_iod=1.25,
                    )
                    feat = {
                        "upper_y": ref_upper_y,
                        "cheek_rgb": ref_cheek,
                        "upper_chest_rgb": ref_up_rgb,
                        "upper_chest_gray": ref_up_gray,
                        "upper_chest_vis": ref_up_vis,
                        "upper_chest_valid": ref_up_valid,
                        "badge_rgb": ref_badge_rgb,
                        "badge_gray": ref_badge_gray,
                        "badge_vis": ref_badge_vis,
                        "badge_valid": ref_badge_valid,
                    }
                    _freeze_arrays(feat)
        if key is not None:
            if len(self.framing_refs) >= 8:
                self.framing_refs.pop(next(iter(self.framing_refs)))
            self.framing_refs[key] = feat
        return feat

    def build_corpus_mouth_bank(
        self,
        pass2_key: Any,
        valid_corpus_indices: list[int],
        corpus_tracks: list[Any],
        corpus_canon_all: list[Any],
    ) -> tuple[Any, list[int], list[Any], dict[str, Any] | None]:
        cache_key = (pass2_key, tuple(valid_corpus_indices)) if pass2_key is not None else None
        if cache_key is not None and cache_key in self.corpus_mouth_cache:
            return self.corpus_mouth_cache[cache_key]
        valid_corpus_u8 = [corpus_canon_all[idx] for idx in valid_corpus_indices]
        calib = VIS.calibrate_canonical_mouth(valid_corpus_u8, [corpus_tracks[idx] for idx in valid_corpus_indices])
        clean_indices: list[int] = []
        clean_canon_u8: list[Any] = []
        for idx in valid_corpus_indices:
            can = corpus_canon_all[idx]
            assert can is not None
            occ, _ = VIS.detect_mouth_occlusion(can, calib)
            if occ < 0.52:
                clean_indices.append(idx)
                clean_canon_u8.append(can)
        corpus_geom: dict[str, Any] | None = None
        if len(clean_indices) >= 16:
            corpus_descs = [
                VIS.extract_mouth_descriptor(can, calib, track=corpus_tracks[idx])
                for idx, can in zip(clean_indices, clean_canon_u8)
            ]
            corpus_geom = _normalize_corpus_geometry(corpus_descs)
            _freeze_arrays(corpus_geom)
        result = (calib, clean_indices, clean_canon_u8, corpus_geom)
        if cache_key is not None:
            self.corpus_mouth_cache.clear()
            self.corpus_mouth_cache[cache_key] = result
        return result

    def audio(self, media, start, duration, frames, fps, words, model_dir, threads, ffmpeg, speaker):
        # 词界依赖切片起点、时长与上下文。不同窗口独立解码，不能拿整条转写按时间截断。
        key = None
        if words is None and 0 < frames <= MAX_CORPUS_INDEX_FRAMES:
            fstamp = _file_stamp(media)
            if fstamp is not None:
                key = (speaker, fstamp, start, duration, frames, fps, model_dir, threads, ffmpeg)
                if key in self.features:
                    return self.features[key]
        pcm = PHON.decode_audio_mono_16k(media, start_sec=start, duration_sec=duration, ffmpeg_path=ffmpeg)
        if pcm.size < 320 or float(np.percentile(np.abs(pcm), 95)) < 0.004:
            return None, 0
        if words is None and model_dir:
            words = PHON.transcribe_words_offline(pcm, model_dir, threads=threads, load_model=self.whisper)
        feat = PHON.extract_acoustic_viseme_timeline(pcm, frames, fps, words)
        _freeze_arrays(feat)
        result = feat, len(words or [])
        if key is not None:
            if len(self.features) >= 8:
                self.features.pop(next(iter(self.features)))
            self.features[key] = result
        return result


def compute_silent_natural_rest_weights(
    valid_mask: np.ndarray,
    vad: np.ndarray,
    close_target: np.ndarray,
    target_canon_all: list[np.ndarray | None],
    target_tracks: list[Any],
    calib: Any,
    min_run_frames: int = 6,
    ramp_frames: int = 4,
) -> tuple[np.ndarray, np.ndarray]:
    """
    持续静音段原片同态自然回归（Natural Rest Blend-Back）：
      - 仅当连续 >=6 帧满足 vad < 0.18、close_target > 0.80 且目标原片自身已自然闭唇（inner_h <= 1.5 且 cavity < 0.008）时，
        用 4 帧余弦斜坡将 frame_weight 平滑降至 0.0（发声重起前 4 帧平滑升回 1.0）；
      - 若原片在静音期仍在张嘴说话（inner_h > 1.5 或 cavity >= 0.008），保持 weight = 1.0 由闭唇供体自然闭合。
    """
    T = int(len(valid_mask))
    weights = valid_mask.astype(np.float32).copy()
    silent_rest_mask = np.zeros(T, dtype=bool)
    if T == 0:
        return weights, silent_rest_mask

    is_rest_cand = np.zeros(T, dtype=bool)
    for i in range(T):
        if not bool(valid_mask[i]):
            continue
        t_can = target_canon_all[i]
        if t_can is None:
            continue
        if float(vad[i]) < 0.18 and float(close_target[i]) > 0.80:
            t_desc = VIS.extract_mouth_descriptor(t_can, calib, track=target_tracks[i])
            if float(t_desc["inner_h"]) <= 1.5 and float(t_desc["cavity"]) < 0.008:
                is_rest_cand[i] = True

    i = 0
    ramp = max(1, int(ramp_frames))
    min_run = max(1, int(min_run_frames))
    while i < T:
        if not is_rest_cand[i]:
            i += 1
            continue
        s = i
        while i < T and is_rest_cand[i]:
            i += 1
        e = i
        run_len = e - s
        if run_len < min_run:
            continue
        silent_rest_mask[s:e] = True
        has_prev_active = (s > 0) and bool(valid_mask[s - 1])
        has_next_active = (e < T) and bool(valid_mask[e])
        run_w = np.zeros(run_len, dtype=np.float32)
        if has_prev_active:
            for k in range(min(ramp, run_len)):
                w_down = float(0.5 * (1.0 + np.cos(np.pi * (k + 1) / float(ramp))))
                run_w[k] = max(run_w[k], w_down)
        if has_next_active:
            up_len = min(ramp, run_len)
            for m in range(up_len):
                idx_in_run = run_len - up_len + m
                w_up = float(0.5 * (1.0 - np.cos(np.pi * m / float(ramp))))
                run_w[idx_in_run] = max(run_w[idx_in_run], w_up)
        weights[s:e] = run_w

    return weights, silent_rest_mask


def mask_to_half_open_ranges(mask: np.ndarray) -> list[list[int]]:
    """将布尔帧掩膜合并为有序不相交的半开 0-based 帧区间 [[start_frame, end_frame], ...]。"""
    n = int(len(mask))
    ranges: list[list[int]] = []
    i = 0
    while i < n:
        if not bool(mask[i]):
            i += 1
            continue
        s = i
        while i < n and bool(mask[i]):
            i += 1
        ranges.append([s, i])
    return ranges


def probe_speaker_only(
    *,
    target_video: str,
    source_start_ms: float = 0.0,
    source_duration_ms: float | None = None,
    yunet_onnx_path: str | None = None,
    yunet_sha256: str | None = None,
    ffmpeg_path: str = "ffmpeg",
    threads: int = 2,
    session: LipSession | None = None,
) -> dict[str, Any]:
    """
    与渲染管线锁定的极速稀疏人脸探测（零全片重编码、零跨窗口借帧）：
      - 抽取 [startMs + 0.15*dur, startMs + 0.50*dur, startMs + 0.85*dur] 处 3 帧；
      - 经 filter_inanimate_false_positive_detections(rgb, detector.detect(rgb)) 统计 face_frames；
      - 仅当 detector.active 且 sampled_frames >= 1 且 face_frames == 0 时标记 is_non_speaker_broll=True。
    """
    _ = ffmpeg_path
    bounded_threads = max(1, min(2, int(threads)))
    session = session or LipSession()
    detector = session.detector(
        model_path=yunet_onnx_path,
        expected_sha256=yunet_sha256,
        threads=bounded_threads,
    )
    if not detector.active:
        return {
            "probe_only": True,
            "has_face": False,
            "face_frames": 0,
            "sampled_frames": 0,
            "is_non_speaker_broll": False,
            "reason_code": "DETECTOR_UNAVAILABLE",
        }

    start_ms = max(0.0, float(source_start_ms))
    dur_ms = float(source_duration_ms) if (source_duration_ms is not None and source_duration_ms > 0.0) else 0.0
    if dur_ms <= 0.0:
        try:
            fps, _, _, est_n = VIS.probe_video_stream_meta(target_video)
            est_total_ms = (est_n / max(fps, 1.0)) * 1000.0 if est_n > 0 else 0.0
            dur_ms = max(0.0, est_total_ms - start_ms)
        except Exception:
            dur_ms = 0.0

    if dur_ms > 0.0:
        timestamps_ms = [start_ms + 0.15 * dur_ms, start_ms + 0.50 * dur_ms, start_ms + 0.85 * dur_ms]
    else:
        timestamps_ms = [start_ms]

    try:
        sampled_rgb = VIS.sample_video_frames_at_ms(
            target_video,
            timestamps_ms,
            window_start_ms=start_ms,
            window_end_ms=(start_ms + dur_ms if dur_ms > 0.0 else None),
        )
    except Exception:
        sampled_rgb = []

    sampled_frames = len(sampled_rgb)
    face_frames = 0
    for rgb in sampled_rgb:
        ds = VIS.filter_inanimate_false_positive_detections(rgb, detector.detect(rgb))
        if len(ds) >= 1:
            face_frames += 1

    is_non_speaker_broll = bool(detector.active and sampled_frames >= 1 and face_frames == 0)
    reason_code = "NON_SPEAKER_BROLL" if is_non_speaker_broll else "OK"
    return {
        "probe_only": True,
        "has_face": face_frames > 0,
        "face_frames": face_frames,
        "sampled_frames": sampled_frames,
        "is_non_speaker_broll": is_non_speaker_broll,
        "reason_code": reason_code,
    }


def probe_framing_at_ms(
    *,
    target_video: str,
    probe_ms: float,
    reference_image: str | None = None,
    yunet_onnx_path: str | None = None,
    yunet_sha256: str | None = None,
    threads: int = 2,
    session: LipSession | None = None,
) -> dict[str, Any]:
    """
    单帧构图几何与可选参考图同人/胸前工牌匹配探测（纯 onnxruntime + numpy，零 cv2，零全片重编码）：
      - 经已校验 YUNET_SHA256 的 YuNetOnnxDetector 与流式单帧跳解检测单人正脸；
      - 返回 iod、mouth_y、frame_height、frame_width、eye_mid_x、eye_mid_y 与 chest_badge_bottom_ratio；
      - 当传入 --reference-image 且参考图检出单一正脸时，附加结构上半脸/肤色与 48×48 胸前 ROI 一致性指标。
    """
    def _fail(code: str) -> dict[str, Any]:
        return {
            "probe_framing": True,
            "has_single_frontal_face": False,
            "iod": None,
            "mouth_y": None,
            "frame_height": None,
            "reason_code": code,
        }

    bounded_threads = max(1, min(2, int(threads)))
    session = session or LipSession()
    detector = session.detector(
        model_path=yunet_onnx_path,
        expected_sha256=yunet_sha256,
        threads=bounded_threads,
    )
    if not detector.active:
        return _fail("DETECTOR_UNAVAILABLE")

    t_ms = max(0.0, float(probe_ms))
    try:
        frames = VIS.sample_video_frames_at_ms(
            target_video,
            [t_ms],
            max_tolerance_sec=0.6,
        )
    except Exception:
        frames = []

    if not frames:
        return _fail("UNREADABLE")

    rgb = frames[0]
    ds = VIS.filter_inanimate_false_positive_detections(rgb, detector.detect(rgb))
    if len(ds) == 0:
        return _fail("NO_FACE")
    if len(ds) >= 2:
        return _fail("MULTI_FACE")

    d0 = ds[0]
    if d0.iod < 18.0 or abs(d0.roll_deg) > 25.0 or d0.yaw_ratio > 0.45:
        return _fail("POSE_OUT_OF_RANGE")

    frame_h = int(rgb.shape[0])
    frame_w = int(rgb.shape[1])
    eye_mid_x = 0.5 * (float(d0.left_eye[0]) + float(d0.right_eye[0]))
    eye_mid_y = 0.5 * (float(d0.left_eye[1]) + float(d0.right_eye[1]))
    mouth_y = 0.5 * (float(d0.mouth_left[1]) + float(d0.mouth_right[1]))
    # 按真实挂绳工牌下沿物理标尺计算（7.4*iod），使中景安全 <0.80 而近景压字幕/裁牌 >=0.80
    chest_badge_bottom_ratio = min(1.0, (eye_mid_y + 7.4 * float(d0.iod)) / max(float(frame_h), 1.0))

    res: dict[str, Any] = {
        "probe_framing": True,
        "has_single_frontal_face": True,
        "iod": round(float(d0.iod), 2),
        "mouth_y": round(mouth_y, 2),
        "frame_height": frame_h,
        "frame_width": frame_w,
        "eye_mid_x": round(eye_mid_x, 2),
        "eye_mid_y": round(eye_mid_y, 2),
        "chest_badge_bottom_ratio": round(chest_badge_bottom_ratio, 4),
        "reason_code": "OK",
    }

    if reference_image:
        ref_feat = session.reference_framing_features(reference_image, detector)
        if ref_feat is not None:
            target_can192 = np.clip(
                np.round(VIS.warp_canonical(rgb, d0.left_eye, d0.right_eye, size=VIS.CANON_SIZE)),
                0,
                255,
            ).astype(np.uint8)
            id_info = VIS.verify_multiframe_upper_face_identity(
                [target_can192],
                ref_feat["upper_y"],
                ref_feat["cheek_rgb"],
                max_samples=1,
                search_px=1.0,
                allow_scale=False,
            )
            t_up_rgb, t_up_gray, t_up_vis, t_up_valid = VIS.extract_chest_roi_48(
                rgb, eye_mid_x, eye_mid_y, float(d0.iod),
                y_start_iod=1.8, y_end_iod=4.5, x_half_iod=1.25,
            )
            t_badge_rgb, t_badge_gray, t_badge_vis, t_badge_valid = VIS.extract_chest_roi_48(
                rgb, eye_mid_x, eye_mid_y, float(d0.iod),
                y_start_iod=4.5, y_end_iod=8.3, x_half_iod=1.25,
            )
            upper_ncc, upper_l1 = (None, None)
            if t_up_vis >= 0.25 and ref_feat["upper_chest_vis"] >= 0.25:
                upper_ncc, upper_l1 = VIS.compare_chest_roi_48(
                    t_up_rgb, t_up_gray, t_up_valid,
                    ref_feat["upper_chest_rgb"], ref_feat["upper_chest_gray"], ref_feat["upper_chest_valid"],
                    allow_shift=False,
                )
            badge_ncc, badge_l1 = (None, None)
            if t_badge_vis >= 0.25 and ref_feat["badge_vis"] >= 0.25:
                badge_ncc, badge_l1 = VIS.compare_chest_roi_48(
                    t_badge_rgb, t_badge_gray, t_badge_valid,
                    ref_feat["badge_rgb"], ref_feat["badge_gray"], ref_feat["badge_valid"],
                    allow_shift=True,
                )

            res["ref_match_checked"] = True
            res["ref_upper_face_ncc"] = round(float(id_info["struct_ncc_p50"]), 4)
            res["ref_upper_face_chroma_dist"] = round(float(id_info["chroma_delta"]), 2)
            res["ref_badge_zone_visible_ratio"] = round(float(t_badge_vis), 4)
            if badge_ncc is not None and badge_l1 is not None:
                res["ref_badge_zone_ncc"] = round(float(badge_ncc), 4)
                res["ref_badge_zone_chroma_l1"] = round(float(badge_l1), 2)

            # ref_chest_* 取上胸衣领区与中下胸挂绳工牌区中风险更高（更差）的一侧，避免相同衣领淹没工牌差异
            ncc_vals = [v for v in (upper_ncc, badge_ncc) if v is not None]
            l1_vals = [v for v in (upper_l1, badge_l1) if v is not None]
            if ncc_vals:
                res["ref_chest_ncc"] = round(float(min(ncc_vals)), 4)
            if l1_vals:
                res["ref_chest_chroma_l1"] = round(float(max(l1_vals)), 2)

    return res


def run_lip_sync(
    *,
    target_video: str,
    corpus_video: str,
    target_audio: str,
    audio_start_ms: float = 0.0,
    audio_duration_ms: float | None = None,
    target_word_boundaries: list[dict[str, Any]] | None = None,
    corpus_word_boundaries: list[dict[str, Any]] | None = None,
    overlay_out: str | None = None,
    output_mp4: str | None = None,
    asr_model_dir: str | None = None,
    yunet_onnx_path: str | None = None,
    yunet_sha256: str | None = None,
    ffmpeg_path: str = "ffmpeg",
    threads: int = 2,
    detect_stride: int = 2,
    skip_asr: bool = False,
    max_corpus_frames: int = MAX_CORPUS_INDEX_FRAMES,
    corpus_center_ms: float | None = None,
    target_chunk_frames: int = TARGET_CHUNK_FRAMES,
    require_active_speaker_evidence: bool = True,
    identity_reference: str | None = None,
    session: LipSession | None = None,
) -> dict[str, Any]:
    """
    流式低内存端到端真口型检索与局部合成。
    全程无整片全分辨率帧数组常驻，严格有界线程与有界库长度；低置信或质量不达标一律回退原片并披露。
    """
    bounded_threads = max(1, min(2, int(threads)))
    session = session or LipSession()
    detector = session.detector(
        model_path=yunet_onnx_path,
        expected_sha256=yunet_sha256,
        threads=bounded_threads,
    )
    if not detector.active:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "DETECTOR_UNAVAILABLE",
            "reason": f"已校验人脸地标检测模型不可用（{detector.status_note}），已保守保留原画面。",
            "detector_backend": detector.status_note,
        }

    # 1) 先按分块有界方式流式追踪完整目标片段（本段真正要改口型的切片），跨分块锁定首位主讲人锚点
    same_file = os.path.abspath(corpus_video) == os.path.abspath(target_video)
    t_fps, t_w, t_h, _ = VIS.probe_video_stream_meta(target_video)
    chunk_sz = max(16, int(target_chunk_frames))
    target_tracks: list[VIS.FrameTrack] = []
    target_canon_all: list[np.ndarray | None] = []
    target_ref_upper: np.ndarray | None = None
    offset = 0
    while True:
        ch_tracks, ch_canon, ch_ref_upper, _, _, _ = VIS.track_face_stream(
            target_video,
            detector,
            reference_upper_y=target_ref_upper,
            detect_stride=detect_stride,
            start_frame=offset,
            max_frames=chunk_sz,
        )
        if not ch_tracks:
            break
        if target_ref_upper is None and ch_ref_upper is not None:
            target_ref_upper = ch_ref_upper
        for k, tr in enumerate(ch_tracks):
            tr.frame_idx = offset + k
        target_tracks.extend(ch_tracks)
        target_canon_all.extend(ch_canon)
        offset += len(ch_tracks)
        if len(ch_tracks) < chunk_sz:
            break
    T = len(target_tracks)
    if T < 4:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "TARGET_TOO_SHORT",
            "reason": "目标视频片段过短（不足 4 帧），已保留原画面。",
        }

    t_multi = sum(1 for tr in target_tracks if tr.status == "multi_face")
    t_no_face = sum(1 for tr in target_tracks if tr.status == "no_face")
    t_pose = sum(1 for tr in target_tracks if tr.status == "pose_out_of_range")
    t_id_mis = sum(1 for tr in target_tracks if tr.status == "identity_mismatch")

    valid_target_indices = [
        tr.frame_idx
        for tr in target_tracks
        if tr.status == "tracked" and tr.left_eye and tr.right_eye and target_canon_all[tr.frame_idx] is not None
    ]
    if not valid_target_indices or target_ref_upper is None:
        if t_multi > 0:
            code, msg = "MULTI_FACE_FALLBACK", f"目标片段检出多人同框（{t_multi}/{T} 帧），为保护旁人与非说话人已保留原画面。"
        elif t_id_mis > 0:
            code, msg = "IDENTITY_MISMATCH_FALLBACK", f"目标人物上半脸一致性不足（{t_id_mis}/{T} 帧），已保留原画面。"
        elif t_pose > 0:
            code, msg = "POSE_OUT_OF_RANGE_FALLBACK", f"目标人物侧脸/偏转角度或分辨率超出可靠口型定位范围（{t_pose}/{T} 帧），已保留原画面。"
        else:
            code, msg = "NO_FACE_FALLBACK", f"目标片段未检出可靠单人正面口播人脸（{t_no_face}/{T} 帧），已保留原画面。"
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": code,
            "reason": msg,
            "frame_stats": {
                "total": T, "active": 0, "multi_face": t_multi, "occluded": 0,
                "no_face": t_no_face, "pose_out_of_range": t_pose, "identity_mismatch": t_id_mis,
            },
        }

    # 1b) 若存在授权人物参考图/锚点视频，从稳像后的目标有效帧均匀抽样最多 15 帧做亚像素微对齐分位数双门限核验
    identity_check_info: dict[str, Any] = {"checked": False}
    if identity_reference:
        ref_upper, ref_cheek, ref_status = session.reference_upper_face(identity_reference, detector)
        if ref_upper is None:
            return {
                "applied": False,
                "status": "fallback_original",
                "reason_code": ref_status,
                "reason": f"授权人物参考图/锚点无法核实单人正脸（{ref_status}），保守跳过并保留原画面。",
            }
        target_valid_canons = [target_canon_all[idx] for idx in valid_target_indices if target_canon_all[idx] is not None]
        identity_check_info = VIS.verify_multiframe_upper_face_identity(
            target_valid_canons,
            ref_upper,
            ref_cheek,
            max_samples=15,
            search_px=1.0,
            allow_scale=False,
        )
        if not identity_check_info["matched"]:
            return {
                "applied": False,
                "status": "fallback_original",
                "reason_code": "SPEAKER_IDENTITY_MISMATCH",
                "reason": (
                    f"本段说话人与授权参考人物上半脸一致性不符"
                    f"（P50={identity_check_info['upper_ncc_p50']:.2f}, P80={identity_check_info['upper_ncc_p80']:.2f}, "
                    f"structP50={identity_check_info['struct_ncc_p50']:.2f}, structP80={identity_check_info['struct_ncc_p80']:.2f}, "
                    f"pass={identity_check_info['pass_ratio']:.2f}, chroma={identity_check_info['chroma_delta']:.1f}），"
                    f"为保护非授权人物已保留原画面。"
                ),
                "identity_check": identity_check_info,
            }

    # 2) 流式索引原始单人说话源片（长源片按 corpus_center_ms 就近授权片段截取有界窗口，并绑定 target_ref_upper 筛选同人帧）
    c_fps_probe, _, _, est_corpus_n = VIS.probe_video_stream_meta(corpus_video)
    corpus_start_frame = 0
    if est_corpus_n > max_corpus_frames and corpus_center_ms is not None and corpus_center_ms > 0:
        center_f = int(round(corpus_center_ms * max(c_fps_probe, 1.0) / 1000.0))
        corpus_start_frame = max(0, min(est_corpus_n - max_corpus_frames, center_f - max_corpus_frames // 2))
    corpus_pass2_key = None
    if same_file and corpus_start_frame == 0 and est_corpus_n <= len(target_tracks) and len(target_tracks) <= max_corpus_frames:
        corpus_tracks = target_tracks
        corpus_canon_all = target_canon_all
        c_fps = t_fps
    else:
        corpus_stride = max(detect_stride, 3 if est_corpus_n >= 120 else detect_stride)
        corpus_tracks, corpus_canon_all, _, c_fps, _, _ = VIS.track_face_stream(
            corpus_video,
            detector,
            reference_upper_y=target_ref_upper,
            detect_stride=corpus_stride,
            start_frame=corpus_start_frame,
            max_frames=max_corpus_frames,
            session_cache=session.corpus_track_cache,
        )
        corpus_pass2_key = session.corpus_track_cache.get("last_pass2_key")
    N = len(corpus_tracks)
    if N < 4:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "CORPUS_TOO_SHORT",
            "reason": "源视频帧数过少，无法构建同人口形库，已保留原画面。",
        }

    corpus_multi = sum(1 for tr in corpus_tracks if tr.status == "multi_face")
    # 严守：任何 multi_face 帧绝不进入口形库，仅允许与 target_ref_upper 同人的 tracked 单脸帧入库
    valid_corpus_indices = [
        tr.frame_idx
        for tr in corpus_tracks
        if tr.status == "tracked" and tr.left_eye and tr.right_eye and corpus_canon_all[tr.frame_idx] is not None
    ]
    if same_file and corpus_multi > max(2, int(N * 0.15)):
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "CORPUS_MULTI_FACE",
            "reason": f"源片检出多人同框（{corpus_multi}/{N} 帧），不符合单人同人口形库要求，已保留原画面。",
            "corpus_stats": {"total_frames": N, "corpus_start_frame": corpus_start_frame, "multi_face_frames": corpus_multi},
        }
    if len(valid_corpus_indices) < 18:
        if corpus_multi > max(2, int(N * 0.15)):
            return {
                "applied": False,
                "status": "fallback_original",
                "reason_code": "CORPUS_MULTI_FACE",
                "reason": f"源片检出多人同框（{corpus_multi}/{N} 帧）且同人有效单脸帧不足（仅 {len(valid_corpus_indices)} 帧），已保留原画面。",
                "corpus_stats": {
                    "total_frames": N,
                    "corpus_start_frame": corpus_start_frame,
                    "multi_face_frames": corpus_multi,
                    "valid_frames": len(valid_corpus_indices),
                },
            }
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "CORPUS_INSUFFICIENT_FACE",
            "reason": f"源片可用单人正脸帧不足（仅 {len(valid_corpus_indices)}/{N} 帧），已保留原画面。",
            "corpus_stats": {"total_frames": N, "corpus_start_frame": corpus_start_frame, "valid_frames": len(valid_corpus_indices)},
        }

    # 2b) 前景口播人物尺度校验：剔除远景空镜里的小脸旁人
    corpus_iods = [corpus_tracks[idx].iod for idx in valid_corpus_indices if corpus_tracks[idx].iod > 0]
    min_speaker_iod = max(24.0, t_w * 0.022)
    if corpus_iods and float(np.median(corpus_iods)) < min_speaker_iod:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "NON_FOREGROUND_SPEAKER",
            "reason": f"源片人脸眼距偏小（中位 {float(np.median(corpus_iods)):.1f}px < {min_speaker_iod:.1f}px），疑似远景空镜旁人而非近景口播，已保留原画面。",
        }

    # 3) 口部自标定与无遮挡同人口形库构建（同轮同源同锚点且同有效帧集合时复用只读口形库）
    calib, clean_indices, clean_canon_u8, corpus_geom = session.build_corpus_mouth_bank(
        corpus_pass2_key, valid_corpus_indices, corpus_tracks, corpus_canon_all,
    )
    # 立即释放未选入库的临时引用（仅当未与 target_canon_all 共享同一列表时）
    if corpus_canon_all is not target_canon_all:
        corpus_canon_all.clear()

    if not same_file and corpus_multi > max(2, int(N * 0.15)) and len(clean_indices) < 18:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "CORPUS_MULTI_FACE",
            "reason": f"源片检出多人同框（{corpus_multi}/{N} 帧）且无遮挡同人单脸帧不足（仅 {len(clean_indices)} 帧），已保留原画面。",
            "corpus_stats": {
                "total_frames": N,
                "corpus_start_frame": corpus_start_frame,
                "multi_face_frames": corpus_multi,
                "clean_frames": len(clean_indices),
            },
        }

    if len(clean_indices) < 16 or corpus_geom is None:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "CORPUS_OCCLUDED_OR_TOO_SMALL",
            "reason": f"源片无遮挡有效口形帧不足（仅 {len(clean_indices)} 帧），已保留原画面。",
        }

    if float(corpus_geom["open_span_px"]) < 2.2 and float(corpus_geom["cavity_span"]) < 0.025:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "CORPUS_INSUFFICIENT_MOUTH_DIVERSITY",
            "reason": "源片真实口型开合变化不足（近似静默/静图），无法构建可靠同人口形库，已保留原画面。",
            "corpus_stats": {
                "clean_frames": len(clean_indices),
                "open_span_px": round(float(corpus_geom["open_span_px"]), 2),
                "cavity_span": round(float(corpus_geom["cavity_span"]), 4),
            },
        }

    # 4) 提取目标新配音与源片音轨的词界 + 频谱共振峰视素轨迹（严格有界时长，不解码长素材尾部；允许 <=125ms 尾帧量化对齐切片全长）
    video_dur_sec = T / max(t_fps, 1.0)
    if audio_duration_ms is not None:
        dur_sec = audio_duration_ms / 1000.0
        if 0.0 < (video_dur_sec - dur_sec) <= 0.125:
            dur_sec = video_dur_sec
    else:
        dur_sec = video_dur_sec
    model_dir = None if skip_asr else (asr_model_dir or PHON.resolve_default_asr_model_dir())
    speaker = (corpus_video, identity_reference)
    target_feat, target_word_count = session.audio(
        target_audio, audio_start_ms / 1000.0, dur_sec, T, t_fps, target_word_boundaries,
        model_dir, bounded_threads, ffmpeg_path, speaker,
    )
    if target_feat is None:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "TARGET_AUDIO_SILENT",
            "reason": "目标配音区间无有效可听人声，已保留原画面。",
        }

    full_c_aud, _ = session.audio(
        corpus_video, corpus_start_frame / max(c_fps, 1.0), N / max(c_fps, 1.0), N, c_fps,
        corpus_word_boundaries, model_dir, bounded_threads, ffmpeg_path, speaker,
    )
    corpus_aud_sub = None
    active_speaker_evidence: dict[str, Any] = {"verified": False}
    if full_c_aud is not None:
        idx_arr = np.array(clean_indices, dtype=np.int32)
        corpus_aud_sub = {
            k: (v[idx_arr] if isinstance(v, np.ndarray) and v.ndim >= 1 and v.shape[0] == N else v)
            for k, v in full_c_aud.items()
        }
        # 实测嘴部开合与源语音活动相关性（拦截“画面里有单人脸但未在口播”的空镜/旁人！）
        c_vad = corpus_aud_sub["vad"]
        c_en = corpus_aud_sub["energy"]
        c_open_px = corpus_geom["raw_inner_h"]
        c_voiced = c_vad > 0.55
        c_silent = c_vad < 0.25
        voiced_ratio = float(np.mean(c_voiced))
        open_voiced_std = float(np.std(c_open_px[c_voiced])) if np.sum(c_voiced) >= 4 else 0.0
        open_voiced_mean = float(np.mean(c_open_px[c_voiced])) if np.sum(c_voiced) >= 4 else 0.0
        open_silent_mean = float(np.mean(c_open_px[c_silent])) if np.sum(c_silent) >= 3 else 0.0
        av_corr = 0.0
        if np.std(c_open_px) > 1e-3 and np.std(c_en) > 1e-3:
            av_corr = float(np.corrcoef(c_open_px, c_en)[0, 1])
        has_voice_contrast = (np.sum(c_silent) >= 3 and open_voiced_mean > open_silent_mean + 0.8) or (av_corr >= 0.08)
        is_speaking = voiced_ratio >= 0.15 and open_voiced_std >= 1.1 and has_voice_contrast
        active_speaker_evidence = {
            "verified": bool(is_speaking),
            "voiced_ratio": round(voiced_ratio, 3),
            "open_voiced_mean_px": round(open_voiced_mean, 2),
            "open_silent_mean_px": round(open_silent_mean, 2),
            "open_voiced_std_px": round(open_voiced_std, 2),
            "av_energy_open_corr": round(av_corr, 3),
        }

    if require_active_speaker_evidence:
        if corpus_aud_sub is None:
            return {
                "applied": False,
                "status": "fallback_original",
                "reason_code": "CORPUS_NO_SPEECH_AUDIO",
                "reason": "源视频不含可验证口播原声（疑似静默空镜或旁人画面），已保守保留原画面。",
                "active_speaker_evidence": active_speaker_evidence,
        "identity_check": identity_check_info,
            }
        if not active_speaker_evidence.get("verified"):
            return {
                "applied": False,
                "status": "fallback_original",
                "reason_code": "CORPUS_NOT_ACTIVE_SPEAKER",
                "reason": "源视频单人画面未检出与原声语音同步的真实嘴部口播活动（疑似空镜旁人/未张嘴画面），已保守保留原画面。",
                "active_speaker_evidence": active_speaker_evidence,
        "identity_check": identity_check_info,
            }

    # 5) 目标逐帧严格二值遮挡门禁（occ >= 0.56 整帧回退原片保护；occ < 0.56 未遮挡活跃帧全程使用 keep_map=None 杜绝局部抠洞）
    target_ring_rgb = np.zeros((T, 3), dtype=np.float32)
    base_weights = np.zeros(T, dtype=np.float32)
    t_occluded = 0

    for i in range(T):
        tr = target_tracks[i]
        can = target_canon_all[i]
        if tr.status != "tracked" or can is None:
            continue
        occ, _ = VIS.detect_mouth_occlusion(can, calib)
        tr.occlusion_score = occ
        if occ >= 0.56:
            tr.status = "occluded"
            tr.weight = 0.0
            t_occluded += 1
            continue
        target_ring_rgb[i] = np.mean(can.astype(np.float32)[calib.ring_mask], axis=0)
        base_weights[i] = 1.0

    # 过滤孤立单帧闪烁（若前后均回退原画则本帧也回退原画，绝不做半透明叠加）
    for i in range(T):
        if base_weights[i] > 0.5:
            prev_z = i > 0 and base_weights[i - 1] <= 0.5
            next_z = i + 1 < T and base_weights[i + 1] <= 0.5
            if prev_z and next_z:
                base_weights[i] = 0.0

    valid_mask = base_weights > 0.5
    active_frames = int(np.sum(valid_mask))
    if active_frames == 0:
        if t_multi > 0:
            code, msg = "MULTI_FACE_FALLBACK", f"目标片段检出多人同框（{t_multi}/{T} 帧），为保护旁人与非说话人已保留原画面。"
        elif t_occluded > 0:
            code, msg = "OCCLUDED_FALLBACK", f"目标片段嘴部被遮挡（{t_occluded}/{T} 帧），已保留原画面避免盖住遮挡物。"
        elif t_id_mis > 0:
            code, msg = "IDENTITY_MISMATCH_FALLBACK", f"目标人物与口形库上半脸一致性不足（{t_id_mis}/{T} 帧），已保留原画面。"
        elif t_pose > 0:
            code, msg = "POSE_OUT_OF_RANGE_FALLBACK", f"目标人物侧脸/偏转角度或分辨率超出可靠口型定位范围（{t_pose}/{T} 帧），已保留原画面。"
        else:
            code, msg = "NO_FACE_FALLBACK", f"目标片段未检出可靠单人正面口播人脸（{t_no_face}/{T} 帧），已保留原画面。"
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": code,
            "reason": msg,
            "frame_stats": {
                "total": T, "active": 0, "multi_face": t_multi, "occluded": t_occluded,
                "no_face": t_no_face, "pose_out_of_range": t_pose, "identity_mismatch": t_id_mis,
            },
        }

    # 5b) 持续静音期原片闭唇同态平滑回归（连续>=6帧静音且原片自身已自然闭唇 -> 4帧余弦斜坡平滑回落原片）
    weights, silent_rest_mask = compute_silent_natural_rest_weights(
        valid_mask=valid_mask,
        vad=target_feat["vad"],
        close_target=target_feat["close_target"],
        target_canon_all=target_canon_all,
        target_tracks=target_tracks,
        calib=calib,
    )
    for i in range(T):
        target_tracks[i].weight = float(weights[i])

    # 6) Viterbi 真实口形序列检索
    clean_idx_arr = np.array(clean_indices, dtype=np.int32)
    selected_pos, viterbi_stats = viterbi_select_mouth_sequence(
        target_feat=target_feat,
        corpus_geom=corpus_geom,
        corpus_aud=corpus_aud_sub,
        corpus_orig_indices=clean_idx_arr,
        target_ring_rgb=target_ring_rgb,
        target_valid_mask=valid_mask,
    )

    # 7) 紧凑偶数对齐 ROI 框（覆盖默认掩膜与大幅闭唇上唇柔化掩膜并集，保证口外严格不触碰）
    min_x, min_y = float(t_w), float(t_h)
    max_x, max_y = 0.0, 0.0
    roi_union_mask = calib.synth_mask > 0.01
    if calib.upper_soft_mask is not None:
        roi_union_mask = roi_union_mask | (calib.upper_soft_mask > 0.01)
    m_ys, m_xs = np.nonzero(roi_union_mask)
    c_corners_x = np.array([m_xs.min(), m_xs.max(), m_xs.min(), m_xs.max()], dtype=np.float32)
    c_corners_y = np.array([m_ys.min(), m_ys.min(), m_ys.max(), m_ys.max()], dtype=np.float32)
    for i in range(T):
        if not valid_mask[i]:
            continue
        tr = target_tracks[i]
        assert tr.left_eye is not None and tr.right_eye is not None
        fx, fy = VIS.canon_to_frame_xy(c_corners_x, c_corners_y, tr.left_eye, tr.right_eye)
        min_x = min(min_x, float(fx.min()) - 4.0)
        min_y = min(min_y, float(fy.min()) - 4.0)
        max_x = max(max_x, float(fx.max()) + 4.0)
        max_y = max(max_y, float(fy.max()) + 4.0)

    roi_x = max(0, (int(np.floor(min_x)) // 2) * 2)
    roi_y = max(0, (int(np.floor(min_y)) // 2) * 2)
    roi_x2 = min(t_w, ((int(np.ceil(max_x)) + 1) // 2) * 2)
    roi_y2 = min(t_h, ((int(np.ceil(max_y)) + 1) // 2) * 2)
    roi_w = max(2, ((roi_x2 - roi_x) // 2) * 2)
    roi_h = max(2, ((roi_y2 - roi_y) // 2) * 2)

    # 8) 先在标准脸小画布（192x192）逐帧做质量预检（接缝、发音开合度），未达标直接拒写落盘、零浪费
    seam_errors: list[float] = []
    mouth_change_l1: list[float] = []
    synth_open_series: list[float] = []
    synth_width_series: list[float] = []
    synth_aspect_series: list[float] = []
    selected_orig_frames: list[int] = []
    jump_blend_flags: list[float] = []
    compression_strengths: list[float] = []
    prev_pos: int | None = None

    for i in range(T):
        d_pos = int(selected_pos[i])
        orig_donor_idx = int(clean_indices[d_pos])
        selected_orig_frames.append(orig_donor_idx)
        if not valid_mask[i] or target_canon_all[i] is None:
            prev_pos = None
            jump_blend_flags.append(0.0)
            compression_strengths.append(0.0)
            synth_open_series.append(0.0)
            synth_width_series.append(0.0)
            synth_aspect_series.append(0.0)
            continue

        t_can = target_canon_all[i]
        assert t_can is not None
        fw = float(weights[i])
        if fw <= 1e-4:
            # 持续静音期自然闭唇原片回归帧：直接保留原生闭唇画面并实测开口度
            prev_pos = None
            jump_blend_flags.append(0.0)
            compression_strengths.append(0.0)
            out_desc = VIS.extract_mouth_descriptor(t_can, calib, track=target_tracks[i])
            synth_open_series.append(float(out_desc["inner_h"]))
            synth_width_series.append(float(out_desc["lip_w"]))
            synth_aspect_series.append(float(out_desc["aspect"]))
            continue

        # 仅在相邻跳接帧形态非常接近时做轻柔 0.14 衔接；大跨度形态切变绝不混叠以免牙齿缩团重影！
        jb = 0.0
        if prev_pos is not None and orig_donor_idx != selected_orig_frames[i - 1] + 1:
            d_open = abs(float(corpus_geom["raw_inner_h"][d_pos]) - float(corpus_geom["raw_inner_h"][prev_pos]))
            d_wid = abs(float(corpus_geom["raw_lip_w"][d_pos]) - float(corpus_geom["raw_lip_w"][prev_pos]))
            if d_open < 2.2 and d_wid < 2.8:
                jb = 0.14
        jump_blend_flags.append(jb)

        # 原片张口度显著大于目标闭唇/小口型时计算上唇柔化强度 [0..1]
        t_desc_pre = VIS.extract_mouth_descriptor(t_can, calib, track=target_tracks[i])
        donor_open_px = float(corpus_geom["raw_inner_h"][d_pos])
        comp_s = float(np.clip((float(t_desc_pre["inner_h"]) - donor_open_px - 2.0) / 5.5, 0.0, 1.0))
        compression_strengths.append(comp_s)

        layer, alpha, seam_l1 = VIS.prepare_mouth_layer(
            target_canon=t_can,
            donor_canon=clean_canon_u8[d_pos],
            calib=calib,
            frame_weight=fw,
            keep_map=None,
            prev_donor_canon=clean_canon_u8[prev_pos] if (prev_pos is not None and jb > 0.0) else None,
            jump_blend=jb,
            compression_strength=comp_s,
        )
        prev_pos = d_pos
        seam_errors.append(seam_l1)
        comp_can = t_can * (1.0 - alpha[..., None]) + layer * alpha[..., None]
        desc_track = target_tracks[i] if fw < 0.5 else corpus_tracks[orig_donor_idx]
        out_desc = VIS.extract_mouth_descriptor(comp_can, calib, track=desc_track)
        synth_open_series.append(float(out_desc["inner_h"]))
        synth_width_series.append(float(out_desc["lip_w"]))
        synth_aspect_series.append(float(out_desc["aspect"]))
        mouth_change_l1.append(float(np.mean(np.abs(comp_can[calib.inner_mask] - t_can.astype(np.float32)[calib.inner_mask]))))

    mean_seam = float(np.mean(seam_errors)) if seam_errors else 0.0
    max_seam = float(np.percentile(seam_errors, 95)) if seam_errors else 0.0
    mean_mouth_delta = float(np.mean(mouth_change_l1)) if mouth_change_l1 else 0.0
    vad = target_feat["vad"]
    open_arr = np.array(synth_open_series, dtype=np.float32)
    voiced_active = valid_mask & (vad > 0.55)
    silent_active = valid_mask & (vad < 0.20)
    mean_open_voiced = float(np.mean(open_arr[voiced_active])) if np.any(voiced_active) else 0.0
    mean_open_silent = float(np.mean(open_arr[silent_active])) if np.any(silent_active) else 0.0
    synth_open_range = (
        float(np.percentile(open_arr[valid_mask], 95) - np.percentile(open_arr[valid_mask], 10))
        if active_frames >= 4
        else 0.0
    )

    if mean_seam > 16.0 or max_seam > 26.0:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "QC_SEAM_FAILED",
            "reason": f"口周接缝色差超出质量阈值（均值 {mean_seam:.1f} / P95 {max_seam:.1f}），已保守保留原画面。",
            "qc": {"mean_seam_l1": round(mean_seam, 2), "p95_seam_l1": round(max_seam, 2)},
        }

    if np.sum(voiced_active) >= 4 and np.sum(silent_active) >= 4 and mean_open_voiced <= mean_open_silent + 0.5:
        return {
            "applied": False,
            "status": "fallback_original",
            "reason_code": "QC_ARTICULATION_FAILED",
            "reason": f"发音期张口度（{mean_open_voiced:.1f}px）未显著高于静音期（{mean_open_silent:.1f}px），未达到真口型质量门禁，已保留原画面。",
            "qc": {
                "mean_open_voiced_px": round(mean_open_voiced, 2),
                "mean_open_silent_px": round(mean_open_silent, 2),
                "mean_seam_l1": round(mean_seam, 2),
            },
        }

    # 9) 流式单帧合成并直写 FFmpeg 管道（全程 0 缓存整片 RGBA/RGB 列表，内存峰值恒定低位！）
    ov_proc = None
    mp4_proc = None
    try:
        if overlay_out:
            Path(overlay_out).parent.mkdir(parents=True, exist_ok=True)
            ov_cmd = [
                ffmpeg_path, "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
                "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{roi_w}x{roi_h}", "-r", f"{t_fps:.6f}",
                "-i", "pipe:0",
                "-c:v", "png", "-compression_level", "1", "-pix_fmt", "rgba",
                "-f", "mov", overlay_out,
            ]
            ov_proc = subprocess.Popen(ov_cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        if output_mp4:
            Path(output_mp4).parent.mkdir(parents=True, exist_ok=True)
            mp4_cmd = [
                ffmpeg_path, "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
                "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{t_w}x{t_h}", "-r", f"{t_fps:.6f}",
                "-i", "pipe:0",
            ]
            if audio_start_ms > 0:
                mp4_cmd += ["-ss", f"{audio_start_ms / 1000.0:.6f}"]
            mp4_cmd += ["-i", target_audio, "-t", f"{dur_sec:.6f}"]
            mp4_cmd += [
                "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "libx264", "-threads", "1", "-preset", "veryfast", "-crf", "18",
                "-profile:v", "high", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
                "-movflags", "+faststart", output_mp4,
            ]
            mp4_proc = subprocess.Popen(mp4_cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        empty_rgba_bytes = np.zeros((roi_h, roi_w, 4), dtype=np.uint8).tobytes()
        frame_iter = VIS.iter_video_frames(target_video, max_frames=T) if output_mp4 else None

        prev_pos_stream: int | None = None
        for i in range(T):
            base_fr = next(frame_iter)[1] if frame_iter is not None else None
            d_pos = int(selected_pos[i])
            fw = float(weights[i])
            if not valid_mask[i] or target_canon_all[i] is None or fw <= 1e-4:
                prev_pos_stream = None
                if ov_proc and ov_proc.stdin:
                    ov_proc.stdin.write(empty_rgba_bytes)
                if mp4_proc and mp4_proc.stdin and base_fr is not None:
                    mp4_proc.stdin.write(base_fr.tobytes())
                continue

            tr = target_tracks[i]
            assert tr.left_eye is not None and tr.right_eye is not None
            t_can = target_canon_all[i]
            assert t_can is not None
            jb = jump_blend_flags[i]
            layer, alpha_can, _ = VIS.prepare_mouth_layer(
                target_canon=t_can,
                donor_canon=clean_canon_u8[d_pos],
                calib=calib,
                frame_weight=fw,
                keep_map=None,
                prev_donor_canon=clean_canon_u8[prev_pos_stream] if (prev_pos_stream is not None and jb > 0.0) else None,
                jump_blend=jb,
                compression_strength=compression_strengths[i],
            )
            prev_pos_stream = d_pos
            rgba = VIS.project_canonical_mouth_to_roi(
                layer, alpha_can, tr.left_eye, tr.right_eye, roi_x, roi_y, roi_w, roi_h
            )
            if ov_proc and ov_proc.stdin:
                ov_proc.stdin.write(rgba.tobytes())
            if mp4_proc and mp4_proc.stdin and base_fr is not None:
                a_f = rgba[..., 3:4].astype(np.float32) / 255.0
                base_roi = base_fr[roi_y:roi_y + roi_h, roi_x:roi_x + roi_w].astype(np.float32)
                base_fr[roi_y:roi_y + roi_h, roi_x:roi_x + roi_w] = np.clip(
                    np.round(base_roi * (1.0 - a_f) + rgba[..., :3].astype(np.float32) * a_f), 0, 255
                ).astype(np.uint8)
                mp4_proc.stdin.write(base_fr.tobytes())

        for name, proc in (("overlay", ov_proc), ("mp4", mp4_proc)):
            if proc is not None:
                if proc.stdin:
                    proc.stdin.close()
                err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
                if proc.stderr:
                    proc.stderr.close()
                rc = proc.wait()
                if rc != 0:
                    raise RuntimeError(f"FFmpeg {name} encode failed (rc={rc}): {err.strip()}")
    finally:
        for proc in (ov_proc, mp4_proc):
            if proc is not None and proc.poll() is None:
                proc.kill()
                proc.wait()
            if proc is not None and proc.stderr and not proc.stderr.closed:
                proc.stderr.close()

    warnings: list[str] = []
    if t_multi > 0:
        warnings.append(f"该段中有 {t_multi}/{T} 帧出现多人同框，已在对应帧自动回退原画面以保护旁人。")
    if t_occluded > 0:
        warnings.append(f"该段中有 {t_occluded}/{T} 帧检测到口部遮挡，已在对应帧自动回退原画面。")
    if t_pose > 0:
        warnings.append(f"该段中有 {t_pose}/{T} 帧侧脸或偏转角度过大，已在对应帧保守保留原画面。")

    dom_ids = np.argmax(target_feat["viseme_probs"], axis=1)
    viseme_counts = {PHON.VISEMES[k]: int(np.sum(dom_ids == k)) for k in range(PHON.NUM_VISEMES)}
    # 仅限 valid_mask 为 True 的合法静音闭唇自然回归帧，绝不混入任何真实回退帧
    pure_natural_rest_mask = silent_rest_mask & valid_mask
    natural_rest_ranges = mask_to_half_open_ranges(pure_natural_rest_mask)
    natural_rest_frames = int(np.sum(pure_natural_rest_mask))

    return {
        "applied": True,
        "status": "applied" if not warnings else "partial_fallback",
        "detector_backend": "yunet_onnx",
        "detector_sha256": detector.model_sha256,
        "roi": {"x": roi_x, "y": roi_y, "width": roi_w, "height": roi_h},
        "frame_size": {"width": t_w, "height": t_h, "fps": round(t_fps, 4)},
        "overlay_file": overlay_out,
        "output_mp4": output_mp4,
        "natural_rest_ranges": natural_rest_ranges,
        "natural_rest_frames": natural_rest_frames,
        "frame_stats": {
            "total": T,
            "active": active_frames,
            "fallback": T - active_frames,
            "multi_face": t_multi,
            "occluded": t_occluded,
            "no_face": t_no_face,
            "pose_out_of_range": t_pose,
            "identity_mismatch": t_id_mis,
            "silent_rest": natural_rest_frames,
        },
        "corpus_stats": {
            "total_frames": N,
            "corpus_start_frame": corpus_start_frame,
            "clean_frames": len(clean_indices),
            "unique_selected_frames": len(set(selected_orig_frames[i] for i in range(T) if valid_mask[i])),
            "open_span_px": round(float(corpus_geom["open_span_px"]), 2),
            "width_span_px": round(float(corpus_geom["width_span_px"]), 2),
            "has_corpus_audio": bool(corpus_aud_sub is not None),
        },
        "active_speaker_evidence": active_speaker_evidence,
        "identity_check": identity_check_info,
        "target_viseme_counts": viseme_counts,
        "target_word_count": target_word_count,
        "viterbi": viterbi_stats,
        "qc": {
            "outside_roi_max_l1": 0.0,
            "mean_seam_l1": round(mean_seam, 3),
            "p95_seam_l1": round(max_seam, 3),
            "mean_mouth_change_l1": round(mean_mouth_delta, 3),
            "mean_open_voiced_px": round(mean_open_voiced, 2),
            "mean_open_silent_px": round(mean_open_silent, 2),
            "synth_open_range_px": round(synth_open_range, 2),
        },
        "warnings": warnings,
        "per_frame_audit": {
            "selected_corpus_frame": selected_orig_frames,
            "synth_open_px": [round(v, 2) for v in synth_open_series],
            "synth_width_px": [round(v, 2) for v in synth_width_series],
            "synth_aspect": [round(v, 3) for v in synth_aspect_series],
            "weights": [round(float(v), 3) for v in weights],
            "dominant_viseme": [PHON.VISEMES[int(k)] for k in dom_ids],
        },
    }


def main(argv: list[str] | None = None, session: LipSession | None = None) -> int:
    ap = argparse.ArgumentParser(description="Frame 本地流式低内存真口型检索与局部合成")
    ap.add_argument("--probe-speaker-only", action="store_true")
    ap.add_argument("--probe-framing-ms", type=float, default=None)
    ap.add_argument("--reference-image", default=None)
    ap.add_argument("--target-video", required=True)
    ap.add_argument("--corpus-video", default=None)
    ap.add_argument("--target-audio", default=None)
    ap.add_argument("--source-start-ms", type=float, default=0.0)
    ap.add_argument("--source-duration-ms", type=float, default=None)
    ap.add_argument("--audio-start-ms", type=float, default=0.0)
    ap.add_argument("--audio-duration-ms", type=float, default=None)
    ap.add_argument("--word-boundaries-json", default=None)
    ap.add_argument("--overlay-out", default=None)
    ap.add_argument("--output-mp4", default=None)
    ap.add_argument("--report-json", default=None)
    ap.add_argument("--asr-model-dir", default=None)
    ap.add_argument("--yunet-onnx", default=None)
    ap.add_argument("--yunet-sha256", default=None)
    ap.add_argument("--ffmpeg", default="ffmpeg")
    ap.add_argument("--threads", type=int, default=int(os.environ.get("FRAME_ASR_THREADS") or 2))
    ap.add_argument("--detect-stride", type=int, default=2)
    ap.add_argument("--max-corpus-frames", type=int, default=MAX_CORPUS_INDEX_FRAMES)
    ap.add_argument("--corpus-center-ms", type=float, default=None)
    ap.add_argument("--target-chunk-frames", type=int, default=TARGET_CHUNK_FRAMES)
    ap.add_argument("--identity-reference", default=None)
    ap.add_argument("--skip-asr", action="store_true")
    args = ap.parse_args(argv)

    if args.probe_framing_ms is not None:
        res = probe_framing_at_ms(
            target_video=args.target_video,
            probe_ms=args.probe_framing_ms,
            reference_image=args.reference_image,
            yunet_onnx_path=args.yunet_onnx,
            yunet_sha256=args.yunet_sha256,
            threads=args.threads,
            session=session,
        )
        if args.report_json:
            Path(args.report_json).parent.mkdir(parents=True, exist_ok=True)
            Path(args.report_json).write_text(json.dumps(res, ensure_ascii=False, indent=2), "utf-8")
        out_payload: dict[str, Any] = {"request": session.request, "result": res} if session is not None else res
        print(json.dumps(out_payload, ensure_ascii=False), flush=True)
        return 0

    if args.probe_speaker_only:
        res = probe_speaker_only(
            target_video=args.target_video,
            source_start_ms=args.source_start_ms,
            source_duration_ms=args.source_duration_ms,
            yunet_onnx_path=args.yunet_onnx,
            yunet_sha256=args.yunet_sha256,
            ffmpeg_path=args.ffmpeg,
            threads=args.threads,
            session=session,
        )
        if args.report_json:
            Path(args.report_json).parent.mkdir(parents=True, exist_ok=True)
            Path(args.report_json).write_text(json.dumps(res, ensure_ascii=False, indent=2), "utf-8")
        out_payload = {"request": session.request, "result": res} if session is not None else res
        print(json.dumps(out_payload, ensure_ascii=False), flush=True)
        return 0

    if not args.corpus_video or not args.target_audio:
        ap.error("--corpus-video and --target-audio are required unless --probe-speaker-only or --probe-framing-ms is set")

    wbs = None
    if args.word_boundaries_json and Path(args.word_boundaries_json).is_file():
        raw = json.loads(Path(args.word_boundaries_json).read_text("utf-8"))
        if isinstance(raw, list):
            wbs = raw
        elif isinstance(raw, dict):
            wbs = raw.get("boundaries") or raw.get("dub", {}).get("boundaries") or raw.get("words")

    res = run_lip_sync(
        target_video=args.target_video,
        corpus_video=args.corpus_video,
        target_audio=args.target_audio,
        audio_start_ms=args.audio_start_ms,
        audio_duration_ms=args.audio_duration_ms,
        target_word_boundaries=wbs,
        overlay_out=args.overlay_out,
        output_mp4=args.output_mp4,
        asr_model_dir=args.asr_model_dir,
        yunet_onnx_path=args.yunet_onnx,
        yunet_sha256=args.yunet_sha256,
        ffmpeg_path=args.ffmpeg,
        threads=args.threads,
        detect_stride=args.detect_stride,
        skip_asr=args.skip_asr,
        max_corpus_frames=args.max_corpus_frames,
        corpus_center_ms=args.corpus_center_ms,
        target_chunk_frames=args.target_chunk_frames,
        identity_reference=args.identity_reference,
        session=session,
    )
    compact = {k: v for k, v in res.items() if k != "per_frame_audit"}
    if args.report_json:
        Path(args.report_json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.report_json).write_text(json.dumps(res, ensure_ascii=False, indent=2), "utf-8")
    if session is not None:
        compact = {"request": session.request, "result": compact}
    print(json.dumps(compact, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    if sys.argv[1:] == ["--session"]:
        # 仅接收宿主逐段构造的 argv。正常业务回退以 dict 保活进程，未预期异常直接退出由宿主单段回退并干净重建新进程。
        session = LipSession()
        for session.request, line in enumerate(sys.stdin):
            main(json.loads(line), session)
            gc.collect()
    else:
        raise SystemExit(main())
