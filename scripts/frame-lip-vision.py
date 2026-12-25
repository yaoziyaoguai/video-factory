"""基于已校验 YuNet MIT ONNX（onnxruntime+numpy）的流式低内存人脸/五点地标追踪、口部自标定、遮挡与多人门禁及 2D 光照平面无缝融合。"""
from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterator

import numpy as np

CANON_SIZE = 192
CANON_LE = (64.0, 68.0)
CANON_RE = (128.0, 68.0)
CANON_IOD = 64.0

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


@dataclass
class FrameTrack:
    frame_idx: int
    status: str  # "tracked" | "no_face" | "multi_face" | "pose_out_of_range" | "occluded" | "identity_mismatch"
    face_count: int
    left_eye: tuple[float, float] | None = None
    right_eye: tuple[float, float] | None = None
    nose_tip: tuple[float, float] | None = None
    mouth_left: tuple[float, float] | None = None
    mouth_right: tuple[float, float] | None = None
    iod: float = 0.0
    roll_deg: float = 0.0
    yaw_proxy: float = 0.0
    upper_ncc: float = 0.0
    occlusion_score: float = 0.0
    confidence: float = 0.0
    weight: float = 0.0


def verify_sha256(file_path: str | Path, expected_sha256: str) -> bool:
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().lower() == expected_sha256.strip().lower()


def resolve_default_yunet_path() -> tuple[str | None, str]:
    env_p = os.environ.get("FRAME_LIP_FACE_ONNX", "").strip()
    env_sha = os.environ.get("FRAME_LIP_FACE_ONNX_SHA256", "").strip()
    if env_p:
        return env_p, env_sha or YUNET_SHA256
    bundled = Path(__file__).resolve().parent / "frame-lip-models" / YUNET_FILENAME
    if bundled.is_file():
        return str(bundled), YUNET_SHA256
    return None, YUNET_SHA256


def probe_video_stream_meta(video_path: str) -> tuple[float, int, int, int]:
    """轻量读取视频流 fps、宽高与估算帧数，不把全片像素载入内存。"""
    import av
    with av.open(video_path) as container:
        stream = container.streams.video[0]
        fps = float(stream.average_rate or stream.base_rate or 24)
        w = int(stream.width)
        h = int(stream.height)
        est_frames = int(stream.frames or 0)
        if est_frames <= 0 and stream.duration and stream.time_base:
            est_frames = int(round(float(stream.duration * stream.time_base) * fps))
    return fps, w, h, est_frames


def iter_video_frames(
    video_path: str,
    start_frame: int = 0,
    max_frames: int | None = None,
) -> Iterator[tuple[int, np.ndarray]]:
    """单帧流式解码（强制单线程解码压低参考帧缓冲内存），精确跳过 start_frame 前帧（不转 ndarray），绝不将整段常驻内存。"""
    s0 = max(0, int(start_frame))
    yielded = 0
    import av
    with av.open(video_path) as container:
        stream = container.streams.video[0]
        try:
            stream.thread_count = 1
        except Exception:
            pass
        for raw_idx, frame in enumerate(container.decode(video=0)):
            if raw_idx < s0:
                continue
            if max_frames is not None and yielded >= max_frames:
                break
            yield yielded, frame.to_ndarray(format="rgb24")
            yielded += 1


def _sample_frames_from_container(
    container: Any,
    timestamps_ms: list[float],
    window_start_ms: float | None = None,
    window_end_ms: float | None = None,
    max_tolerance_sec: float = 0.6,
) -> list[np.ndarray]:
    """
    从已打开的 PyAV 兼容容器按时刻流式抽帧（零回退第 0 帧兜底）：
      - 升序时间戳若同 GOP 近距则顺向续解避免重复重解，单次追帧上限 >= max(600, round(fps * 12))；
      - 仅当解码帧时间戳落在 target ± max_tolerance_sec 且（如给窗口）落在 [window_start - 0.25s, window_end + 0.25s] 内才采纳，否则丢弃。
    """
    if not timestamps_ms or not container.streams.video:
        return []
    stream = container.streams.video[0]
    try:
        stream.thread_count = 1
    except Exception:
        pass

    tb = float(stream.time_base) if stream.time_base else 0.0
    fps = float(stream.average_rate or stream.base_rate or 24.0)
    fps = max(fps, 1.0)
    max_decode = max(600, int(round(fps * 12.0)))

    start_pts = int(stream.start_time) if stream.start_time is not None else 0
    start_sec = start_pts * tb if tb > 0.0 else 0.0
    dur_sec = 0.0
    if stream.duration and tb > 0.0:
        dur_sec = float(stream.duration) * tb
    elif container.duration:
        dur_sec = float(container.duration) / 1_000_000.0

    tol = max(0.0, float(max_tolerance_sec))
    win_lo = (float(window_start_ms) / 1000.0 - 0.25) if window_start_ms is not None else None
    win_hi = (float(window_end_ms) / 1000.0 + 0.25) if window_end_ms is not None else None

    def _frame_rel_time(frame: Any) -> float | None:
        if frame.time is not None:
            return float(frame.time) - start_sec
        if frame.pts is not None and tb > 0.0:
            return float(int(frame.pts) - start_pts) * tb
        return None

    def _time_valid(f_time: float | None, target_sec: float) -> bool:
        if f_time is None:
            return False
        if abs(f_time - target_sec) > tol:
            return False
        if win_lo is not None and f_time < win_lo:
            return False
        if win_hi is not None and f_time > win_hi:
            return False
        return True

    frames_out: list[np.ndarray] = []
    frame_iter: Iterator[Any] | None = None
    cur_frame: Any = None
    cur_time: float | None = None

    for t_ms in timestamps_ms:
        t_sec = max(0.0, float(t_ms) / 1000.0)
        # 仅在靠近文件末尾（微小取整误差）时把 seek 目标略前移；校验始终对照原始 t_sec 绝不误收越界帧
        seek_sec = min(t_sec, max(0.0, dur_sec - 0.04)) if (dur_sec > 0.1 and t_sec <= dur_sec + tol) else t_sec

        can_continue_forward = (
            frame_iter is not None
            and cur_time is not None
            and cur_time <= t_sec + 0.02
            and (t_sec - cur_time) <= 4.0
        )
        can_reuse_current = (
            cur_frame is not None
            and cur_time is not None
            and (t_sec - 0.02) <= cur_time <= (t_sec + tol)
        )

        if not can_reuse_current and not can_continue_forward:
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
                    frame_iter = None
                    cur_frame = None
                    cur_time = None
                    continue
            frame_iter = iter(container.decode(video=0))
            cur_frame = None
            cur_time = None

        best_frame = None
        best_time: float | None = None
        best_err = float("inf")
        if cur_frame is not None and cur_time is not None:
            best_frame = cur_frame
            best_time = cur_time
            best_err = abs(cur_time - t_sec)

        if not can_reuse_current and frame_iter is not None:
            decoded = 0
            while decoded < max_decode:
                try:
                    frame = next(frame_iter)
                except StopIteration:
                    frame_iter = None
                    break
                decoded += 1
                f_time = _frame_rel_time(frame)
                cur_frame = frame
                cur_time = f_time
                if f_time is not None:
                    err = abs(f_time - t_sec)
                    if err < best_err:
                        best_frame = frame
                        best_time = f_time
                        best_err = err
                    if f_time >= t_sec - 0.02:
                        break

        if best_frame is not None and _time_valid(best_time, t_sec):
            frames_out.append(best_frame.to_ndarray(format="rgb24"))

    return frames_out


def sample_video_frames_at_ms(
    video_path: str,
    timestamps_ms: list[float],
    window_start_ms: float | None = None,
    window_end_ms: float | None = None,
    max_tolerance_sec: float = 0.6,
) -> list[np.ndarray]:
    """按指定毫秒时刻流式跳帧解码单帧 RGB（零全片重编码、零跨窗口借帧、内存仅驻留单帧）。"""
    if not timestamps_ms:
        return []
    import av

    with av.open(video_path) as container:
        return _sample_frames_from_container(
            container,
            timestamps_ms,
            window_start_ms=window_start_ms,
            window_end_ms=window_end_ms,
            max_tolerance_sec=max_tolerance_sec,
        )


@lru_cache(maxsize=32)
def _gaussian_edge_matrix(n: int, sigma_key: int) -> np.ndarray:
    """预构建与 mode='edge' 1D 卷积严格等价的 (n, n) 稀疏带状高斯矩阵，用于小图加速。"""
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
    if arr.ndim == 2:
        h, w = arr.shape
        if h <= 512 and w <= 512:
            sigma_key = int(round(float(sigma) * 10000.0))
            mw = _gaussian_edge_matrix(w, sigma_key)
            mh = mw if h == w else _gaussian_edge_matrix(h, sigma_key)
            return (mh @ (arr @ mw.T)).astype(np.float32, copy=False)
        rad = max(1, int(round(sigma * 2.5)))
        xs = np.arange(-rad, rad + 1, dtype=np.float32)
        k = np.exp(-0.5 * (xs / sigma) ** 2)
        k /= np.sum(k)
        pad_x = np.pad(arr, ((0, 0), (rad, rad)), mode="edge")
        tmp = np.zeros_like(arr)
        for i, w_val in enumerate(k):
            tmp += w_val * pad_x[:, i:i + arr.shape[1]]
        pad_y = np.pad(tmp, ((rad, rad), (0, 0)), mode="edge")
        out = np.zeros_like(arr)
        for i, w_val in enumerate(k):
            out += w_val * pad_y[i:i + arr.shape[0], :]
        return out
    out = np.empty_like(arr)
    for c in range(arr.shape[2]):
        out[..., c] = gaussian_blur_separable(arr[..., c], sigma)
    return out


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


def ycbcr_to_rgb(y: np.ndarray, cb: np.ndarray, cr: np.ndarray) -> np.ndarray:
    cb0 = cb - 128.0
    cr0 = cr - 128.0
    r = y + 1.402 * cr0
    g = y - 0.344136 * cb0 - 0.714136 * cr0
    b = y + 1.772 * cb0
    return np.clip(np.stack([r, g, b], axis=-1), 0.0, 255.0)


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
    """将单帧人脸裁切并经刚性相似变换映射到标准眼对齐画布（uint8 仅占 ~110KB）。"""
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
    # 仅在紧凑人脸包围盒内转 float32，避免整张 1080p/4K 转 float32 造成瞬时内存峰
    H, W = rgb.shape[:2]
    bx0 = max(0, int(np.floor(float(src_x.min()))) - 1)
    by0 = max(0, int(np.floor(float(src_y.min()))) - 1)
    bx1 = min(W, int(np.ceil(float(src_x.max()))) + 2)
    by1 = min(H, int(np.ceil(float(src_y.max()))) + 2)
    crop = rgb[by0:by1, bx0:bx1].astype(np.float32)
    if crop.size == 0:
        return np.zeros((size, size, 3), dtype=np.float32)
    return sample_bilinear(crop, src_x - bx0, src_y - by0)


def canon_to_frame_xy(
    cx: np.ndarray,
    cy: np.ndarray,
    le: tuple[float, float],
    re: tuple[float, float],
    size: int = CANON_SIZE,
) -> tuple[np.ndarray, np.ndarray]:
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
    dx_c = (cx - 0.5 * size) * scale
    dy_c = (cy - eye_y) * scale
    return mx + dx_c * ux + dy_c * vx, my + dx_c * uy + dy_c * vy


