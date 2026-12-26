"""基于已校验 YuNet MIT ONNX（onnxruntime+numpy）的单帧正脸构图几何与参考形象/胸前工牌一致性探针（仅供选镜构图参考，不做任何后期口型合成）。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterator

import numpy as np

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

CANON_SIZE = 192
CANON_LE = (64.0, 68.0)
CANON_RE = (128.0, 68.0)

YUNET_FILENAME = "face_detection_yunet_2023mar.onnx"
YUNET_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"


@dataclass
class FaceDetection:
    box: tuple[float, float, float, float]
    left_eye: tuple[float, float]
    right_eye: tuple[float, float]
    nose_tip: tuple[float, float]
    mouth_left: tuple[float, float]
    mouth_right: tuple[float, float]
    iod: float
    roll_deg: float
    yaw_ratio: float
    score: float
    backend: str = "yunet_onnx"


def verify_sha256(file_path: str | Path, expected_sha256: str) -> bool:
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().lower() == expected_sha256.strip().lower()


def resolve_default_yunet_path() -> tuple[str | None, str]:
    env_p = os.environ.get("FRAME_FACE_ONNX", "").strip()
    env_sha = os.environ.get("FRAME_FACE_ONNX_SHA256", "").strip()
    if env_p:
        return env_p, env_sha or YUNET_SHA256
    bundled = Path(__file__).resolve().parent / "frame-face-models" / YUNET_FILENAME
    if bundled.is_file():
        return str(bundled), YUNET_SHA256
    return None, YUNET_SHA256


def iter_video_frames(video_path: str, max_frames: int | None = None) -> Iterator[tuple[int, np.ndarray]]:
    yielded = 0
    import av

    with av.open(video_path) as container:
        stream = container.streams.video[0]
        try:
            stream.thread_count = 1
        except Exception:
            pass
        for frame in container.decode(video=0):
            if max_frames is not None and yielded >= max_frames:
                break
            yield yielded, frame.to_ndarray(format="rgb24")
            yielded += 1


def _sample_frames_from_container(
    container: Any,
    timestamps_ms: list[float],
    max_tolerance_sec: float = 0.6,
) -> list[np.ndarray]:
    if not timestamps_ms or not container.streams.video:
        return []
    stream = container.streams.video[0]
    try:
        stream.thread_count = 1
    except Exception:
        pass

    tb = float(stream.time_base) if stream.time_base else 0.0
    fps = max(float(stream.average_rate or stream.base_rate or 24.0), 1.0)
    max_decode = max(600, int(round(fps * 12.0)))

    start_pts = int(stream.start_time) if stream.start_time is not None else 0
    start_sec = start_pts * tb if tb > 0.0 else 0.0
    dur_sec = 0.0
    if stream.duration and tb > 0.0:
        dur_sec = float(stream.duration) * tb
    elif container.duration:
        dur_sec = float(container.duration) / 1_000_000.0

    tol = max(0.0, float(max_tolerance_sec))

    def _frame_rel_time(frame: Any) -> float | None:
        if frame.time is not None:
            return float(frame.time) - start_sec
        if frame.pts is not None and tb > 0.0:
            return float(int(frame.pts) - start_pts) * tb
        return None

    frames_out: list[np.ndarray] = []
    for t_ms in timestamps_ms:
        t_sec = max(0.0, float(t_ms) / 1000.0)
        seek_sec = min(t_sec, max(0.0, dur_sec - 0.04)) if (dur_sec > 0.1 and t_sec <= dur_sec + tol) else t_sec
        seek_ok = False
        if tb > 0.0:
            seek_pts = max(0, start_pts + int(round(seek_sec / tb)))
            try:
                container.seek(seek_pts, backward=True, any_frame=False, stream=stream)
                seek_ok = True
            except Exception:
                seek_ok = False
        if not seek_ok:
            try:
                container.seek(max(0, int(round(seek_sec * 1_000_000))), backward=True, any_frame=False)
            except Exception:
                continue

        best_frame = None
        best_time: float | None = None
        best_err = float("inf")
        decoded = 0
        for frame in container.decode(video=0):
            decoded += 1
            f_time = _frame_rel_time(frame)
            if f_time is not None:
                err = abs(f_time - t_sec)
                if err < best_err:
                    best_frame = frame
                    best_time = f_time
                    best_err = err
                if f_time >= t_sec - 0.02:
                    break
            if decoded >= max_decode:
                break

        if best_frame is not None and best_time is not None and abs(best_time - t_sec) <= tol:
            frames_out.append(best_frame.to_ndarray(format="rgb24"))

    return frames_out


def sample_video_frames_at_ms(
    video_path: str,
    timestamps_ms: list[float],
    max_tolerance_sec: float = 0.6,
) -> list[np.ndarray]:
    if not timestamps_ms:
        return []
    import av

    with av.open(video_path) as container:
        return _sample_frames_from_container(container, timestamps_ms, max_tolerance_sec=max_tolerance_sec)


@lru_cache(maxsize=32)
def _gaussian_edge_matrix(n: int, sigma_key: int) -> np.ndarray:
    sigma = sigma_key / 10000.0
    rad = max(1, int(round(sigma * 2.5)))
    xs = np.arange(-rad, rad + 1, dtype=np.float32)
    k = np.exp(-0.5 * (xs / sigma) ** 2)
    k /= np.sum(k)
    mat = np.zeros((n, n), dtype=np.float32)
    rows = np.arange(n, dtype=np.int32)
    for off, w in zip(range(-rad, rad + 1), k):
        cols = np.clip(rows + off, 0, n - 1)
        mat[rows, cols] += float(w)
    mat.setflags(write=False)
    return mat


def gaussian_blur_separable(img: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0.25:
        return img.astype(np.float32, copy=True)
    arr = img.astype(np.float32)
    h, w = arr.shape[:2]
    sigma_key = int(round(float(sigma) * 10000.0))
    mw = _gaussian_edge_matrix(w, sigma_key)
    mh = mw if h == w else _gaussian_edge_matrix(h, sigma_key)
    return (mh @ (arr @ mw.T)).astype(np.float32, copy=False)


def ncc(a: np.ndarray, b: np.ndarray) -> float:
    a0 = a.astype(np.float32) - float(np.mean(a))
    b0 = b.astype(np.float32) - float(np.mean(b))
    den = float(np.linalg.norm(a0) * np.linalg.norm(b0))
    return float(np.sum(a0 * b0) / den) if den > 1e-6 else 0.0


def rgb_to_ycbcr(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    f = rgb.astype(np.float32)
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    y = 0.299 * r + 0.587 * g + 0.114 * b
    cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b
    return y, cb, cr


def sample_bilinear(img: np.ndarray, xs: np.ndarray, ys: np.ndarray) -> np.ndarray:
    h, w = img.shape[:2]
    x0 = np.floor(xs).astype(np.int32)
    y0 = np.floor(ys).astype(np.int32)
    wx = (xs - x0).astype(np.float32)
    wy = (ys - y0).astype(np.float32)
    x1 = np.clip(x0 + 1, 0, w - 1)
    y1 = np.clip(y0 + 1, 0, h - 1)
    x0 = np.clip(x0, 0, w - 1)
    y0 = np.clip(y0, 0, h - 1)
    if img.ndim == 3:
        wx = wx[..., None]
        wy = wy[..., None]
    return (
        img[y0, x0] * (1.0 - wx) * (1.0 - wy)
        + img[y0, x1] * wx * (1.0 - wy)
        + img[y1, x0] * (1.0 - wx) * wy
        + img[y1, x1] * wx * wy
    )


def warp_canonical(
    rgb: np.ndarray,
    le: tuple[float, float],
    re: tuple[float, float],
    size: int = CANON_SIZE,
) -> np.ndarray:
    lx, ly = le
    rx, ry = re
    dx, dy = rx - lx, ry - ly
    iod = max(1e-3, float(np.hypot(dx, dy)))
    ux, uy = dx / iod, dy / iod
    vx, vy = -uy, ux
    mx, my = 0.5 * (lx + rx), 0.5 * (ly + ry)
    canon_iod = (CANON_RE[0] - CANON_LE[0]) * (size / float(CANON_SIZE))
    eye_y = CANON_LE[1] * (size / float(CANON_SIZE))
    scale = iod / canon_iod
    cy, cx = np.mgrid[0:size, 0:size].astype(np.float32)
    dx_c = (cx - 0.5 * size) * scale
    dy_c = (cy - eye_y) * scale
    src_x = mx + dx_c * ux + dy_c * vx
    src_y = my + dx_c * uy + dy_c * vy
    H, W = rgb.shape[:2]
    bx0 = max(0, int(np.floor(float(src_x.min()))) - 1)
    by0 = max(0, int(np.floor(float(src_y.min()))) - 1)
    bx1 = min(W, int(np.ceil(float(src_x.max()))) + 2)
    by1 = min(H, int(np.ceil(float(src_y.max()))) + 2)
    crop = rgb[by0:by1, bx0:bx1].astype(np.float32)
    if crop.size == 0:
        return np.zeros((size, size, 3), dtype=np.float32)
    return sample_bilinear(crop, src_x - bx0, src_y - by0)


def _nms_boxes(boxes: np.ndarray, scores: np.ndarray, iou_thr: float = 0.30) -> list[int]:
    if boxes.shape[0] == 0:
        return []
    x1 = boxes[:, 0]
    y1 = boxes[:, 1]
    x2 = boxes[:, 0] + boxes[:, 2]
    y2 = boxes[:, 1] + boxes[:, 3]
    areas = np.maximum(0.0, boxes[:, 2]) * np.maximum(0.0, boxes[:, 3])
    order = np.argsort(scores)[::-1]
    keep: list[int] = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(x1[i], x1[rest])
        yy1 = np.maximum(y1[i], y1[rest])
        xx2 = np.minimum(x2[i], x2[rest])
        yy2 = np.minimum(y2[i], y2[rest])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        iou = inter / np.maximum(areas[i] + areas[rest] - inter, 1e-6)
        order = rest[iou <= iou_thr]
    return keep


def is_anatomically_valid_landmarks(
    left_eye: tuple[float, float],
    right_eye: tuple[float, float],
    nose_tip: tuple[float, float],
    mouth_left: tuple[float, float],
    mouth_right: tuple[float, float],
    iod: float | None = None,
) -> bool:
    dx = right_eye[0] - left_eye[0]
    dy = right_eye[1] - left_eye[1]
    eye_dist = float(np.hypot(dx, dy)) if iod is None else float(iod)
    if eye_dist < 1e-3:
        return False
    ux, uy = dx / eye_dist, dy / eye_dist
    vx, vy = -uy, ux
    mid_x = 0.5 * (left_eye[0] + right_eye[0])
    mid_y = 0.5 * (left_eye[1] + right_eye[1])
    nose_v = ((nose_tip[0] - mid_x) * vx + (nose_tip[1] - mid_y) * vy) / eye_dist
    mouth_mx = 0.5 * (mouth_left[0] + mouth_right[0])
    mouth_my = 0.5 * (mouth_left[1] + mouth_right[1])
    mouth_v = ((mouth_mx - mid_x) * vx + (mouth_my - mid_y) * vy) / eye_dist
    mouth_w_ratio = float(np.hypot(mouth_right[0] - mouth_left[0], mouth_right[1] - mouth_left[1])) / eye_dist
    return (0.16 <= nose_v <= 0.98) and (0.62 <= mouth_v <= 1.58) and (0.36 <= mouth_w_ratio <= 1.48)


class YuNetOnnxDetector:
    """OpenCV Zoo YuNet (MIT) 纯 onnxruntime+numpy CPU 推理器，严格 SHA-256 校验，零联网，有界线程。"""

    def __init__(
        self,
        model_path: str | None = None,
        expected_sha256: str | None = None,
        threads: int = 2,
        score_threshold: float = 0.62,
        nms_threshold: float = 0.30,
    ):
        self.session = None
        self.input_name = "input"
        self.input_size = 640
        self.score_threshold = float(score_threshold)
        self.nms_threshold = float(nms_threshold)
        self.active = False
        self.status_note = "uninitialized"
        self.model_sha256 = ""

        if model_path is None:
            model_path, default_sha = resolve_default_yunet_path()
            if expected_sha256 is None:
                expected_sha256 = default_sha

        if not model_path:
            self.status_note = "missing_model"
            return
        if not expected_sha256:
            self.status_note = "rejected_missing_sha256"
            return
        if not Path(model_path).is_file():
            self.status_note = "missing_file"
            return
        if not verify_sha256(model_path, expected_sha256):
            self.status_note = "rejected_sha256_mismatch"
            return

        try:
            import onnxruntime as ort

            so = ort.SessionOptions()
            so.intra_op_num_threads = max(1, min(2, int(threads)))
            so.inter_op_num_threads = 1
            so.enable_mem_pattern = False
            self.session = ort.InferenceSession(model_path, sess_options=so, providers=["CPUExecutionProvider"])
            inp = self.session.get_inputs()[0]
            self.input_name = inp.name
            if len(inp.shape) == 4 and isinstance(inp.shape[2], int):
                self.input_size = int(inp.shape[2])
            self.output_names = [o.name for o in self.session.get_outputs()]
            self.active = True
            self.status_note = "active"
            self.model_sha256 = expected_sha256
        except Exception as exc:
            self.session = None
            self.active = False
            self.status_note = f"load_failed:{exc.__class__.__name__}"

        self._grids: dict[int, tuple[np.ndarray, np.ndarray]] = {}
        for s in (8, 16, 32):
            g = self.input_size // s
            gy, gx = np.mgrid[0:g, 0:g].astype(np.float32)
            self._grids[s] = (gx.ravel(), gy.ravel())

    def detect(self, rgb: np.ndarray, score_threshold: float | None = None) -> list[FaceDetection]:
        if not self.active or self.session is None:
            return []
        H, W, _ = rgb.shape
        S = self.input_size
        thr = self.score_threshold if score_threshold is None else float(score_threshold)

        scale = min(S / float(W), S / float(H))
        nw = max(1, int(round(W * scale)))
        nh = max(1, int(round(H * scale)))
        xs_i = np.clip(np.round(np.linspace(0.0, W - 1.0, nw)).astype(np.int32), 0, W - 1)
        ys_i = np.clip(np.round(np.linspace(0.0, H - 1.0, nh)).astype(np.int32), 0, H - 1)
        resized = rgb[ys_i[:, None], xs_i[None, :]]

        canvas = np.zeros((S, S, 3), dtype=np.float32)
        canvas[:nh, :nw, :] = resized[..., ::-1]
        blob = np.ascontiguousarray(canvas.transpose(2, 0, 1)[None, ...])
        outs = self.session.run(self.output_names, {self.input_name: blob})
        out_map = {name: arr[0] for name, arr in zip(self.output_names, outs)}

        all_boxes, all_kps, all_scores = [], [], []
        inv_scale = 1.0 / scale
        for s in (8, 16, 32):
            cls = np.clip(out_map[f"cls_{s}"][:, 0], 0.0, 1.0)
            obj = np.clip(out_map[f"obj_{s}"][:, 0], 0.0, 1.0)
            sc = np.sqrt(cls * obj)
            keep_idx = np.nonzero(sc >= thr)[0]
            if keep_idx.size == 0:
                continue
            gx_a, gy_a = self._grids[s]
            bbox = out_map[f"bbox_{s}"][keep_idx]
            kps = out_map[f"kps_{s}"][keep_idx]
            ax, ay = gx_a[keep_idx], gy_a[keep_idx]

            cx = (ax + bbox[:, 0]) * s
            cy = (ay + bbox[:, 1]) * s
            bw = np.exp(np.clip(bbox[:, 2], -10.0, 10.0)) * s
            bh = np.exp(np.clip(bbox[:, 3], -10.0, 10.0)) * s
            bx = (cx - 0.5 * bw) * inv_scale
            by = (cy - 0.5 * bh) * inv_scale
            bw *= inv_scale
            bh *= inv_scale

            kp_xy = np.empty((keep_idx.size, 10), dtype=np.float32)
            for k in range(5):
                kp_xy[:, 2 * k] = (ax + kps[:, 2 * k]) * s * inv_scale
                kp_xy[:, 2 * k + 1] = (ay + kps[:, 2 * k + 1]) * s * inv_scale

            all_boxes.append(np.stack([bx, by, bw, bh], axis=1))
            all_kps.append(kp_xy)
            all_scores.append(sc[keep_idx])

        if not all_boxes:
            return []

        boxes = np.concatenate(all_boxes, axis=0)
        kps_all = np.concatenate(all_kps, axis=0)
        scores = np.concatenate(all_scores, axis=0)
        kept = _nms_boxes(boxes, scores, iou_thr=self.nms_threshold)

        dets: list[FaceDetection] = []
        for idx in kept:
            bx, by, bw, bh = [float(v) for v in boxes[idx]]
            kp = kps_all[idx]
            e0, e1 = (float(kp[0]), float(kp[1])), (float(kp[2]), float(kp[3]))
            le, re = (e0, e1) if e0[0] <= e1[0] else (e1, e0)
            nose = (float(kp[4]), float(kp[5]))
            m0, m1 = (float(kp[6]), float(kp[7])), (float(kp[8]), float(kp[9]))
            ml, mr = (m0, m1) if m0[0] <= m1[0] else (m1, m0)
            iod = float(np.hypot(re[0] - le[0], re[1] - le[1]))
            if iod < 14.0 or bw < 28.0 or bh < 28.0:
                continue
            if not is_anatomically_valid_landmarks(le, re, nose, ml, mr, iod=iod):
                continue
            roll = float(np.degrees(np.arctan2(re[1] - le[1], re[0] - le[0])))
            ux = (re[0] - le[0]) / max(iod, 1e-3)
            uy = (re[1] - le[1]) / max(iod, 1e-3)
            mid_x, mid_y = 0.5 * (le[0] + re[0]), 0.5 * (le[1] + re[1])
            nose_lat = ((nose[0] - mid_x) * ux + (nose[1] - mid_y) * uy) / max(iod, 1e-3)
            dets.append(
                FaceDetection(
                    box=(bx, by, bw, bh),
                    left_eye=le,
                    right_eye=re,
                    nose_tip=nose,
                    mouth_left=ml,
                    mouth_right=mr,
                    iod=iod,
                    roll_deg=roll,
                    yaw_ratio=abs(float(nose_lat)) * 2.0,
                    score=float(scores[idx]),
                    backend="yunet_onnx",
                )
            )
        dets.sort(key=lambda d: d.score, reverse=True)
        return dets


def _has_deep_zone_separate_person_boundary(
    rgb: np.ndarray,
    d0: FaceDetection,
    d: FaceDetection,
    d0_mx: float,
    d0_my: float,
    d_mx: float,
    d_my: float,
) -> bool:
    H, W = rgb.shape[:2]
    if H < 16 or W < 16:
        return False
    arr = rgb.astype(np.float32)
    d0_chin = max(d0.box[1] + d0.box[3], d0_my + 2.35 * d0.iod)
    d_top = min(d.box[1], d_my - 0.5 * d.iod)
    y_lo = max(2, int(np.ceil(d0_chin)))
    y_hi = min(H - 2, int(np.floor(d_top)))

    if y_hi - y_lo >= 4:
        vdiff = np.mean(np.abs(arr[y_lo + 1:y_hi + 1] - arr[y_lo - 1:y_hi - 1]), axis=2)
        full_fracs = np.mean(vdiff >= 22.0, axis=1)
        tx0 = max(0, int(round(d0_mx - 0.9 * d0.iod)))
        tx1 = min(W, int(round(d0_mx + 0.9 * d0.iod)))
        if tx1 > tx0:
            torso_fracs = np.mean(vdiff[:, tx0:tx1] >= 18.0, axis=1)
            if bool(np.any((full_fracs >= 0.60) & (torso_fracs >= 0.55))):
                return True

        pip_y0 = max(y_lo, int(np.floor(d_top - 3.8 * d.iod)))
        pip_y1 = min(H - 2, int(np.ceil(d_top + 2.0)))
        min_pip_w = int(round(max(1.8 * d0.iod, 4.5 * d.iod)))
        if pip_y1 - pip_y0 >= 2 and min_pip_w >= 24:
            pip_vdiff = np.mean(np.abs(arr[pip_y0 + 1:pip_y1 + 1] - arr[pip_y0 - 1:pip_y1 - 1]), axis=2)
            cx_i = int(np.clip(round(d_mx), 0, W - 1))
            side_y1 = min(H - 1, int(round(d_my + 1.4 * d0.iod)))
            for r_idx in range(pip_vdiff.shape[0]):
                row_edge = pip_vdiff[r_idx] >= 20.0
                if not bool(row_edge[cx_i]):
                    lo_c, hi_c = max(0, cx_i - 2), min(W, cx_i + 3)
                    if not bool(np.any(row_edge[lo_c:hi_c])):
                        continue
                xl = cx_i
                gap = 0
                while xl > 0:
                    if row_edge[xl - 1]:
                        xl -= 1
                        gap = 0
                    elif gap < 2:
                        xl -= 1
                        gap += 1
                    else:
                        break
                while xl < cx_i and not row_edge[xl]:
                    xl += 1
                xr = cx_i
                gap = 0
                while xr < W - 1:
                    if row_edge[xr + 1]:
                        xr += 1
                        gap = 0
                    elif gap < 2:
                        xr += 1
                        gap += 1
                    else:
                        break
                while xr > cx_i and not row_edge[xr]:
                    xr -= 1
                run_w = xr - xl + 1
                if run_w < min_pip_w:
                    continue
                if xl >= int(d_mx - 0.65 * d0.iod) or xr <= int(d_mx + 0.65 * d0.iod):
                    continue
                top_y = pip_y0 + r_idx
                vert_h = side_y1 - (top_y + 2)
                if vert_h < max(8, int(round(1.5 * d.iod))):
                    continue

                def _has_vert_edge(x_col: int) -> bool:
                    if W < 4:
                        return False
                    x0 = max(2, min(W - 1, int(x_col) - 1))
                    x1 = min(W, x0 + 5)
                    if x1 <= x0:
                        return False
                    band = np.abs(arr[top_y + 2:side_y1, x0:x1] - arr[top_y + 2:side_y1, x0 - 2:x1 - 2])
                    hgrad = np.max(np.mean(band, axis=2), axis=1)
                    return float(np.mean(hgrad >= 20.0)) >= 0.60

                left_touches_edge = xl <= 2
                right_touches_edge = xr >= W - 3
                if not left_touches_edge and not right_touches_edge:
                    if _has_vert_edge(xl) and _has_vert_edge(xr):
                        return True
                elif left_touches_edge ^ right_touches_edge:
                    inner_edge_ok = _has_vert_edge(xr) if left_touches_edge else _has_vert_edge(xl)
                    if inner_edge_ok:
                        above_y0 = max(0, top_y - max(6, int(round(0.45 * d0.iod))))
                        above_y1 = max(above_y0 + 1, top_y - 1)
                        win_x0 = int(np.clip(xl + 2, 0, W))
                        win_x1 = int(np.clip(xr - 2, 0, W))
                        bg_parts = []
                        bx_l1 = int(np.clip(round(d_mx - 1.3 * d.iod), win_x0, win_x1))
                        bx_r0 = int(np.clip(round(d_mx + 1.3 * d.iod), win_x0, win_x1))
                        if bx_l1 > win_x0:
                            bg_parts.append(arr[top_y + 2:side_y1, win_x0:bx_l1].reshape(-1, 3))
                        if win_x1 > bx_r0:
                            bg_parts.append(arr[top_y + 2:side_y1, bx_r0:win_x1].reshape(-1, 3))
                        if bg_parts and win_x1 > win_x0 and above_y1 > above_y0:
                            above_med = np.median(arr[above_y0:above_y1, win_x0:win_x1].reshape(-1, 3), axis=0)
                            win_med = np.median(np.concatenate(bg_parts, axis=0), axis=0)
                            if float(np.mean(np.abs(above_med - win_med))) >= 24.0:
                                return True

    if d.score >= 0.88:
        uy0 = int(np.clip(round(d0_my + 2.4 * d0.iod), 0, H))
        uy1 = int(np.clip(round(d0_my + 4.2 * d0.iod), 0, H))
        ux_l0 = int(np.clip(round(d0_mx - 1.45 * d0.iod), 0, W))
        ux_l1 = int(np.clip(round(d0_mx - 0.75 * d0.iod), 0, W))
        ux_r0 = int(np.clip(round(d0_mx + 0.75 * d0.iod), 0, W))
        ux_r1 = int(np.clip(round(d0_mx + 1.45 * d0.iod), 0, W))
        up_parts = []
        if uy1 > uy0:
            if ux_l1 > ux_l0:
                up_parts.append(arr[uy0:uy1, ux_l0:ux_l1].reshape(-1, 3))
            if ux_r1 > ux_r0:
                up_parts.append(arr[uy0:uy1, ux_r0:ux_r1].reshape(-1, 3))

        ly0 = int(np.clip(round(d_my - 0.8 * d.iod), 0, H))
        ly1 = int(np.clip(round(d_my + 1.2 * d.iod), 0, H))
        lx_l0 = int(np.clip(round(d_mx - 1.45 * d0.iod), 0, W))
        lx_l1 = int(np.clip(round(d_mx - 0.75 * d0.iod), 0, W))
        lx_r0 = int(np.clip(round(d_mx + 0.75 * d0.iod), 0, W))
        lx_r1 = int(np.clip(round(d_mx + 1.45 * d0.iod), 0, W))
        if up_parts and ly1 > ly0 and lx_l1 > lx_l0 and lx_r1 > lx_r0:
            up_med = np.median(np.concatenate(up_parts, axis=0), axis=0)
            left_out = arr[ly0:ly1, lx_l0:lx_l1].reshape(-1, 3)
            right_out = arr[ly0:ly1, lx_r0:lx_r1].reshape(-1, 3)
            left_l1 = float(np.mean(np.abs(up_med - np.median(left_out, axis=0))))
            right_l1 = float(np.mean(np.abs(up_med - np.median(right_out, axis=0))))
            if min(left_l1, right_l1) >= 38.0:
                ix_l0 = int(np.clip(round(d_mx - 2.2 * d.iod), 0, W))
                ix_l1 = int(np.clip(round(d_mx - 1.3 * d.iod), 0, W))
                ix_r0 = int(np.clip(round(d_mx + 1.3 * d.iod), 0, W))
                ix_r1 = int(np.clip(round(d_mx + 2.2 * d.iod), 0, W))
                in_parts = []
                if ix_l1 > ix_l0:
                    in_parts.append(arr[ly0:ly1, ix_l0:ix_l1].reshape(-1, 3))
                if ix_r1 > ix_r0:
                    in_parts.append(arr[ly0:ly1, ix_r0:ix_r1].reshape(-1, 3))
                if not in_parts:
                    return True
                in_med = np.median(np.concatenate(in_parts, axis=0), axis=0)
                out_med = np.median(np.concatenate([left_out, right_out], axis=0), axis=0)
                if float(np.mean(np.abs(in_med - out_med))) < 24.0:
                    return True

    return False


def filter_inanimate_false_positive_detections(rgb: np.ndarray, dets: list[FaceDetection]) -> list[FaceDetection]:
    if len(dets) <= 1:
        return list(dets)
    ordered = sorted(dets, key=lambda d: d.score, reverse=True)
    d0 = ordered[0]
    if d0.score < 0.85 or d0.iod < 20.0:
        return ordered

    d0_mx = 0.5 * (d0.left_eye[0] + d0.right_eye[0])
    d0_my = 0.5 * (d0.left_eye[1] + d0.right_eye[1])
    d0_skin_ref: tuple[float, float] | None = None
    kept: list[FaceDetection] = [d0]
    for d in ordered[1:]:
        d_mx = 0.5 * (d.left_eye[0] + d.right_eye[0])
        d_my = 0.5 * (d.left_eye[1] + d.right_eye[1])
        dy_from_d0 = d_my - d0_my
        if (
            d0.iod >= 36.0
            and abs(d_mx - d0_mx) <= 1.05 * d0.iod
            and (1.80 * d0.iod <= dy_from_d0 <= 8.8 * d0.iod)
            and d.iod <= 0.35 * d0.iod
        ):
            if dy_from_d0 > 5.2 * d0.iod and _has_deep_zone_separate_person_boundary(rgb, d0, d, d0_mx, d0_my, d_mx, d_my):
                kept.append(d)
                continue
            continue
        if d.score >= 0.72 or d.iod >= 0.80 * d0.iod:
            kept.append(d)
            continue
        if float(np.hypot(d_mx - d0_mx, d_my - d0_my)) <= 2.2 * d0.iod:
            kept.append(d)
            continue
        if d0_skin_ref is None:
            can0 = warp_canonical(rgb, d0.left_eye, d0.right_eye, size=64)
            cheek0 = np.concatenate([can0[32:44, 10:22].reshape(-1, 3), can0[32:44, 42:54].reshape(-1, 3)], axis=0)
            _, cb0, cr0 = rgb_to_ycbcr(cheek0)
            d0_skin_ref = (float(np.mean(cb0)), float(np.mean(cr0)))
        d0_cb, d0_cr = d0_skin_ref
        can = warp_canonical(rgb, d.left_eye, d.right_eye, size=64)
        cheek = np.concatenate([can[32:44, 10:22].reshape(-1, 3), can[32:44, 42:54].reshape(-1, 3)], axis=0)
        _, cb, cr = rgb_to_ycbcr(cheek)
        mean_cb = float(np.mean(cb))
        mean_cr = float(np.mean(cr))
        cr_max = min(176.0, max(159.5, d0_cr + 12.0))
        cr_cb_max = min(72.0, max(55.5, (d0_cr - d0_cb) + 20.0))
        if (96.0 <= mean_cb <= 136.0) and (130.0 <= mean_cr <= cr_max) and ((mean_cr - mean_cb) <= cr_cb_max):
            kept.append(d)
    return kept


def load_reference_rgb_frame(ref_path: str) -> np.ndarray | None:
    p = Path(ref_path)
    img_exts = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
    if p.is_file() and p.suffix.lower() in img_exts:
        try:
            from PIL import Image

            with Image.open(p) as im:
                return np.asarray(im.convert("RGB"), dtype=np.uint8)
        except Exception:
            pass
    try:
        frames = sample_video_frames_at_ms(ref_path, [0.0], max_tolerance_sec=1.0)
        if frames:
            return frames[0]
    except Exception:
        pass
    try:
        for _, rgb in iter_video_frames(ref_path, max_frames=1):
            return rgb
    except Exception:
        pass
    if p.is_file():
        try:
            from PIL import Image

            with Image.open(p) as im:
                return np.asarray(im.convert("RGB"), dtype=np.uint8)
        except Exception:
            pass
    return None


def extract_chest_roi_48(
    rgb: np.ndarray,
    eye_mid_x: float,
    eye_mid_y: float,
    iod: float,
    *,
    y_start_iod: float = 4.5,
    y_end_iod: float = 8.3,
    x_half_iod: float = 1.25,
) -> tuple[np.ndarray, np.ndarray, float, np.ndarray]:
    h = int(rgb.shape[0])
    ideal_y0 = float(eye_mid_y) + float(y_start_iod) * float(iod)
    ideal_y1 = float(eye_mid_y) + float(y_end_iod) * float(iod)
    ideal_h = max(ideal_y1 - ideal_y0, 1e-6)
    actual_y0 = max(0.0, ideal_y0)
    actual_y1 = min(float(h), ideal_y1)
    visible_ratio = float(np.clip(max(0.0, actual_y1 - actual_y0) / ideal_h, 0.0, 1.0))

    ys = np.linspace(ideal_y0, ideal_y1, 48, dtype=np.float32)
    valid_rows = (ys >= 0.0) & (ys <= float(max(h - 1, 0)))
    xs = np.linspace(float(eye_mid_x) - float(x_half_iod) * float(iod), float(eye_mid_x) + float(x_half_iod) * float(iod), 48, dtype=np.float32)
    gx, gy = np.meshgrid(xs, np.clip(ys, 0.0, float(max(h - 1, 0))))
    patch_rgb = sample_bilinear(rgb.astype(np.float32), gx, gy).astype(np.float32)
    patch_gray = (0.299 * patch_rgb[..., 0] + 0.587 * patch_rgb[..., 1] + 0.114 * patch_rgb[..., 2]).astype(np.float32)
    return patch_rgb, patch_gray, visible_ratio, valid_rows


def compare_chest_roi_48(
    t_rgb: np.ndarray,
    t_gray: np.ndarray,
    t_valid: np.ndarray,
    r_rgb: np.ndarray,
    r_gray: np.ndarray,
    r_valid: np.ndarray,
    *,
    allow_shift: bool = False,
) -> tuple[float | None, float | None]:
    H, W = t_gray.shape[:2]
    if not allow_shift:
        row_ok = t_valid & r_valid
        if int(np.sum(row_ok)) < 8:
            return None, None
        return float(ncc(t_gray[row_ok], r_gray[row_ok])), float(np.mean(np.abs(t_rgb[row_ok] - r_rgb[row_ok])))

    best_ncc = -2.0
    best_shift = (0, 0)
    found = False
    for dy in range(-5, 6):
        ty0, ty1 = max(0, dy), min(H, H + dy)
        ry0, ry1 = max(0, -dy), min(H, H - dy)
        row_ok = t_valid[ty0:ty1] & r_valid[ry0:ry1]
        if int(np.sum(row_ok)) < 8:
            continue
        for dx in range(-4, 5):
            tx0, tx1 = max(0, dx), min(W, W + dx)
            rx0, rx1 = max(0, -dx), min(W, W - dx)
            c = ncc(t_gray[ty0:ty1, tx0:tx1][row_ok], r_gray[ry0:ry1, rx0:rx1][row_ok])
            if not found or c > best_ncc:
                best_ncc = c
                best_shift = (dx, dy)
                found = True

    if not found:
        return None, None

    dx, dy = best_shift
    ty0, ty1 = max(0, dy), min(H, H + dy)
    ry0, ry1 = max(0, -dy), min(H, H - dy)
    tx0, tx1 = max(0, dx), min(W, W + dx)
    rx0, rx1 = max(0, -dx), min(W, W - dx)
    row_ok = t_valid[ty0:ty1] & r_valid[ry0:ry1]
    t_al_g = t_gray[ty0:ty1, tx0:tx1]
    r_al_g = r_gray[ry0:ry1, rx0:rx1]
    t_al_rgb = t_rgb[ty0:ty1, tx0:tx1]
    r_al_rgb = r_rgb[ry0:ry1, rx0:rx1]
    worst_ncc = float(ncc(t_al_g[row_ok], r_al_g[row_ok]))
    worst_l1 = float(np.mean(np.abs(t_al_rgb[row_ok] - r_al_rgb[row_ok])))

    for sr0, sr1, sc0, sc1 in ((12, 48, 8, 40), (8, 44, 0, 32), (8, 44, 16, 48)):
        ir0, ir1 = max(ry0, sr0), min(ry1, sr1)
        ic0, ic1 = max(rx0, sc0), min(rx1, sc1)
        if ir1 - ir0 < 12 or ic1 - ic0 < 16:
            continue
        lr0, lr1 = ir0 - ry0, ir1 - ry0
        lc0, lc1 = ic0 - rx0, ic1 - rx0
        sub_ok = row_ok[lr0:lr1]
        if int(np.sum(sub_ok)) < 10:
            continue
        rg_sub = r_al_g[lr0:lr1, lc0:lc1][sub_ok]
        tg_sub = t_al_g[lr0:lr1, lc0:lc1][sub_ok]
        if max(float(np.std(rg_sub)), float(np.std(tg_sub))) < 12.0:
            continue
        tr_sub = t_al_rgb[lr0:lr1, lc0:lc1][sub_ok]
        rr_sub = r_al_rgb[lr0:lr1, lc0:lc1][sub_ok]
        sncc = float(ncc(tg_sub, rg_sub))
        sl1 = float(np.mean(np.abs(tr_sub - rr_sub)))
        if sncc < worst_ncc:
            worst_ncc = sncc
        if sl1 > worst_l1:
            worst_l1 = sl1

    return worst_ncc, worst_l1


def _refine_upper_face_translation(
    rgb: np.ndarray,
    ref_upper_y: np.ndarray,
    init_le: tuple[float, float],
    init_re: tuple[float, float],
    search_px: float = 1.0,
) -> tuple[tuple[float, float], tuple[float, float], float]:
    y0_roi = 8 if ref_upper_y.shape[0] == 30 else 12
    y1_roi = y0_roi + int(ref_upper_y.shape[0])

    def eval_pose(le: tuple[float, float], re: tuple[float, float]) -> float:
        canon = warp_canonical(rgb, le, re, size=64)
        cy = 0.299 * canon[..., 0] + 0.587 * canon[..., 1] + 0.114 * canon[..., 2]
        return ncc(cy[y0_roi:y1_roi, 10:54], ref_upper_y)

    le = np.array(init_le, dtype=np.float64)
    re = np.array(init_re, dtype=np.float64)
    best_sc = eval_pose((le[0], le[1]), (re[0], re[1]))
    if search_px > 1e-3:
        for step_t in (search_px * 0.55, min(0.65, search_px * 0.35)):
            if step_t <= 1e-3:
                continue
            for axis in (0, 1):
                for sgn in (-1.0, 1.0):
                    d = np.zeros(2, dtype=np.float64)
                    d[axis] = sgn * step_t
                    sc = eval_pose((le[0] + d[0], le[1] + d[1]), (re[0] + d[0], re[1] + d[1]))
                    if sc > best_sc + 0.002:
                        best_sc = sc
                        le, re = le + d, re + d
    return (float(le[0]), float(le[1])), (float(re[0]), float(re[1])), float(best_sc)


def upper_face_structural_ncc(cand_upper_y: np.ndarray, ref_upper_y: np.ndarray) -> float:
    a = cand_upper_y.astype(np.float32)
    b = ref_upper_y.astype(np.float32)
    if a.shape != b.shape or a.shape[0] < 6 or a.shape[1] < 6:
        return 0.0
    hp_a = a - gaussian_blur_separable(a, 2.2)
    hp_b = b - gaussian_blur_separable(b, 2.2)
    lcn_a = hp_a / np.sqrt(gaussian_blur_separable(hp_a * hp_a, 3.0) + 25.0)
    lcn_b = hp_b / np.sqrt(gaussian_blur_separable(hp_b * hp_b, 3.0) + 25.0)
    lcn_sim = ncc(lcn_a, lcn_b)
    sa = gaussian_blur_separable(a, 0.7)
    sb = gaussian_blur_separable(b, 0.7)
    gxa = sa[1:-1, 2:] - sa[1:-1, :-2]
    gya = sa[2:, 1:-1] - sa[:-2, 1:-1]
    gxb = sb[1:-1, 2:] - sb[1:-1, :-2]
    gyb = sb[2:, 1:-1] - sb[:-2, 1:-1]
    grad_sim = ncc(np.concatenate([gxa.ravel(), gya.ravel()]), np.concatenate([gxb.ravel(), gyb.ravel()]))
    return float(0.5 * lcn_sim + 0.5 * grad_sim)


def extract_reference_framing_features(ref_path: str, detector: YuNetOnnxDetector) -> dict[str, Any] | None:
    ref_rgb = load_reference_rgb_frame(ref_path)
    if ref_rgb is None:
        return None
    ref_ds = filter_inanimate_false_positive_detections(ref_rgb, detector.detect(ref_rgb))
    if len(ref_ds) != 1:
        return None
    r0 = ref_ds[0]
    if r0.iod < 18.0 or abs(r0.roll_deg) > 25.0 or r0.yaw_ratio > 0.45:
        return None
    ref_can64 = warp_canonical(ref_rgb, r0.left_eye, r0.right_eye, size=64)
    ref_upper_y = (
        0.299 * ref_can64[8:38, 10:54, 0]
        + 0.587 * ref_can64[8:38, 10:54, 1]
        + 0.114 * ref_can64[8:38, 10:54, 2]
    ).astype(np.float32)
    ref_cheek = np.mean(
        np.concatenate([ref_can64[32:44, 10:22].reshape(-1, 3), ref_can64[32:44, 42:54].reshape(-1, 3)], axis=0),
        axis=0,
    ).astype(np.float32)
    ref_emx = 0.5 * (float(r0.left_eye[0]) + float(r0.right_eye[0]))
    ref_emy = 0.5 * (float(r0.left_eye[1]) + float(r0.right_eye[1]))
    up_rgb, up_gray, up_vis, up_valid = extract_chest_roi_48(ref_rgb, ref_emx, ref_emy, float(r0.iod), y_start_iod=1.8, y_end_iod=4.5)
    bg_rgb, bg_gray, bg_vis, bg_valid = extract_chest_roi_48(ref_rgb, ref_emx, ref_emy, float(r0.iod), y_start_iod=4.5, y_end_iod=8.3)
    return {
        "upper_y": ref_upper_y,
        "cheek_rgb": ref_cheek,
        "upper_chest_rgb": up_rgb,
        "upper_chest_gray": up_gray,
        "upper_chest_vis": up_vis,
        "upper_chest_valid": up_valid,
        "badge_rgb": bg_rgb,
        "badge_gray": bg_gray,
        "badge_vis": bg_vis,
        "badge_valid": bg_valid,
    }


def probe_framing_at_ms(
    *,
    target_video: str,
    probe_ms: float,
    reference_image: str | None = None,
    yunet_onnx_path: str | None = None,
    yunet_sha256: str | None = None,
    threads: int = 2,
) -> dict[str, Any]:
    def _fail(code: str) -> dict[str, Any]:
        return {
            "probe_framing": True,
            "has_single_frontal_face": False,
            "iod": None,
            "mouth_y": None,
            "frame_height": None,
            "reason_code": code,
        }

    detector = YuNetOnnxDetector(model_path=yunet_onnx_path, expected_sha256=yunet_sha256, threads=max(1, min(2, int(threads))))
    if not detector.active:
        return _fail("DETECTOR_UNAVAILABLE")

    try:
        frames = sample_video_frames_at_ms(target_video, [max(0.0, float(probe_ms))], max_tolerance_sec=0.6)
    except Exception:
        frames = []
    if not frames:
        return _fail("UNREADABLE")

    rgb = frames[0]
    ds = filter_inanimate_false_positive_detections(rgb, detector.detect(rgb))
    if len(ds) == 0:
        return _fail("NO_FACE")
    if len(ds) >= 2:
        return _fail("MULTI_FACE")

    d0 = ds[0]
    if d0.iod < 18.0 or abs(d0.roll_deg) > 25.0 or d0.yaw_ratio > 0.45:
        return _fail("POSE_OUT_OF_RANGE")

    frame_h, frame_w = int(rgb.shape[0]), int(rgb.shape[1])
    eye_mid_x = 0.5 * (float(d0.left_eye[0]) + float(d0.right_eye[0]))
    eye_mid_y = 0.5 * (float(d0.left_eye[1]) + float(d0.right_eye[1]))
    mouth_y = 0.5 * (float(d0.mouth_left[1]) + float(d0.mouth_right[1]))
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
        ref_feat = extract_reference_framing_features(reference_image, detector)
        if ref_feat is not None:
            can64 = warp_canonical(rgb, d0.left_eye, d0.right_eye, size=64)
            init_le_64 = (CANON_LE[0] / 3.0, CANON_LE[1] / 3.0)
            init_re_64 = (CANON_RE[0] / 3.0, CANON_RE[1] / 3.0)
            r_le, r_re, _ = _refine_upper_face_translation(can64, ref_feat["upper_y"], init_le_64, init_re_64, search_px=1.0)
            aligned64 = warp_canonical(can64, r_le, r_re, size=64)
            aligned_y = (
                0.299 * aligned64[8:38, 10:54, 0]
                + 0.587 * aligned64[8:38, 10:54, 1]
                + 0.114 * aligned64[8:38, 10:54, 2]
            ).astype(np.float32)
            struct_ncc = upper_face_structural_ncc(aligned_y, ref_feat["upper_y"])
            cand_cheek = np.mean(
                np.concatenate([aligned64[32:44, 10:22].reshape(-1, 3), aligned64[32:44, 42:54].reshape(-1, 3)], axis=0),
                axis=0,
            ).astype(np.float32)
            c_n = cand_cheek / max(float(np.mean(cand_cheek)), 10.0)
            r_n = ref_feat["cheek_rgb"] / max(float(np.mean(ref_feat["cheek_rgb"])), 10.0)
            chroma_delta = float(np.mean(np.abs(c_n - r_n)) * 255.0)

            t_up_rgb, t_up_gray, t_up_vis, t_up_valid = extract_chest_roi_48(rgb, eye_mid_x, eye_mid_y, float(d0.iod), y_start_iod=1.8, y_end_iod=4.5)
            t_bg_rgb, t_bg_gray, t_bg_vis, t_bg_valid = extract_chest_roi_48(rgb, eye_mid_x, eye_mid_y, float(d0.iod), y_start_iod=4.5, y_end_iod=8.3)
            upper_ncc, upper_l1 = (None, None)
            if t_up_vis >= 0.25 and ref_feat["upper_chest_vis"] >= 0.25:
                upper_ncc, upper_l1 = compare_chest_roi_48(
                    t_up_rgb, t_up_gray, t_up_valid,
                    ref_feat["upper_chest_rgb"], ref_feat["upper_chest_gray"], ref_feat["upper_chest_valid"],
                    allow_shift=False,
                )
            badge_ncc, badge_l1 = (None, None)
            if t_bg_vis >= 0.25 and ref_feat["badge_vis"] >= 0.25:
                badge_ncc, badge_l1 = compare_chest_roi_48(
                    t_bg_rgb, t_bg_gray, t_bg_valid,
                    ref_feat["badge_rgb"], ref_feat["badge_gray"], ref_feat["badge_valid"],
                    allow_shift=True,
                )

            res["ref_match_checked"] = True
            res["ref_upper_face_ncc"] = round(float(struct_ncc), 4)
            res["ref_upper_face_chroma_dist"] = round(float(chroma_delta), 2)
            res["ref_badge_zone_visible_ratio"] = round(float(t_bg_vis), 4)
            if badge_ncc is not None and badge_l1 is not None:
                res["ref_badge_zone_ncc"] = round(float(badge_ncc), 4)
                res["ref_badge_zone_chroma_l1"] = round(float(badge_l1), 2)
            ncc_vals = [v for v in (upper_ncc, badge_ncc) if v is not None]
            l1_vals = [v for v in (upper_l1, badge_l1) if v is not None]
            if ncc_vals:
                res["ref_chest_ncc"] = round(float(min(ncc_vals)), 4)
            if l1_vals:
                res["ref_chest_chroma_l1"] = round(float(max(l1_vals)), 2)

    return res


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Frame 单帧正脸构图几何与参考形象一致性探针")
    ap.add_argument("--probe-framing-ms", type=float, required=True)
    ap.add_argument("--target-video", required=True)
    ap.add_argument("--reference-image", default=None)
    ap.add_argument("--yunet-onnx", default=None)
    ap.add_argument("--yunet-sha256", default=None)
    ap.add_argument("--threads", type=int, default=int(os.environ.get("FRAME_ASR_THREADS") or 2))
    args = ap.parse_args(argv)
    res = probe_framing_at_ms(
        target_video=args.target_video,
        probe_ms=args.probe_framing_ms,
        reference_image=args.reference_image,
        yunet_onnx_path=args.yunet_onnx,
        yunet_sha256=args.yunet_sha256,
        threads=args.threads,
    )
    print(json.dumps(res, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