def frame_to_canon_xy(
    fx: np.ndarray,
    fy: np.ndarray,
    le: tuple[float, float],
    re: tuple[float, float],
    size: int = CANON_SIZE,
) -> tuple[np.ndarray, np.ndarray]:
    lx, ly = le
    rx, ry = re
    dx, dy = rx - lx, ry - ly
    iod = max(1e-3, float(np.hypot(dx, dy)))
    ux, uy = dx / iod, dy / iod
    vx, vy = -uy, ux
    mx, my = 0.5 * (lx + rx), 0.5 * (ly + ry)
    canon_iod = (CANON_RE[0] - CANON_LE[0]) * (size / float(CANON_SIZE))
    eye_y = CANON_LE[1] * (size / float(CANON_SIZE))
    inv_scale = canon_iod / iod
    rx_f = fx - mx
    ry_f = fy - my
    cx = 0.5 * size + (rx_f * ux + ry_f * uy) * inv_scale
    cy = eye_y + (rx_f * vx + ry_f * vy) * inv_scale
    return cx, cy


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
    """五点地标解剖学比例校验（眼距归一局部坐标系），剔除手势/衣褶纹理触发的拓扑畸变伪框。"""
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
    """
    深下胸区（dy > 5.2 * d0.iod）分屏 / 画中画独立真人防误滤守卫（纯几何 + 图像边界/色度连续性）：
      1) 水平分屏硬边：d0 下巴/领口下方至 d 顶部之间存在横贯 >=60% 画面宽度且贯穿主讲人躯干柱（>=55%）的垂直梯度突变行；
      2) 画中画矩形边框：d 上方存在宽度 >= max(1.8*d0.iod, 4.5*d.iod) 的连续水平窗顶边，且两端对应向下的清晰垂直窗侧边；
      3) 高置信深区真脸（score>=0.88）：d 两侧外围区域与主讲人上胸衣物同时存在显著色彩断层（min_side_l1>=38），
         且 d 紧邻背景与外围背景同色连片（无小卡片边缘包裹特征）。
    任一命中即判定为独立分屏/画中画真人，严禁按挂绳工牌剔除，必须保留触发 multi_face。
    """
    H, W = rgb.shape[:2]
    if H < 16 or W < 16:
        return False
    arr = rgb.astype(np.float32)

    d0_chin = max(d0.box[1] + d0.box[3], d0_my + 2.35 * d0.iod)
    d_top = min(d.box[1], d_my - 0.5 * d.iod)
    y_lo = max(2, int(np.ceil(d0_chin)))
    y_hi = min(H - 2, int(np.floor(d_top)))

    # 守卫 1：上下分屏横贯硬边（要求同时横跨 >=60% 全幅宽度与 >=55% 主讲人躯干柱宽度，避免背景墙踢脚线误报）
    if y_hi - y_lo >= 4:
        vdiff = np.mean(np.abs(arr[y_lo + 1:y_hi + 1] - arr[y_lo - 1:y_hi - 1]), axis=2)
        full_fracs = np.mean(vdiff >= 22.0, axis=1)
        tx0 = max(0, int(round(d0_mx - 0.9 * d0.iod)))
        tx1 = min(W, int(round(d0_mx + 0.9 * d0.iod)))
        if tx1 > tx0:
            torso_fracs = np.mean(vdiff[:, tx0:tx1] >= 18.0, axis=1)
            if bool(np.any((full_fracs >= 0.60) & (torso_fracs >= 0.55))):
                return True

        # 守卫 2：画中画（PiP）清晰矩形小窗边框（顶边宽度显著大于普通挂绳工牌卡宽，且两端具备向下垂直边框）
        pip_y0 = max(y_lo, int(np.floor(d_top - 3.8 * d.iod)))
        pip_y1 = min(H - 2, int(np.ceil(d_top + 2.0)))
        min_pip_w = int(round(max(1.8 * d0.iod, 4.5 * d.iod)))
        if pip_y1 - pip_y0 >= 2 and min_pip_w >= 24:
            pip_vdiff = np.mean(np.abs(arr[pip_y0 + 1:pip_y1 + 1] - arr[pip_y0 - 1:pip_y1 - 1]), axis=2)
            cx_i = int(np.clip(round(d_mx), 0, W - 1))
            side_y1 = min(H - 1, int(round(d_my + 1.4 * d.iod)))
            for r_idx in range(pip_vdiff.shape[0]):
                row_edge = pip_vdiff[r_idx] >= 20.0
                if not bool(row_edge[cx_i]):
                    # 允许中心 2px 抖动
                    lo_c, hi_c = max(0, cx_i - 2), min(W, cx_i + 3)
                    if not bool(np.any(row_edge[lo_c:hi_c])):
                        continue
                # 从 d_mx 向左/右扫描连续顶边（容忍 <=2px 微断点）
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
                # 校验顶边左右端点向下是否具备清晰垂直边框（两侧切片严格等宽且双边防负下标/越界）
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
                    # 贴单侧画幅边缘的画中画小窗：要求内侧具清晰垂直边框且窗内区域与上胸衣物存在明显背景断层（避免左贴边扁平人名条误伤正常挂绳工牌）
                    inner_edge_ok = _has_vert_edge(xr) if left_touches_edge else _has_vert_edge(xl)
                    if inner_edge_ok:
                        above_y0 = max(0, top_y - max(6, int(round(0.45 * d0.iod))))
                        above_y1 = max(above_y0 + 1, top_y - 1)
                        win_x0 = int(np.clip(xl + 2, 0, W))
                        win_x1 = int(np.clip(xr - 2, 0, W))
                        # 避开人脸本身，仅采样小窗左右背景与顶边上方主讲人背景比对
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

    # 守卫 3：高置信深区真脸（score>=0.88）+ 左右双侧外围与上胸衣物同时色彩断层 + 无小工牌卡片隔离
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
            left_med = np.median(left_out, axis=0)
            right_med = np.median(right_out, axis=0)
            left_l1 = float(np.mean(np.abs(up_med - left_med)))
            right_l1 = float(np.mean(np.abs(up_med - right_med)))
            # 要求左右两侧均与主讲人上胸衣物显著断层（避免主讲人单手举到工牌旁造成单侧断层误伤）
            if min(left_l1, right_l1) >= 38.0:
                # 校验 d 紧邻背景与外围背景连续同色（无挂绳小工牌白/蓝卡片边界包裹）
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


def filter_inanimate_false_positive_detections(
    rgb: np.ndarray,
    dets: list[FaceDetection],
) -> list[FaceDetection]:
    """
    剔除两类纯几何/物理无机伪框：
      1) 前景高分主讲人（score>=0.85, iod>=36）自身正下方躯干柱内（含胸前挂绳证件照工牌与衣饰印花）极小附属印刷人像
         （横向严格在躯干柱内 |dx|<=1.05*iod0，纵向落在下巴以下至胸腹区 1.80..8.8*iod0，且眼距 <=0.35*iod0；
           对 dy > 5.2*iod0 深区附加分屏硬边/画中画矩形窗/高置信色彩断层守卫，严防误滤下方独立真人）；
      2) 前景主脸旁远景低分（<0.72）、明显更小（<0.80*iod0）、空间分离（>2.2*iod0）且双颊落出人类肤色色度包络的无机背景物
         （如金色向日葵雕塑、虚焦红橙包装袋/展板等）。
    同时 100% 保留任何主脸两侧/后方/肩外真实人类肤色域次级人脸（哪怕 score=0.65）以严守 multi_face 安全边界。
    """
    if len(dets) <= 1:
        return list(dets)
    ordered = sorted(dets, key=lambda d: d.score, reverse=True)
    d0 = ordered[0]
    if d0.score < 0.85 or d0.iod < 20.0:
        return ordered

    d0_mx = 0.5 * (d0.left_eye[0] + d0.right_eye[0])
    d0_my = 0.5 * (d0.left_eye[1] + d0.right_eye[1])
    # 懒计算前景主讲人双颊色度，使规则 2 的红橙上限可随红色舞台灯等极端场景自适应，不误伤同灯下真旁人
    d0_skin_ref: tuple[float, float] | None = None
    kept: list[FaceDetection] = [d0]
    for d in ordered[1:]:
        d_mx = 0.5 * (d.left_eye[0] + d.right_eye[0])
        d_my = 0.5 * (d.left_eye[1] + d.right_eye[1])
        dy_from_d0 = d_my - d0_my
        # 规则 1：前景主讲人自身正下方躯干投影柱内极小附属印刷人像（胸前挂绳工牌证件照/胸口印花）排除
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
        # 规则 2 硬红线：只有同时满足低置信度、明显更小、空间分离且双颊非人类肤色全部 4 项才剔除，否则一律保留触发 multi_face
        if d.score >= 0.72:
            kept.append(d)
            continue
        if d.iod >= 0.80 * d0.iod:
            kept.append(d)
            continue
        if float(np.hypot(d_mx - d0_mx, d_my - d0_my)) <= 2.2 * d0.iod:
            kept.append(d)
            continue
        if d0_skin_ref is None:
            can0 = warp_canonical(rgb, d0.left_eye, d0.right_eye, size=64)
            cheek0 = np.concatenate(
                [can0[32:44, 10:22].reshape(-1, 3), can0[32:44, 42:54].reshape(-1, 3)],
                axis=0,
            )
            _, cb0, cr0 = rgb_to_ycbcr(cheek0)
            d0_skin_ref = (float(np.mean(cb0)), float(np.mean(cr0)))
        d0_cb, d0_cr = d0_skin_ref
        can = warp_canonical(rgb, d.left_eye, d.right_eye, size=64)
        cheek = np.concatenate(
            [can[32:44, 10:22].reshape(-1, 3), can[32:44, 42:54].reshape(-1, 3)],
            axis=0,
        )
        _, cb, cr = rgb_to_ycbcr(cheek)
        mean_cb = float(np.mean(cb))
        mean_cr = float(np.mean(cr))
        # 收紧高饱和红橙角（如虚焦红橙包装袋/海报 Cr>=160 且 Cr-Cb>=56），同时按前景主脸同棚光照保留红灯下真旁人
        cr_max = min(176.0, max(159.5, d0_cr + 12.0))
        cr_cb_max = min(72.0, max(55.5, (d0_cr - d0_cb) + 20.0))
        in_skin_envelope = (
            (96.0 <= mean_cb <= 136.0)
            and (130.0 <= mean_cr <= cr_max)
            and ((mean_cr - mean_cb) <= cr_cb_max)
        )
        if in_skin_envelope:
            kept.append(d)
    return kept


def load_reference_rgb_frame(ref_path: str) -> np.ndarray | None:
    """读取单张参考图片或参考视频首帧 RGB（uint8）；静图优先 PIL，视频走流式采样。"""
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
    """
    双线性采样胸前挂绳工牌区（默认 [eye_mid_y + 4.5*iod .. eye_mid_y + 8.3*iod, eye_mid_x ± 1.25*iod]）
    或上胸衣领辅助区（[1.8..4.5*iod, ±1.25*iod]）至 48×48 RGB 与灰度图。
    裁切在图像有效纵域内并计算可见占比 visible_ratio = actual_h / ideal_h，同时返回 48 行有效布尔掩膜 valid_rows，
    避免底边越界像素拉伸或重复填充污染 NCC 与色彩 L1 距离。
    """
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
    patch_gray = (
        0.299 * patch_rgb[..., 0] + 0.587 * patch_rgb[..., 1] + 0.114 * patch_rgb[..., 2]
    ).astype(np.float32)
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
    """
    在有效重叠行内比对 48×48 胸区 / 挂绳工牌区灰度结构 NCC 与 RGB L1 色彩距离：
      - allow_shift=True（用于中下胸挂绳工牌区）：允许小幅 2D 平移微对齐（dx∈[-4..4], dy∈[-5..5]）容忍呼吸/点头/挂绳轻摆，
        再叠加含纹理子窗（中下牌芯 + 左右胸标区）取最差侧指标，防止大面积相同衣料与挂绳淹没错版工牌/胸标差异。
    """
    H, W = t_gray.shape[:2]
    if not allow_shift:
        row_ok = t_valid & r_valid
        if int(np.sum(row_ok)) < 8:
            return None, None
        return (
            float(ncc(t_gray[row_ok], r_gray[row_ok])),
            float(np.mean(np.abs(t_rgb[row_ok] - r_rgb[row_ok]))),
        )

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

    # 对齐后核查含纹理的局部胸标/工牌芯子窗（覆盖正中挂绳工牌与左右胸标，跳过纯色平滑衣料子窗）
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


def extract_reference_upper_face(
    ref_path: str,
    detector: YuNetOnnxDetector,
) -> tuple[np.ndarray | None, np.ndarray | None, str]:
    """
    从授权人物参考图或锚点单人视频抽取刚性上半脸（双眼+鼻梁）模板与肤色特征，用于拦截非授权他人分镜。
    返回 (upper_y_64, cheek_rgb_mean, status_code)。
    """
    if not detector.active:
        return None, None, "DETECTOR_UNAVAILABLE"
    try:
        for idx, rgb in iter_video_frames(ref_path, max_frames=24):
            ds = filter_inanimate_false_positive_detections(rgb, detector.detect(rgb))
            if len(ds) >= 2:
                return None, None, "IDENTITY_REF_MULTI_FACE"
            if len(ds) == 1:
                d0 = ds[0]
                if d0.iod < 18.0 or abs(d0.roll_deg) > 25.0 or d0.yaw_ratio > 0.45:
                    continue
                can = warp_canonical(rgb, d0.left_eye, d0.right_eye, size=64)
                # 覆盖额际/眉弓/双眼/鼻梁与上颊（8:38, 10:54），供跨镜刚性结构同人核验
                upper_y = (
                    0.299 * can[8:38, 10:54, 0] + 0.587 * can[8:38, 10:54, 1] + 0.114 * can[8:38, 10:54, 2]
                ).astype(np.float32)
                cheek = np.concatenate(
                    [can[32:44, 10:22].reshape(-1, 3), can[32:44, 42:54].reshape(-1, 3)],
                    axis=0,
                )
                return upper_y, np.mean(cheek, axis=0).astype(np.float32), "OK"
    except Exception:
        return None, None, "IDENTITY_REF_UNREADABLE"
    return None, None, "IDENTITY_REF_NO_FACE"


def check_upper_face_identity(
    candidate_upper_y: np.ndarray,
    candidate_cheek_rgb: np.ndarray | None,
    ref_upper_y: np.ndarray,
    ref_cheek_rgb: np.ndarray | None,
) -> tuple[bool, float, float]:
    """核验分镜人物刚性上半脸与授权参考人物是否同人（结构相关性 + 脸颊色相一致性）。"""
    sim = ncc(candidate_upper_y, ref_upper_y)
    chroma_delta = 0.0
    if candidate_cheek_rgb is not None and ref_cheek_rgb is not None:
        # 亮度归一后比较相对色度，避免布光强弱误杀同人，同时抓出不同肤色/人物
        c_n = candidate_cheek_rgb / max(float(np.mean(candidate_cheek_rgb)), 10.0)
        r_n = ref_cheek_rgb / max(float(np.mean(ref_cheek_rgb)), 10.0)
        chroma_delta = float(np.mean(np.abs(c_n - r_n)) * 255.0)
    matched = sim >= 0.54 and chroma_delta <= 28.0
    return matched, round(sim, 4), round(chroma_delta, 2)


def upper_face_structural_ncc(
    cand_upper_y: np.ndarray,
    ref_upper_y: np.ndarray,
) -> float:
    """
    对整体照度/对比度缩放不变、但对眉眼轮廓/鼻梁/发际五官结构高度敏感的局部高通 + 梯度结构相关：
      - LCN 高通（I - blur(I, 2.2) 经局部 RMS 归一）：剔除同棚低频打光轮廓，均衡眉/眼/鼻/额际权重；
      - 中心差分水平+垂直梯度相关（在 sigma=0.7 轻去噪图上提取）：抑制压缩噪点同时刻画刚性边缘轮廓。
    """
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
    grad_a = np.concatenate([gxa.ravel(), gya.ravel()])
    grad_b = np.concatenate([gxb.ravel(), gyb.ravel()])
    grad_sim = ncc(grad_a, grad_b)
    return float(0.5 * lcn_sim + 0.5 * grad_sim)


def verify_multiframe_upper_face_identity(
    canon_frames_u8: list[np.ndarray],
    ref_upper_y: np.ndarray,
    ref_cheek_rgb: np.ndarray | None,
    max_samples: int = 15,
    search_px: float = 1.0,
    allow_scale: bool = False,
) -> dict[str, Any]:
    """
    多帧刚性微平移对齐 + 灰度/结构双分位数同人核验（严禁使用 max(NCC) 与尺度形变凑高分）：
      - 均匀抽取最多 M=15 帧，在 64x64 尺度经 _refine_upper_face_translation(..., search_px=1.0, allow_scale=False) 微平移对齐；
      - 综合上半脸灰度分位数（upper_ncc_p50/p80）、光照不变高通+梯度结构分位数（struct_ncc_p50/p80）与脸颊色度差（chroma_delta）判定。
    """
    n_avail = len(canon_frames_u8)
    if n_avail == 0:
        return {
            "checked": True,
            "matched": False,
            "sampled_frames": 0,
            "upper_ncc": 0.0,
            "upper_ncc_p50": 0.0,
            "upper_ncc_p80": 0.0,
            "struct_ncc_p50": 0.0,
            "struct_ncc_p80": 0.0,
            "pass_ratio": 0.0,
            "chroma_delta": 0.0,
        }

    m = max(1, min(int(max_samples), n_avail))
    if n_avail <= m:
        sample_indices = list(range(n_avail))
    else:
        sample_indices = [int(round(x)) for x in np.linspace(0, n_avail - 1, m)]

    init_le_64 = (CANON_LE[0] / 3.0, CANON_LE[1] / 3.0)
    init_re_64 = (CANON_RE[0] / 3.0, CANON_RE[1] / 3.0)
    y0_roi = 8 if ref_upper_y.shape[0] == 30 else 12
    y1_roi = y0_roi + int(ref_upper_y.shape[0])
    sims: list[float] = []
    structs: list[float] = []
    chromas: list[float] = []

    for idx in sample_indices:
        can = canon_frames_u8[idx]
        if can.shape[0] == CANON_SIZE and can.shape[1] == CANON_SIZE:
            can64 = can[::3, ::3]
        elif can.shape[0] == 64 and can.shape[1] == 64:
            can64 = can
        else:
            ys_i = np.clip(np.round(np.linspace(0.0, can.shape[0] - 1.0, 64)).astype(np.int32), 0, can.shape[0] - 1)
            xs_i = np.clip(np.round(np.linspace(0.0, can.shape[1] - 1.0, 64)).astype(np.int32), 0, can.shape[1] - 1)
            can64 = can[ys_i[:, None], xs_i[None, :]]

        r_le, r_re, s_m = _refine_upper_face_translation(
            can64,
            ref_upper_y,
            init_le_64,
            init_re_64,
            search_px=float(search_px),
            allow_scale=bool(allow_scale),
        )
        sims.append(float(s_m))
        aligned64 = warp_canonical(can64, r_le, r_re, size=64)
        aligned_y = (
            0.299 * aligned64[y0_roi:y1_roi, 10:54, 0]
            + 0.587 * aligned64[y0_roi:y1_roi, 10:54, 1]
            + 0.114 * aligned64[y0_roi:y1_roi, 10:54, 2]
        ).astype(np.float32)
        structs.append(upper_face_structural_ncc(aligned_y, ref_upper_y))
        if ref_cheek_rgb is not None:
            cheek = np.concatenate(
                [aligned64[32:44, 10:22].reshape(-1, 3), aligned64[32:44, 42:54].reshape(-1, 3)],
                axis=0,
            )
            cand_cheek = np.mean(cheek, axis=0).astype(np.float32)
            c_n = cand_cheek / max(float(np.mean(cand_cheek)), 10.0)
            r_n = ref_cheek_rgb / max(float(np.mean(ref_cheek_rgb)), 10.0)
            chromas.append(float(np.mean(np.abs(c_n - r_n)) * 255.0))
        else:
            chromas.append(0.0)

    sims_arr = np.array(sims, dtype=np.float32)
    structs_arr = np.array(structs, dtype=np.float32)
    s50 = float(np.median(sims_arr))
    s80 = float(np.percentile(sims_arr, 80))
    r_pass = float(np.mean(sims_arr >= 0.50))
    st50 = float(np.median(structs_arr))
    st80 = float(np.percentile(structs_arr, 80))
    r_struct_pass = float(np.mean(structs_arr >= 0.44))
    c50 = float(np.median(chromas)) if chromas else 0.0

    gray_ok = (s50 >= 0.53 and s80 >= 0.58) or (s50 >= 0.50 and s80 >= 0.64 and r_pass >= 0.50)
    struct_ok = (st50 >= 0.45 and st80 >= 0.50) or (st50 >= 0.42 and st80 >= 0.56 and r_struct_pass >= 0.50)
    matched = bool(c50 <= 26.0 and gray_ok and struct_ok)
    return {
        "checked": True,
        "matched": matched,
        "sampled_frames": len(sims),
        "upper_ncc": round(s50, 4),
        "upper_ncc_p50": round(s50, 4),
        "upper_ncc_p80": round(s80, 4),
        "struct_ncc_p50": round(st50, 4),
        "struct_ncc_p80": round(st80, 4),
        "pass_ratio": round(r_pass, 4),
        "chroma_delta": round(c50, 2),
    }


def _suppress_transient_ghost_multiface(
    dets_by_frame: dict[int, list[FaceDetection]],
    total_frames: int,
) -> int:
    """
    Pass 1 后处理：对 T>=36 且主脸连续有效率>=85% 的片段，抑制极离散瞬态幽灵多脸帧
    （r_multi < 0.12 且最长连续跨度 L_max <= 6 且所有次级框中心距主脸嘴心 > 1.8 * iod0）。
    持续在场旁人（无论远近/低分）因 r_multi 或 L_max 超阈将 100% 保留。
    """
    if total_frames < 36 or not dets_by_frame:
        return 0
    key_indices = sorted(dets_by_frame.keys())
    n_keys = len(key_indices)
    if n_keys == 0:
        return 0

    multi_keys: list[int] = []
    valid_primary = 0
    max_span = 0
    run_start: int | None = None
    run_last: int | None = None

    for k in key_indices:
        ds = dets_by_frame[k]
        if ds:
            d0 = max(ds, key=lambda d: d.score)
            if d0.iod >= 20.0 and abs(d0.roll_deg) <= 22.0 and d0.yaw_ratio <= 0.45:
                valid_primary += 1
        if len(ds) >= 2:
            multi_keys.append(k)
            if run_start is None:
                run_start = k
            run_last = k
            max_span = max(max_span, run_last - run_start + 1)
        else:
            run_start = None
            run_last = None

    if not multi_keys:
        return 0
    if (valid_primary / float(n_keys)) < 0.85:
        return 0
    if (len(multi_keys) / float(n_keys)) >= 0.12:
        return 0
    if max_span > 6:
        return 0

    # 要求所有多脸关键帧的主脸均有效，且所有次级框中心距主脸嘴心 > 1.8 * iod0（远离嘴区才可视为瞬态幽灵框）
    iod0_list: list[float] = []
    sec_centers: list[tuple[float, float]] = []
    for k in multi_keys:
        ds = sorted(dets_by_frame[k], key=lambda d: d.score, reverse=True)
        d0 = ds[0]
        if d0.iod < 20.0:
            return 0
        iod0_list.append(float(d0.iod))
        m0_x = 0.5 * (d0.mouth_left[0] + d0.mouth_right[0])
        m0_y = 0.5 * (d0.mouth_left[1] + d0.mouth_right[1])
        for d in ds[1:]:
            sc_x = d.box[0] + 0.5 * d.box[2]
            sc_y = d.box[1] + 0.5 * d.box[3]
            if float(np.hypot(sc_x - m0_x, sc_y - m0_y)) <= 1.8 * d0.iod:
                return 0
            sec_centers.append((float(sc_x), float(sc_y)))

    # 长跨度同位置间歇旁人保护：总帧跨度 > 24 且所有次级框空间聚集（全局最大位移 < 1.2 * median_iod0）时判定为真实旁人阈值抖动，不抑制
    if len(multi_keys) >= 2 and (multi_keys[-1] - multi_keys[0]) > 24 and len(sec_centers) >= 2:
        med_iod0 = float(np.median(iod0_list))
        pts = np.array(sec_centers, dtype=np.float64)
        diffs = pts[:, None, :] - pts[None, :, :]
        max_disp = float(np.max(np.hypot(diffs[..., 0], diffs[..., 1])))
        if max_disp < 1.2 * med_iod0:
            return 0

    for k in multi_keys:
        ds = sorted(dets_by_frame[k], key=lambda d: d.score, reverse=True)
        dets_by_frame[k] = [ds[0]]
    return len(multi_keys)


def _anchor_pose_quality(d: FaceDetection) -> float:
    """正面姿态质量权重 q_k：偏好高置信度且接近零滚转/零侧偏的正面帧。"""
    roll_w = max(0.0, 1.0 - 0.45 * abs(float(d.roll_deg)) / 22.0)
    yaw_w = max(0.0, 1.0 - 0.55 * float(d.yaw_ratio) / 0.45)
    return float(d.score) * roll_w * yaw_w


def _normalize_track_upper_template(ref: np.ndarray) -> np.ndarray:
    """兼容 extract_reference_upper_face 的 30×44 ([8:38, 10:54]) 与追踪侧 26×44 ([12:38, 10:54]) 上半脸模板。"""
    if ref.ndim == 2 and ref.shape == (30, 44):
        return ref[4:30, :]
    return ref


def select_medoid_anchor(
    anchor_candidates: list[tuple[int, float, np.ndarray]],
    reference_upper_y: np.ndarray | None = None,
    max_top_k: int = 11,
) -> tuple[int, np.ndarray | None]:
    """
    稳健锚点选择：
      - 若传入外部 reference_upper_y（如分段续追），按 0.7 * ncc(U_k, ref) + 0.3 * q_k 选最优匹配；
      - 否则按姿态质量权重 q_k 选前 K<=11 候选，取 0.75 * median_j(NCC(U_k, U_j)) + 0.25 * q_k 最大的中心代表帧（Medoid）。
    """
    if not anchor_candidates:
        return -1, None
    if reference_upper_y is not None:
        ref_cmp = _normalize_track_upper_template(reference_upper_y)
        best_rank = -1e9
        best_idx = -1
        best_upper: np.ndarray | None = None
        for idx, q_k, cand_upper in anchor_candidates:
            rank = 0.7 * ncc(_normalize_track_upper_template(cand_upper), ref_cmp) + 0.3 * float(q_k)
            if rank > best_rank:
                best_rank = rank
                best_idx = idx
                best_upper = cand_upper
        return best_idx, best_upper

    top_k = sorted(anchor_candidates, key=lambda item: (-float(item[1]), int(item[0])))[: max(1, int(max_top_k))]
    k_len = len(top_k)
    if k_len == 1:
        return int(top_k[0][0]), top_k[0][2]

    sim_mat = np.ones((k_len, k_len), dtype=np.float32)
    for a in range(k_len):
        ua = top_k[a][2]
        for b in range(a + 1, k_len):
            s = float(ncc(ua, top_k[b][2]))
            sim_mat[a, b] = s
            sim_mat[b, a] = s

    best_score = -1e9
    best_pos = 0
    for a in range(k_len):
        med_sim = float(np.median(sim_mat[a]))
        combined = 0.75 * med_sim + 0.25 * float(top_k[a][1])
        if combined > best_score:
            best_score = combined
            best_pos = a
    return int(top_k[best_pos][0]), top_k[best_pos][2]


def _refine_upper_face_translation(
    rgb: np.ndarray,
    ref_upper_y: np.ndarray,
    init_le: tuple[float, float],
    init_re: tuple[float, float],
    search_px: float = 2.5,
    allow_scale: bool = True,
) -> tuple[tuple[float, float], tuple[float, float], float]:
    """在 64x64 刚性上半脸（双眼+鼻梁）做极速亚像素平移（及可选轻量尺度稳像），跨视频身份核验须置 allow_scale=False 杜绝尺度凑分。"""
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
        steps = (search_px * 0.55, min(0.65, search_px * 0.35))
        for step_t in steps:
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
    if allow_scale:
        # 仅在同段同人稳像模式下围绕两眼中点做轻量尺度微调，消除单帧眨眼微缩
        mid = 0.5 * (le + re)
        half_vec = 0.5 * (re - le)
        base_sc = best_sc
        best_le, best_re = le, re
        for scale_mul in (0.96, 1.04):
            cand_le = mid - half_vec * scale_mul
            cand_re = mid + half_vec * scale_mul
            sc = eval_pose((float(cand_le[0]), float(cand_le[1])), (float(cand_re[0]), float(cand_re[1])))
            if sc > best_sc and sc > base_sc + 0.004:
                best_sc = sc
                best_le, best_re = cand_le, cand_re
        le, re = best_le, best_re
    return (float(le[0]), float(le[1])), (float(re[0]), float(re[1])), float(best_sc)


def _bridge_short_blink_tracks(
    tracks: list[FrameTrack],
    canon_uint8: list[np.ndarray | None],
    canon_uint8_raw: list[np.ndarray | None],
    raw_dets: list[FaceDetection | None],
    frame_face_counts: list[int],
    coords: np.ndarray,
    valid_pose: np.ndarray,
    local_nccs: np.ndarray,
    i_nccs: np.ndarray,
    max_blink_len: int = 5,
) -> int:
    """
    同人瞬态短眨眼/眯眼微笑桥接：
      - 仅当连续低 NCC 区间长度 <= 5 帧，每帧均为单脸高分合规姿态（score >= 0.80, l_ncc >= 0.28, i_ncc >= 0.28），
        且左右紧邻 1 帧均为高同人度 tracked（l_ncc >= 0.55, i_ncc >= 0.50）并满足眼心/眼距空间连续时，
        判定为正常眨眼保留为 tracked 并以左右邻帧轻量平滑眼坐标（<=2px）。
      - 切镜异人、持续 >5 帧、单侧缺邻帧或遮眼低分帧 100% 保持拦截。
    """
    n = len(tracks)
    if n < 3:
        return 0

    def is_blink_candidate(idx: int) -> bool:
        tr = tracks[idx]
        if tr.status not in ("no_face", "identity_mismatch"):
            return False
        if frame_face_counts[idx] != 1 or not bool(valid_pose[idx]):
            return False
        d = raw_dets[idx]
        if d is None or canon_uint8_raw[idx] is None:
            return False
        if tr.left_eye is None or tr.right_eye is None:
            return False
        if tr.iod < 20.0 or abs(tr.roll_deg) > 22.0 or d.yaw_ratio > 0.45:
            return False
        if d.score < 0.80:
            return False
        return float(local_nccs[idx]) >= 0.28 and float(i_nccs[idx]) >= 0.28

    bridged = 0
    i = 0
    while i < n:
        if not is_blink_candidate(i):
            i += 1
            continue
        s = i
        while i < n and is_blink_candidate(i):
            i += 1
        e = i
        run_len = e - s
        if run_len > max_blink_len or s <= 0 or e >= n:
            continue
        left, right = s - 1, e
        tr_l, tr_r = tracks[left], tracks[right]
        if tr_l.status != "tracked" or tr_r.status != "tracked":
            continue
        if float(local_nccs[left]) < 0.55 or float(i_nccs[left]) < 0.50:
            continue
        if float(local_nccs[right]) < 0.55 or float(i_nccs[right]) < 0.50:
            continue

        c_l = coords[left]
        c_r = coords[right]
        mid_l = np.array([0.5 * (c_l[0] + c_l[2]), 0.5 * (c_l[1] + c_l[3])], dtype=np.float64)
        mid_r = np.array([0.5 * (c_r[0] + c_r[2]), 0.5 * (c_r[1] + c_r[3])], dtype=np.float64)
        iod_l = float(np.hypot(c_l[2] - c_l[0], c_l[3] - c_l[1]))
        iod_r = float(np.hypot(c_r[2] - c_r[0], c_r[3] - c_r[1]))
        min_iod = max(min(iod_l, iod_r), 1e-3)
        if float(np.hypot(*(mid_r - mid_l))) >= 0.45 * min_iod or abs(iod_r - iod_l) / min_iod >= 0.20:
            continue

        spatially_ok = True
        interp_coords: list[np.ndarray] = []
        for k in range(s, e):
            t = (k - left) / float(right - left)
            ic = (1.0 - t) * c_l + t * c_r
            interp_coords.append(ic)
            imid = np.array([0.5 * (ic[0] + ic[2]), 0.5 * (ic[1] + ic[3])], dtype=np.float64)
            iiod = max(float(np.hypot(ic[2] - ic[0], ic[3] - ic[1])), 1e-3)
            ck = coords[k]
            mid_k = np.array([0.5 * (ck[0] + ck[2]), 0.5 * (ck[1] + ck[3])], dtype=np.float64)
            iod_k = float(np.hypot(ck[2] - ck[0], ck[3] - ck[1]))
            if float(np.hypot(*(mid_k - imid))) >= 0.25 * iiod or abs(iod_k - iiod) / iiod >= 0.16:
                spatially_ok = False
                break
        if not spatially_ok:
            continue

        for offset, k in enumerate(range(s, e)):
            d = raw_dets[k]
            assert d is not None
            ic = interp_coords[offset]
            delta = np.clip(0.45 * (ic - coords[k]), -2.0, 2.0)
            sm_c = coords[k] + delta
            le = (float(sm_c[0]), float(sm_c[1]))
            re = (float(sm_c[2]), float(sm_c[3]))
            iod = float(np.hypot(re[0] - le[0], re[1] - le[1]))
            roll = float(np.degrees(np.arctan2(re[1] - le[1], re[0] - le[0])))
            min_ncc = min(float(local_nccs[k]), float(i_nccs[k]))
            canon_uint8[k] = canon_uint8_raw[k]
            tracks[k] = FrameTrack(
                frame_idx=k,
                status="tracked",
                face_count=1,
                left_eye=le,
                right_eye=re,
                nose_tip=d.nose_tip,
                mouth_left=d.mouth_left,
                mouth_right=d.mouth_right,
                iod=iod,
                roll_deg=roll,
                yaw_proxy=d.yaw_ratio,
                upper_ncc=min_ncc,
                confidence=float(np.clip(0.55 * d.score + 0.45 * min_ncc, 0.0, 1.0)),
                weight=1.0,
            )
            bridged += 1
    return bridged


def _file_stamp(file_path: str) -> tuple[str, int, int, int, int, int] | None:
    try:
        st = os.stat(file_path)
    except OSError:
        return None
    return (os.path.abspath(file_path), st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)


def _detector_cache_key(detector: YuNetOnnxDetector) -> tuple[Any, ...]:
    return (
        id(detector),
        getattr(detector, "model_sha256", ""),
        getattr(detector, "score_threshold", None),
        getattr(detector, "nms_threshold", None),
    )


def track_face_stream(
    video_path: str,
    detector: YuNetOnnxDetector,
    reference_upper_y: np.ndarray | None = None,
    detect_stride: int = 2,
    start_frame: int = 0,
    max_frames: int | None = None,
    session_cache: dict[str, Any] | None = None,
) -> tuple[list[FrameTrack], list[np.ndarray | None], np.ndarray | None, float, int, int]:
    """
    真正的单帧流式人脸追踪与标准脸抽取：
      - 全程内存中仅驻留 1 帧原分辨率 RGB（4K 也不超 ~24MB）；
      - 仅保存 192x192 uint8 标准脸裁片（每帧仅 110KB，360 帧仅 ~39MB）；
      - 逐帧严格执行多人（multi_face）、无人（no_face）、姿态越界与同人一致性门禁；
      - 提供 session_cache 时仅在单轮授权进程内复用无身份依赖的 Pass1 检测与只读单槽 Pass2 标准脸，
        切换语料/锚点前同步清空旧 Pass2 与关联 mouth_bank 杜绝双份标准脸驻留，并始终按当前段
        reference_upper_y 逐帧重算同人 NCC 执行完整身份门禁。
    """
    if session_cache is not None:
        session_cache["last_pass2_key"] = None
    if not detector.active:
        fps, w, h, est_n = probe_video_stream_meta(video_path)
        n = min(est_n, max_frames) if (max_frames and est_n > 0) else est_n
        return [FrameTrack(frame_idx=i, status="no_face", face_count=0) for i in range(n)], [None] * n, reference_upper_y, fps, w, h

    stride = max(1, int(detect_stride))
    fstamp = _file_stamp(video_path) if session_cache is not None else None
    pass1_key = (fstamp, int(start_frame), max_frames, stride, _detector_cache_key(detector)) if (session_cache is not None and fstamp is not None) else None
    pass1_store = session_cache.setdefault("pass1", {}) if session_cache is not None else None
    pass1 = pass1_store.get(pass1_key) if (pass1_store is not None and pass1_key is not None) else None

    if pass1 is None:
        fps, w, h, _ = probe_video_stream_meta(video_path)
        # 第一遍轻量扫描：按 stride 仅做 YuNet 检测（单帧解码即弃），确定每关键帧人脸数与候选刚性上半脸
        dets_by_frame: dict[int, list[FaceDetection]] = {}
        anchor_candidates: list[tuple[int, float, np.ndarray]] = []
        total_frames = 0
        last_idx = -1
        last_rgb_is_key = False
        tail_rgb: np.ndarray | None = None

        for idx, rgb in iter_video_frames(video_path, start_frame=start_frame, max_frames=max_frames):
            total_frames = idx + 1
            last_idx = idx
            is_key = (idx % stride == 0)
            if is_key:
                ds = filter_inanimate_false_positive_detections(rgb, detector.detect(rgb))
                dets_by_frame[idx] = ds
                if len(ds) == 1:
                    d0 = ds[0]
                    if d0.iod >= 20.0 and abs(d0.roll_deg) <= 22.0 and d0.yaw_ratio <= 0.45:
                        ac = warp_canonical(rgb, d0.left_eye, d0.right_eye, size=64)
                        cand_upper = (
                            0.299 * ac[12:38, 10:54, 0] + 0.587 * ac[12:38, 10:54, 1] + 0.114 * ac[12:38, 10:54, 2]
                        ).astype(np.float32)
                        cand_upper.setflags(write=False)
                        anchor_candidates.append((idx, _anchor_pose_quality(d0), cand_upper))
                last_rgb_is_key = True
            else:
                last_rgb_is_key = False
                # 缓存末尾帧以便补齐最后一个非整除关键帧（仅 1 帧）
                tail_rgb = rgb

        if not last_rgb_is_key and last_idx >= 0 and last_idx not in dets_by_frame and tail_rgb is not None:
            ds = filter_inanimate_false_positive_detections(tail_rgb, detector.detect(tail_rgb))
            dets_by_frame[last_idx] = ds
            if len(ds) == 1 and ds[0].iod >= 20.0 and abs(ds[0].roll_deg) <= 22.0 and ds[0].yaw_ratio <= 0.45:
                ac = warp_canonical(tail_rgb, ds[0].left_eye, ds[0].right_eye, size=64)
                cand_upper = (
                    0.299 * ac[12:38, 10:54, 0] + 0.587 * ac[12:38, 10:54, 1] + 0.114 * ac[12:38, 10:54, 2]
                ).astype(np.float32)
                cand_upper.setflags(write=False)
                anchor_candidates.append((last_idx, _anchor_pose_quality(ds[0]), cand_upper))

        # Pass 1 后处理：抑制离散瞬态幽灵多脸关键帧（保持远景持续真旁人 100% 触发 multi_face）
        _suppress_transient_ghost_multiface(dets_by_frame, total_frames)

        # 预插值关键帧 5 点地标；若相邻关键帧出现多人则标记需精确单帧复核
        raw_dets_base: list[FaceDetection | None] = [None] * total_frames
        frame_face_counts_base = [0] * total_frames
        need_mid_check: set[int] = set()
        for i in range(total_frames):
            if i in dets_by_frame:
                ds = dets_by_frame[i]
                frame_face_counts_base[i] = len(ds)
                if len(ds) == 1:
                    raw_dets_base[i] = ds[0]
            else:
                prev_i = (i // stride) * stride
                next_i = min(total_frames - 1, prev_i + stride)
                dp = dets_by_frame.get(prev_i, [])
                dn = dets_by_frame.get(next_i, [])
                if len(dp) >= 2 or len(dn) >= 2:
                    need_mid_check.add(i)
                elif len(dp) == 1 and len(dn) == 1 and next_i > prev_i:
                    t = (i - prev_i) / float(next_i - prev_i)
                    a, b = dp[0], dn[0]
                    lerp2 = lambda p, q: (p[0] * (1.0 - t) + q[0] * t, p[1] * (1.0 - t) + q[1] * t)
                    le, re = lerp2(a.left_eye, b.left_eye), lerp2(a.right_eye, b.right_eye)
                    frame_face_counts_base[i] = 1
                    raw_dets_base[i] = FaceDetection(
                        box=tuple(a.box[k] * (1.0 - t) + b.box[k] * t for k in range(4)),  # type: ignore[arg-type]
                        left_eye=le, right_eye=re,
                        nose_tip=lerp2(a.nose_tip, b.nose_tip),
                        mouth_left=lerp2(a.mouth_left, b.mouth_left),
                        mouth_right=lerp2(a.mouth_right, b.mouth_right),
                        iod=float(np.hypot(re[0] - le[0], re[1] - le[1])),
                        roll_deg=float(np.degrees(np.arctan2(re[1] - le[1], re[0] - le[0]))),
                        yaw_ratio=a.yaw_ratio * (1.0 - t) + b.yaw_ratio * t,
                        score=min(a.score, b.score),
                    )
                elif len(dp) == 1:
                    frame_face_counts_base[i] = 1
                    raw_dets_base[i] = dp[0]
                elif len(dn) == 1:
                    frame_face_counts_base[i] = 1
                    raw_dets_base[i] = dn[0]

        # 眨眼单帧眼距（iod）5 帧时序中值稳像：在进入第二遍 warp_canonical 与 NCC 判定前修正单帧眨眼缩点，不破坏平滑推拉镜头
        orig_dets = list(raw_dets_base)
        for i in range(total_frames):
            d = orig_dets[i]
            if frame_face_counts_base[i] != 1 or d is None or d.iod <= 1e-3:
                continue
            mid_i_x = 0.5 * (d.left_eye[0] + d.right_eye[0])
            mid_i_y = 0.5 * (d.left_eye[1] + d.right_eye[1])
            nbr_iods: list[float] = []
            for j in range(max(0, i - 2), min(total_frames, i + 3)):
                dj = orig_dets[j]
                if frame_face_counts_base[j] != 1 or dj is None or dj.iod <= 1e-3:
                    continue
                mid_j_x = 0.5 * (dj.left_eye[0] + dj.right_eye[0])
                mid_j_y = 0.5 * (dj.left_eye[1] + dj.right_eye[1])
                if float(np.hypot(mid_j_x - mid_i_x, mid_j_y - mid_i_y)) < 0.25 * d.iod:
                    nbr_iods.append(dj.iod)
            if len(nbr_iods) >= 3:
                med_iod = float(np.median(nbr_iods))
                rel_dev = abs(d.iod - med_iod) / max(med_iod, 1e-3)
                if 0.06 < rel_dev < 0.28:
                    le_arr = np.array(d.left_eye, dtype=np.float64)
                    re_arr = np.array(d.right_eye, dtype=np.float64)
                    mid = 0.5 * (le_arr + re_arr)
                    u = (re_arr - le_arr) / max(d.iod, 1e-3)
                    le_init = mid - 0.5 * med_iod * u
                    re_init = mid + 0.5 * med_iod * u
                    raw_dets_base[i] = FaceDetection(
                        box=d.box,
                        left_eye=(float(le_init[0]), float(le_init[1])),
                        right_eye=(float(re_init[0]), float(re_init[1])),
                        nose_tip=d.nose_tip,
                        mouth_left=d.mouth_left,
                        mouth_right=d.mouth_right,
                        iod=med_iod,
                        roll_deg=d.roll_deg,
                        yaw_ratio=d.yaw_ratio,
                        score=d.score,
                        backend=d.backend,
                    )

        pass1 = {
            "fps": fps,
            "w": w,
            "h": h,
            "total_frames": total_frames,
            "any_multi": any(len(ds) >= 2 for ds in dets_by_frame.values()),
            "anchor_candidates": anchor_candidates,
            "raw_dets_base": raw_dets_base,
            "frame_face_counts_base": frame_face_counts_base,
            "need_mid_check": frozenset(need_mid_check),
        }
        if pass1_store is not None and pass1_key is not None:
            if len(pass1_store) >= 4:
                pass1_store.pop(next(iter(pass1_store)))
            pass1_store[pass1_key] = pass1

    fps = pass1["fps"]
    w = pass1["w"]
    h = pass1["h"]
    total_frames = pass1["total_frames"]
    if total_frames == 0:
        return [], [], reference_upper_y, fps, w, h

    anchor_idx, anchor_upper_y = select_medoid_anchor(
        pass1["anchor_candidates"],
        reference_upper_y=reference_upper_y,
    )

    if anchor_upper_y is None:
        any_multi = pass1["any_multi"]
        st = "multi_face" if any_multi else "no_face"
        fc = 2 if any_multi else 0
        return [FrameTrack(frame_idx=i, status=st, face_count=fc) for i in range(total_frames)], [None] * total_frames, reference_upper_y, fps, w, h

    ref_template = _normalize_track_upper_template(reference_upper_y) if reference_upper_y is not None else anchor_upper_y
    pass2_key = (pass1_key, anchor_idx) if pass1_key is not None else None
    pass2_store = session_cache.setdefault("pass2", {}) if session_cache is not None else None
    pass2 = pass2_store.get(pass2_key) if (pass2_store is not None and pass2_key is not None) else None

    if pass2 is None:
        # 切换新语料或新锚点前同步清空旧 Pass2 与关联 mouth_bank，杜绝新旧两位说话人 30-39 MB 标准脸短暂重叠驻留。
        if pass2_store is not None:
            pass2_store.clear()
        if session_cache is not None:
            mouth_store = session_cache.get("mouth_bank")
            if isinstance(mouth_store, dict):
                mouth_store.clear()
        raw_dets = list(pass1["raw_dets_base"])
        frame_face_counts = list(pass1["frame_face_counts_base"])
        need_mid_check = pass1["need_mid_check"]

        # 第二遍流式扫描（仍仅驻留单帧原图）：亚像素刚性上半脸稳像 + 仅保留 192x192 uint8 标准脸裁片
        coords = np.zeros((total_frames, 4), dtype=np.float64)
        valid_pose = np.zeros(total_frames, dtype=bool)
        canon_uint8_raw: list[np.ndarray | None] = [None] * total_frames
        upper_y_all: list[np.ndarray | None] = [None] * total_frames
        local_nccs = np.zeros(total_frames, dtype=np.float32)

        for i, rgb in iter_video_frames(video_path, start_frame=start_frame, max_frames=total_frames):
            if i in need_mid_check:
                ds_mid = filter_inanimate_false_positive_detections(rgb, detector.detect(rgb))
                frame_face_counts[i] = len(ds_mid)
                if len(ds_mid) == 1:
                    raw_dets[i] = ds_mid[0]
            d = raw_dets[i]
            if d is None or frame_face_counts[i] != 1:
                continue
            r_le, r_re, _ = _refine_upper_face_translation(rgb, anchor_upper_y, d.left_eye, d.right_eye, search_px=2.5)
            coords[i] = [r_le[0], r_le[1], r_re[0], r_re[1]]
            valid_pose[i] = True
            can = warp_canonical(rgb, r_le, r_re, size=CANON_SIZE)
            can_u8 = np.clip(np.round(can), 0, 255).astype(np.uint8)
            can_u8.setflags(write=False)
            canon_uint8_raw[i] = can_u8
            # 用 64x64 降采样计算刚性上半脸 NCC（与模板同尺度）
            can64 = can[::3, ::3]
            cy64 = 0.299 * can64[..., 0] + 0.587 * can64[..., 1] + 0.114 * can64[..., 2]
            upper_y = cy64[12:38, 10:54].astype(np.float32, copy=True)
            upper_y.setflags(write=False)
            upper_y_all[i] = upper_y
            local_nccs[i] = ncc(upper_y, anchor_upper_y)

        # 3-frame 轻量平滑眼坐标供最终投影稳定（保留真实头动与缩放）
        if np.sum(valid_pose) >= 3:
            sm = coords.copy()
            for i in range(1, total_frames - 1):
                if valid_pose[i - 1] and valid_pose[i] and valid_pose[i + 1]:
                    sm[i] = 0.22 * coords[i - 1] + 0.56 * coords[i] + 0.22 * coords[i + 1]
            coords = sm

        coords.setflags(write=False)
        valid_pose.setflags(write=False)
        local_nccs.setflags(write=False)
        pass2 = {
            "coords": coords,
            "valid_pose": valid_pose,
            "canon_uint8_raw": canon_uint8_raw,
            "upper_y_all": upper_y_all,
            "local_nccs": local_nccs,
            "frame_face_counts": frame_face_counts,
            "raw_dets": raw_dets,
        }
        if pass2_store is not None and pass2_key is not None:
            pass2_store[pass2_key] = pass2

    if session_cache is not None and pass2_key is not None:
        session_cache["last_pass2_key"] = pass2_key

    coords = pass2["coords"]
    valid_pose = pass2["valid_pose"]
    canon_uint8_raw = pass2["canon_uint8_raw"]
    upper_y_all = pass2["upper_y_all"]
    local_nccs = pass2["local_nccs"]
    frame_face_counts = pass2["frame_face_counts"]
    raw_dets = pass2["raw_dets"]

    same_ref = ref_template is anchor_upper_y
    tracks: list[FrameTrack] = []
    canon_uint8: list[np.ndarray | None] = [None] * total_frames
    i_nccs = np.zeros(total_frames, dtype=np.float32)
    for i in range(total_frames):
        fc = frame_face_counts[i]
        if fc >= 2:
            tracks.append(FrameTrack(frame_idx=i, status="multi_face", face_count=fc))
            continue
        d = raw_dets[i]
        can_u8 = canon_uint8_raw[i]
        upper_y = upper_y_all[i]
        if d is None or not valid_pose[i] or can_u8 is None or upper_y is None:
            tracks.append(FrameTrack(frame_idx=i, status="no_face", face_count=0))
            continue
        le = (float(coords[i, 0]), float(coords[i, 1]))
        re = (float(coords[i, 2]), float(coords[i, 3]))
        iod = float(np.hypot(re[0] - le[0], re[1] - le[1]))
        roll = float(np.degrees(np.arctan2(re[1] - le[1], re[0] - le[0])))
        l_ncc = float(local_nccs[i])
        i_ncc = l_ncc if same_ref else float(ncc(upper_y, ref_template))
        i_nccs[i] = i_ncc

        if iod < 20.0 or abs(roll) > 22.0 or d.yaw_ratio > 0.45:
            tracks.append(
                FrameTrack(
                    frame_idx=i, status="pose_out_of_range", face_count=1,
                    left_eye=le, right_eye=re, nose_tip=d.nose_tip,
                    mouth_left=d.mouth_left, mouth_right=d.mouth_right,
                    iod=iod, roll_deg=roll, yaw_proxy=d.yaw_ratio, upper_ncc=l_ncc,
                )
            )
            continue
        if l_ncc < 0.46 or i_ncc < 0.44:
            tracks.append(
                FrameTrack(
                    frame_idx=i, status="identity_mismatch" if l_ncc >= 0.46 else "no_face",
                    face_count=1 if l_ncc >= 0.46 else 0,
                    left_eye=le, right_eye=re, nose_tip=d.nose_tip,
                    mouth_left=d.mouth_left, mouth_right=d.mouth_right,
                    iod=iod, roll_deg=roll, yaw_proxy=d.yaw_ratio, upper_ncc=min(l_ncc, i_ncc),
                )
            )
            continue
        canon_uint8[i] = can_u8
        tracks.append(
            FrameTrack(
                frame_idx=i, status="tracked", face_count=1,
                left_eye=le, right_eye=re, nose_tip=d.nose_tip,
                mouth_left=d.mouth_left, mouth_right=d.mouth_right,
                iod=iod, roll_deg=roll, yaw_proxy=d.yaw_ratio,
                upper_ncc=min(l_ncc, i_ncc),
                confidence=float(np.clip(0.55 * d.score + 0.45 * min(l_ncc, i_ncc), 0.0, 1.0)),
                weight=1.0,
            )
        )

    # 桥接同人 1~5 帧短眨眼/眯眼微笑引起的短暂低 NCC 抖动（长于 5 帧、异人或遮眼 100% 维持原拦截）
    _bridge_short_blink_tracks(
        tracks=tracks,
        canon_uint8=canon_uint8,
        canon_uint8_raw=canon_uint8_raw,
        raw_dets=raw_dets,
        frame_face_counts=frame_face_counts,
        coords=coords,
        valid_pose=valid_pose,
        local_nccs=local_nccs,
        i_nccs=i_nccs,
        max_blink_len=5,
    )
    return tracks, canon_uint8, anchor_upper_y, fps, w, h


@dataclass
class MouthCalibration:
    cx: float
    cy: float
    nose_y: float
    rx: float
    ry_up: float
    ry_dn: float
    ring_median_rgb: np.ndarray
    ring_mask: np.ndarray
    synth_mask: np.ndarray
    inner_mask: np.ndarray
    plane_basis_ring: np.ndarray  # [K, 3] = [x, y, 1] 预计算 2D 光照平面最小二乘基
    plane_pinv_ring: np.ndarray   # [3, K] 伪逆（加速逐帧无缝光照拟合）
    grid_x_norm: np.ndarray       # [192, 192]
    grid_y_norm: np.ndarray       # [192, 192]
    ring_w: np.ndarray | None = None       # 预转 float32 边界环权重
    ring_w_blur: np.ndarray | None = None  # 预计算常量 sigma=16 边界环高斯权重
    upper_soft_mask: np.ndarray | None = None  # 大幅闭唇/压唇压缩帧专用的上唇-人中柔化羽化掩膜（严格止于鼻孔下方）


def calibrate_canonical_mouth(
    canon_frames_u8: list[np.ndarray],
    tracks: list[FrameTrack],
) -> MouthCalibration:
    """
    结合 YuNet 五点地标（鼻尖 + 左右嘴角）标定标准口部掩膜：
      - 核心实心区 (alpha=1.0, r<=0.72) 完整覆盖最大咧嘴嘴角与下巴轻微下移，彻底杜绝嘴角残影；
      - 过渡羽化区 (0.72<r<1.0) 严格落于光滑脸颊/人中/下巴皮肤上，绝不碰鼻尖、眼部与衣领。
    """
    # 抽样至多 60 帧求参考中值图（省内存且抗异常帧）
    step = max(1, len(canon_frames_u8) // 60)
    sample = np.stack([f.astype(np.float32) for f in canon_frames_u8[::step]], axis=0)
    median_rgb = np.median(sample, axis=0).astype(np.float32)

    mxs, mys, mws, nys = [], [], [], []
    for tr in tracks:
        if tr.status != "tracked" or tr.left_eye is None or tr.right_eye is None:
            continue
        if tr.nose_tip and tr.mouth_left and tr.mouth_right:
            pts_x = np.array([tr.nose_tip[0], tr.mouth_left[0], tr.mouth_right[0]], dtype=np.float32)
            pts_y = np.array([tr.nose_tip[1], tr.mouth_left[1], tr.mouth_right[1]], dtype=np.float32)
            cx, cy = frame_to_canon_xy(pts_x, pts_y, tr.left_eye, tr.right_eye, size=CANON_SIZE)
            nys.append(float(cy[0]))
            mxs.append(0.5 * (float(cx[1]) + float(cx[2])))
            mys.append(0.5 * (float(cy[1]) + float(cy[2])))
            mws.append(float(np.hypot(cx[2] - cx[1], cy[2] - cy[1])))

    if mxs:
        mx = float(np.clip(np.median(mxs), 82.0, 110.0))
        my = float(np.clip(np.median(mys), 122.0, 152.0))
        # 用 P90 嘴宽确保实心核包住全段最宽笑容的嘴角，绝不在过渡带露出原帧嘴角残影！
        mw = float(np.clip(np.percentile(mws, 90), 38.0, 62.0))
        nose_y = float(np.clip(np.median(nys), 92.0, my - 16.0))
    else:
        mx, my, mw, nose_y = 96.0, 137.0, 48.0, 108.0

    # 宽核紧界：核心半径 0.72*rx >= 0.66*mw > 0.50*mw（嘴角外留足安全边距）；上沿严格位于鼻孔下（>=nose_y+10.5）杜绝双鼻孔残影
    rx = float(np.clip(mw * 0.94, 38.0, 48.0))
    ry_up = float(np.clip(my - (nose_y + 10.5), 11.0, 18.0))
    ry_dn = float(np.clip(min(34.0, 180.0 - my), 22.0, 34.0))

    gy, gx = np.mgrid[0:CANON_SIZE, 0:CANON_SIZE].astype(np.float32)
    dy = gy - my
    dx = gx - mx
    ry_eff = np.where(dy < 0.0, ry_up, ry_dn)
    rad_norm = np.hypot(dx / rx, dy / ry_eff)

    synth_mask = np.where(
        rad_norm <= 0.72,
        1.0,
        np.where(rad_norm >= 1.0, 0.0, 0.5 * (1.0 + np.cos(np.pi * (rad_norm - 0.72) / 0.28))),
    ).astype(np.float32)

    # 大幅闭唇/压唇压缩帧专用上唇柔化掩膜：仅向上扩充实心核并柔化上唇至人中过渡带，严守鼻孔下安全线且不模糊唇缘/牙齿
    ry_up_ext = float(np.clip(min(ry_up + 4.5, my - (nose_y + 7.5)), ry_up, 22.5))
    ry_eff_soft = np.where(dy < 0.0, ry_up_ext, ry_dn)
    rad_soft = np.hypot(dx / rx, dy / ry_eff_soft)
    core_soft = np.where(dy < 0.0, 0.74, 0.72)
    upper_raw = np.where(
        rad_soft <= core_soft,
        1.0,
        np.where(rad_soft >= 1.0, 0.0, 0.5 * (1.0 + np.cos(np.pi * (rad_soft - core_soft) / np.maximum(1.0 - core_soft, 1e-3)))),
    ).astype(np.float32)
    upper_blur = gaussian_blur_separable(upper_raw, 1.8)
    upper_blend_w = np.clip((-dy) / max(ry_up * 0.45, 4.0), 0.0, 1.0)
    upper_soft = np.where(
        dy < 0.0,
        np.maximum(upper_raw * (1.0 - 0.5 * upper_blend_w) + upper_blur * (0.5 * upper_blend_w), synth_mask),
        synth_mask,
    )
    nose_guard = np.clip((gy - (nose_y + 7.2)) / 2.8, 0.0, 1.0)
    upper_soft_mask = np.where(dy < 0.0, upper_soft * nose_guard, synth_mask)
    upper_soft_mask = np.where(upper_soft_mask < 0.015, 0.0, np.clip(upper_soft_mask, 0.0, 1.0)).astype(np.float32)

    # 外围纯皮肤边界环（用于 2D 光照平面拟合与遮挡检测：落在脸颊、人中与下巴皮肤上）
    ring_mask = (
        (rad_norm >= 0.86)
        & (rad_norm <= 1.24)
        & (gy >= max(98.0, nose_y + 1.0))
        & (gy <= 185.0)
        & (gx >= 30.0)
        & (gx <= 162.0)
    )
    inner_mask = np.hypot(dx / max(20.0, mw * 0.56), dy / 16.0) <= 1.0

    gx_n = (dx / max(rx, 1.0)).astype(np.float32)
    gy_n = (dy / max(0.5 * (ry_up + ry_dn), 1.0)).astype(np.float32)
    basis = np.stack([gx_n[ring_mask], gy_n[ring_mask], np.ones(int(np.sum(ring_mask)), dtype=np.float32)], axis=1)
    pinv = np.linalg.pinv(basis).astype(np.float32)
    ring_w = ring_mask.astype(np.float32)
    ring_w_blur = gaussian_blur_separable(ring_w, 16.0) + 1e-5

    return MouthCalibration(
        cx=mx,
        cy=my,
        nose_y=nose_y,
        rx=rx,
        ry_up=ry_up,
        ry_dn=ry_dn,
        ring_median_rgb=median_rgb,
        ring_mask=ring_mask,
        synth_mask=synth_mask,
        inner_mask=inner_mask,
        plane_basis_ring=basis,
        plane_pinv_ring=pinv,
        grid_x_norm=gx_n,
        grid_y_norm=gy_n,
        ring_w=ring_w,
        ring_w_blur=ring_w_blur,
        upper_soft_mask=upper_soft_mask,
    )


def detect_mouth_occlusion(
    canon_rgb: np.ndarray,
    calib: MouthCalibration,
) -> tuple[float, np.ndarray]:
    """
    区分正常说话（含大张嘴、露齿、下巴微动）与真正异物遮挡（手、话筒、杯子、挡条）。
    绝不因正常张嘴暗腔或轻微下巴阴影误触发假遮挡。
    """
    ref = calib.ring_median_rgb
    ring = calib.ring_mask
    cur_f = canon_rgb.astype(np.float32)
    cur_ring = cur_f[ring]
    ref_ring = ref[ring]
    gain = np.clip(np.mean(cur_ring, axis=0) / np.maximum(np.mean(ref_ring, axis=0), 10.0), 0.72, 1.38)
    adj_ref = np.clip(ref * gain[None, None, :], 0.0, 255.0)

    cur_y, cur_cb, cur_cr = rgb_to_ycbcr(cur_f)
    ref_y, ref_cb, ref_cr = rgb_to_ycbcr(adj_ref)
    cheek_y = float(np.mean(ref_y[ring]))
    cheek_cr = float(np.mean(ref_cr[ring]))

    chroma_diff = np.hypot(cur_cb - ref_cb, cur_cr - ref_cr)
    rgb_diff = np.mean(np.abs(cur_f - adj_ref), axis=2)

    # 1) 嘴外皮肤边界环（脸颊/人中/下巴侧）异物：需显著色偏或大幅暗/亮异物覆盖相当比例，忽略轻微下巴阴影
    ring_foreign = (rgb_diff > 48.0) | (chroma_diff > 22.0)
    occ_ring_frac = float(np.mean(ring_foreign[ring]))

    # 2) 口内非正常口腔异物（排除口腔暗腔、白牙与红唇）
    is_dark_cavity = (cur_y < cheek_y - 30.0) & (np.abs(cur_cb - 128.0) < 16.0) & (cur_cr < 156.0)
    is_teeth = (cur_y > cheek_y - 24.0) & (np.abs(cur_cb - 128.0) < 15.0) & (np.abs(cur_cr - 128.0) < 15.0)
    is_lip = cur_cr > cheek_cr + 3.5
    foreign_inner = (rgb_diff > 54.0) & (~is_dark_cavity) & (~is_teeth) & (~is_lip)
    zone = calib.synth_mask > 0.10
    occ_inner_frac = float(np.mean(foreign_inner[zone]))

    # 3) 唇红信号彻底消失（如浅色手掌或灰色话筒海绵完全盖住双唇）
    ref_lip_cr = float(np.percentile(ref_cr[calib.inner_mask], 92)) - cheek_cr
    cur_lip_cr = float(np.percentile(cur_cr[calib.inner_mask], 92)) - float(np.mean(cur_cr[ring]))
    lip_vanish = 0.85 if (ref_lip_cr > 7.5 and cur_lip_cr < ref_lip_cr * 0.22) else 0.0

    # 4) 大面积边界环均值跳变（整条黑/灰物体横穿下脸）
    ring_l1 = float(np.mean(rgb_diff[ring]))
    occ_score = float(
        np.clip(
            max(
                (ring_l1 - 30.0) / 26.0,
                occ_ring_frac * 3.0,
                occ_inner_frac * 2.5,
                lip_vanish,
            ),
            0.0,
            1.0,
        )
    )
    foreign_map = ((ring_foreign & ring) | (foreign_inner & zone)).astype(np.float32)
    foreign_soft = gaussian_blur_separable(foreign_map, 2.5)
    keep_map = np.clip(1.0 - foreign_soft * 2.0, 0.0, 1.0).astype(np.float32)
    return occ_score, keep_map


def extract_mouth_descriptor(
    canon_rgb: np.ndarray,
    calib: MouthCalibration,
    track: FrameTrack | None = None,
) -> dict[str, Any]:
    """从标准脸口区提取真实物理嘴型指标（自适应口心 + 无重叠腔体优先上下唇定位，杜绝大张嘴归零）。"""
    can_f = canon_rgb.astype(np.float32)
    mx, my = int(round(calib.cx)), int(round(calib.cy))
    x0, x1 = max(0, mx - 38), min(CANON_SIZE, mx + 38)
    y0, y1 = max(0, my - 22), min(CANON_SIZE, my + 30)
    patch = can_f[y0:y1, x0:x1]
    py, pcb, pcr = rgb_to_ycbcr(patch)

    ring = calib.ring_mask
    cheek_y = float(np.mean(0.299 * can_f[ring, 0] + 0.587 * can_f[ring, 1] + 0.114 * can_f[ring, 2]))
    cheek_cr = float(np.mean(128.0 + 0.5 * can_f[ring, 0] - 0.418688 * can_f[ring, 1] - 0.081312 * can_f[ring, 2]))
    ring_mean_rgb = np.mean(can_f[ring], axis=0).astype(np.float32)

    ph, pw = py.shape
    cx_p = pw // 2

    # 单帧自适应口心纵坐标：跟随左右嘴角地标上下移动（仰头/微笑/大张嘴下颌下移）
    frame_my = float(calib.cy)
    frame_nose_y = float(calib.nose_y)
    yu_lip_w: float | None = None
    if track is not None and track.left_eye and track.right_eye and track.mouth_left and track.mouth_right:
        mcx, mcy = frame_to_canon_xy(
            np.array([track.mouth_left[0], track.mouth_right[0]], dtype=np.float32),
            np.array([track.mouth_left[1], track.mouth_right[1]], dtype=np.float32),
            track.left_eye,
            track.right_eye,
            size=CANON_SIZE,
        )
        frame_my = float(np.clip(0.5 * (float(mcy[0]) + float(mcy[1])), calib.cy - 8.0, calib.cy + 10.0))
        yu_lip_w = float(np.hypot(mcx[1] - mcx[0], mcy[1] - mcy[0]))
        if track.nose_tip is not None:
            _, ncy = frame_to_canon_xy(
                np.array([track.nose_tip[0]], dtype=np.float32),
                np.array([track.nose_tip[1]], dtype=np.float32),
                track.left_eye,
                track.right_eye,
                size=CANON_SIZE,
            )
            frame_nose_y = float(ncy[0])
    cy_p = int(np.clip(round(frame_my - y0), 1, max(1, ph - 2)))

    cr_excess = pcr - cheek_cr
    lip_thr = max(6.5, float(np.percentile(cr_excess, 84)) * 0.58)
    lip_mask = cr_excess >= lip_thr

    mid_band = lip_mask[max(0, cy_p - 14):min(ph, cy_p + 18), :]
    col_hits = np.nonzero(np.sum(mid_band, axis=0) >= 2)[0]
    px_lip_w = float(col_hits[-1] - col_hits[0] + 1) if len(col_hits) >= 2 else 26.0
    lip_w = 0.65 * px_lip_w + 0.35 * (yu_lip_w if yu_lip_w is not None else px_lip_w)

    c0, c1 = max(0, cx_p - 14), min(pw, cx_p + 14)
    center_cr = np.mean(cr_excess[:, c0:c1], axis=1)
    center_y = py[:, c0:c1]
    center_cb = pcb[:, c0:c1]
    center_cr2 = pcr[:, c0:c1]

    # 腔体优先直测：仅在中心窄唇带与红唇包络（或紧界）内检测真正深暗腔与严格消色差白牙，杜绝嘴角/人中/下巴皮肤与阴影误判
    w_center = c1 - c0
    nc0 = max(0, (cx_p - 10) - c0)
    nc1 = min(w_center, (cx_p + 10) - c0)
    tc0 = max(0, (cx_p - 9) - c0)
    tc1 = min(w_center, (cx_p + 9) - c0)

    nose_floor = min(max(0, cy_p - 6), max(0, int(round(frame_nose_y + 6.0 - y0))))
    lip_v0 = max(0, cy_p - 15, nose_floor)
    lip_v1 = min(ph, cy_p + 22)
    tight_v0 = max(0, cy_p - 9, nose_floor)
    tight_v1 = min(ph, cy_p + 14)

    lip_env = np.zeros(ph, dtype=bool)
    lip_row_hits = np.empty(0, dtype=np.int64)
    if lip_v1 > lip_v0 and nc1 > nc0:
        narrow_cr = cr_excess[lip_v0:lip_v1, c0 + nc0 : c0 + nc1]
        lip_row_thr = max(4.5, float(np.percentile(narrow_cr, 80)) * 0.45)
        lip_row_hits = np.nonzero(np.sum(narrow_cr >= lip_row_thr, axis=1) >= 4)[0] + lip_v0
        if lip_row_hits.size >= 2 and int(lip_row_hits[-1] - lip_row_hits[0]) >= 3:
            lip_env[int(lip_row_hits[0]) + 1 : int(lip_row_hits[-1])] = True

    dark_row_zone = np.zeros(ph, dtype=bool)
    if np.any(lip_env) and (
        int(lip_row_hits[-1] - lip_row_hits[0]) >= 5
        or (int(lip_row_hits[0]) <= cy_p <= int(lip_row_hits[-1]))
    ):
        dark_row_zone = lip_env
    elif tight_v1 > tight_v0:
        dark_row_zone[tight_v0:tight_v1] = True

    dark_cand_rows = np.zeros(ph, dtype=bool)
    if nc1 > nc0:
        dark_cand_px = (
            (center_y[:, nc0:nc1] < cheek_y - 40.0)
            & (np.abs(center_cb[:, nc0:nc1] - 128.0) < 16.0)
            & (center_cr2[:, nc0:nc1] < cheek_cr + 6.0)
        )
        dark_cand_rows = dark_row_zone & (np.sum(dark_cand_px, axis=1) >= 4)

    teeth_cand_rows = np.zeros(ph, dtype=bool)
    if tc1 > tc0 and np.any(lip_env):
        # 仅允许严格低于肤色红度（cheek_cr - 5.5）的消色差白牙在红唇包络内辅助撑开 r_up/r_lo，严禁普通皮肤触发
        teeth_cand_px = (
            (center_y[:, tc0:tc1] > cheek_y - 12.0)
            & (center_cr2[:, tc0:tc1] < cheek_cr - 5.5)
            & (np.abs(center_cb[:, tc0:tc1] - 128.0) < 10.0)
        )
        teeth_cand_rows = lip_env & (np.sum(teeth_cand_px, axis=1) >= 4)

    open_cand_rows = np.nonzero(dark_cand_rows | teeth_cand_rows)[0]

    if open_cand_rows.size >= 1:
        open_r0 = int(open_cand_rows[0])
        open_r1 = int(open_cand_rows[-1])
        if open_r0 > 0:
            up_start = max(0, open_r0 - 10)
            up_slice = center_cr[up_start:open_r0]
            r_up = up_start + int(np.argmax(up_slice))
        else:
            r_up = 0
        if open_r1 + 1 < ph:
            lo_start = open_r1 + 1
            lo_end = min(ph, open_r1 + 12)
            lo_slice = center_cr[lo_start:lo_end]
            r_lo = lo_start + int(np.argmax(lo_slice))
        else:
            r_lo = ph - 1
    else:
        up_start = max(0, cy_p - 14)
        up_end = max(up_start + 1, cy_p)
        lo_start = min(ph - 1, cy_p + 1)
        lo_end = min(ph, cy_p + 16)
        up_slice = center_cr[up_start:up_end]
        lo_slice = center_cr[lo_start:lo_end]
        r_up = up_start + int(np.argmax(up_slice)) if up_slice.size else max(0, cy_p - 4)
        r_lo = lo_start + int(np.argmax(lo_slice)) if lo_slice.size else min(ph - 1, cy_p + 4)

    lip_h = float(max(3.0, r_lo - r_up + 1))

    # 最终暗腔与白牙严格只在上下红唇之间的 inner_band（r_up + 1 : r_lo）内统计，杜绝唇外皮肤/阴影污染
    inner_band = np.zeros_like(center_y, dtype=bool)
    if r_lo - r_up >= 2:
        inner_band[r_up + 1 : r_lo, :] = True

    dark_cavity = (
        inner_band
        & (center_y < cheek_y - 36.0)
        & (np.abs(center_cb - 128.0) < 18.0)
        & (center_cr2 < cheek_cr + 8.0)
    )
    adj_cav_row = np.zeros(ph, dtype=bool)
    cav_rows = np.nonzero(np.sum(dark_cavity, axis=1) >= 2)[0]
    for r in cav_rows:
        adj_cav_row[max(0, int(r) - 3) : min(ph, int(r) + 4)] = True

    teeth_col_mask = np.zeros(w_center, dtype=bool)
    teeth_col_mask[tc0:tc1] = True
    teeth_strict = (
        (center_y > cheek_y - 18.0)
        & (center_cr2 < cheek_cr - 3.5)
        & (np.abs(center_cb - 128.0) < 12.0)
    )
    teeth_adj = (
        adj_cav_row[:, None]
        & (center_y > cheek_y - 18.0)
        & (center_cr2 < cheek_cr + 1.0)
        & (np.abs(center_cb - 128.0) < 11.0)
    )
    teeth_mask = inner_band & teeth_col_mask[None, :] & (teeth_strict | teeth_adj)
    open_mask = dark_cavity | teeth_mask
    cavity_frac = float(np.sum(dark_cavity)) / max(float(center_y.size), 1.0)
    teeth_frac = float(np.sum(teeth_mask)) / max(float(center_y.size), 1.0)

    open_rows = np.nonzero(np.sum(open_mask, axis=1) >= 3)[0]
    inner_open_h = float(open_rows[-1] - open_rows[0] + 1) if len(open_rows) >= 1 else 0.0
    open_cols = np.nonzero(np.sum(open_mask, axis=0) >= 1)[0]
    inner_open_w = float(open_cols[-1] - open_cols[0] + 1) if len(open_cols) >= 1 else 0.0

    ys_e = np.linspace(0, ph - 1, 16, dtype=np.float32)
    xs_e = np.linspace(0, pw - 1, 24, dtype=np.float32)
    gxe, gye = np.meshgrid(xs_e, ys_e)
    emb_patch = sample_bilinear(patch, gxe, gye)
    emb_y = 0.299 * emb_patch[..., 0] + 0.587 * emb_patch[..., 1] + 0.114 * emb_patch[..., 2]
    emb_y = (emb_y - float(np.mean(emb_y))) / max(float(np.std(emb_y)), 8.0)

    return {
        "cavity": cavity_frac,
        "teeth": teeth_frac,
        "lip_h": lip_h,
        "lip_w": lip_w,
        "inner_h": inner_open_h,
        "inner_w": inner_open_w,
        "aspect": lip_w / max(lip_h, 3.0),
        "lip_cy": 0.5 * (r_up + r_lo),
        "emb": emb_y.ravel().astype(np.float32),
        "ring_rgb": ring_mean_rgb,
    }


def prepare_mouth_layer(
    target_canon: np.ndarray,
    donor_canon: np.ndarray,
    calib: MouthCalibration,
    frame_weight: float,
    keep_map: np.ndarray | None = None,
    prev_donor_canon: np.ndarray | None = None,
    jump_blend: float = 0.0,
    compression_strength: float = 0.0,
) -> tuple[np.ndarray, np.ndarray, float]:
    """
    YCbCr 2D 方向光照平面拟合 + 柔和低频边界补偿 + 单掩膜宽核无缝融合：
      - 杜绝高/低频掩膜错配引起的牙齿模糊缩团；
      - 杜绝跨帧大幅移位裁断嘴角引起的双嘴角残影；
      - 精确匹配左右/上下方向性布光梯度，消除中段合成缝；
      - 当原片张口度显著大于目标闭唇/小口型（compression_strength > 0）时，
        平滑启用上唇-人中柔化过渡带并剔除上环中侵入的抬升上唇像素对肤色残差的污染，消除上唇双线/浅凹痕。
    """
    target_f = target_canon.astype(np.float32)
    if frame_weight <= 1e-4:
        return target_f, np.zeros((CANON_SIZE, CANON_SIZE), dtype=np.float32), 0.0

    donor_f = donor_canon.astype(np.float32)
    if prev_donor_canon is not None and jump_blend > 1e-3:
        donor_f = (1.0 - jump_blend) * donor_f + jump_blend * prev_donor_canon.astype(np.float32)

    comp_s = float(np.clip(compression_strength, 0.0, 1.0))
    ty, tcb, tcr = rgb_to_ycbcr(target_f)
    dy, dcb, dcr = rgb_to_ycbcr(donor_f)
    ring = calib.ring_mask
    pinv = calib.plane_pinv_ring
    gx_n, gy_n = calib.grid_x_norm, calib.grid_y_norm
    ring_w = calib.ring_w if calib.ring_w is not None else ring.astype(np.float32)
    w_blur = calib.ring_w_blur if calib.ring_w_blur is not None else (gaussian_blur_separable(ring_w, 16.0) + 1e-5)

    # 大幅闭唇压唇帧：若原片大笑抬升的上唇/暗腔侵入上边界环，剔除该局部污染像素再拟合光照平面与低频残差
    if comp_s > 0.15:
        lip_intrude = (gy_n < 0.0) & (((tcr - dcr) > 5.0) | ((dy - ty) > 18.0))
        if np.any(lip_intrude & ring):
            clean_ring = ring & (~lip_intrude)
            if int(np.sum(clean_ring)) >= 40:
                ring = clean_ring
                ring_w = clean_ring.astype(np.float32)
                w_blur = gaussian_blur_separable(ring_w, 16.0) + 1e-5
                basis_c = np.stack([gx_n[clean_ring], gy_n[clean_ring], np.ones(int(np.sum(clean_ring)), dtype=np.float32)], axis=1)
                pinv = np.linalg.pinv(basis_c).astype(np.float32)

    def match_channel(t_ch: np.ndarray, d_ch: np.ndarray, max_plane: float, max_res: float) -> np.ndarray:
        diff_r = t_ch[ring] - d_ch[ring]
        # 1) 拟合方向性 2D 线性光照/色偏平面 a*x + b*y + c
        coeff = pinv @ diff_r
        plane = np.clip(coeff[0] * gx_n + coeff[1] * gy_n + coeff[2], -max_plane, max_plane)
        d1 = d_ch + plane
        # 2) 极平滑低频边界残差补偿（仅消除细微局部色阶，不改变口内清晰唇齿纹理）
        res_ring = (t_ch - d1) * ring_w
        res_smooth = np.clip(gaussian_blur_separable(res_ring, 16.0) / w_blur, -max_res, max_res)
        return np.clip(d1 + res_smooth, 0.0, 255.0)

    my = match_channel(ty, dy, max_plane=32.0, max_res=12.0)
    mcb = match_channel(tcb, dcb, max_plane=14.0, max_res=6.0)
    mcr = match_channel(tcr, dcr, max_plane=14.0, max_res=6.0)
    donor_matched = ycbcr_to_rgb(my, mcb, mcr)

    if comp_s > 1e-3 and calib.upper_soft_mask is not None:
        base_mask = (1.0 - comp_s) * calib.synth_mask + comp_s * calib.upper_soft_mask
    else:
        base_mask = calib.synth_mask
    alpha = base_mask * float(frame_weight)
    if keep_map is not None:
        alpha = alpha * keep_map
    alpha = np.clip(alpha, 0.0, 1.0).astype(np.float32)

    # 羽化过渡带接缝 L1 误差（衡量边界皮肤连续性）
    seam_band = (alpha > 0.10) & (alpha < 0.85)
    seam_l1 = float(np.mean(np.abs(donor_matched[seam_band] - target_f[seam_band]))) if np.any(seam_band) else 0.0
    # RGBA 叠层使用直通颜色，羽化权重只在最终与原画合成时应用一次。
    return donor_matched, alpha, seam_l1


def project_canonical_mouth_to_roi(
    donor_canon: np.ndarray,
    alpha_canon: np.ndarray,
    le: tuple[float, float],
    re: tuple[float, float],
    roi_x: int,
    roi_y: int,
    roi_w: int,
    roi_h: int,
) -> np.ndarray:
    """将合成口部逆映射到目标视频 ROI 的 RGBA8 缓冲（口外严格 alpha=0，零外溢）。"""
    yy, xx = np.mgrid[roi_y:roi_y + roi_h, roi_x:roi_x + roi_w].astype(np.float32)
    cx, cy = frame_to_canon_xy(xx, yy, le, re, size=CANON_SIZE)
    inside = (cx >= 1.0) & (cx < CANON_SIZE - 2.0) & (cy >= 1.0) & (cy < CANON_SIZE - 2.0)
    rgba = np.zeros((roi_h, roi_w, 4), dtype=np.uint8)
    if not np.any(inside):
        return rgba
    cxs = cx[inside]
    cys = cy[inside]
    a_val = sample_bilinear(alpha_canon, cxs, cys)
    a_val = np.where(a_val < 0.02, 0.0, a_val)
    rgb_val = sample_bilinear(donor_canon, cxs, cys)
    rgba_flat = np.zeros((cxs.size, 4), dtype=np.uint8)
    rgba_flat[:, :3] = np.clip(np.round(rgb_val), 0, 255).astype(np.uint8)
    rgba_flat[:, 3] = np.clip(np.round(a_val * 255.0), 0, 255).astype(np.uint8)
    rgba[inside] = rgba_flat
    return rgba
