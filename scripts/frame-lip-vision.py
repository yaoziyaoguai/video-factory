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


def filter_inanimate_false_positive_detections(
    rgb: np.ndarray,
    dets: list[FaceDetection],
) -> list[FaceDetection]:
    """
    剔除前景高分主脸旁远景低分非肤色无机圆物（如黄色金属雕塑/圆灯）伪框，
    同时 100% 保留任何人类肤色域次级人脸（哪怕 score=0.65）或 score>=0.72 检测框以严守 multi_face 安全边界。
    """
    if len(dets) <= 1:
        return list(dets)
    ordered = sorted(dets, key=lambda d: d.score, reverse=True)
    d0 = ordered[0]
    if d0.score < 0.85 or d0.iod < 20.0:
        return ordered

    d0_mx = 0.5 * (d0.left_eye[0] + d0.right_eye[0])
    d0_my = 0.5 * (d0.left_eye[1] + d0.right_eye[1])
    kept: list[FaceDetection] = [d0]
    for d in ordered[1:]:
        # 硬红线：只有同时满足低置信度、明显更小、空间分离且双颊非人类肤色全部 4 项才剔除，否则一律保留触发 multi_face
        if d.score >= 0.72:
            kept.append(d)
            continue
        if d.iod >= 0.72 * d0.iod:
            kept.append(d)
            continue
        d_mx = 0.5 * (d.left_eye[0] + d.right_eye[0])
        d_my = 0.5 * (d.left_eye[1] + d.right_eye[1])
        if float(np.hypot(d_mx - d0_mx, d_my - d0_my)) <= 2.2 * d0.iod:
            kept.append(d)
            continue
        can = warp_canonical(rgb, d.left_eye, d.right_eye, size=64)
        cheek = np.concatenate(
            [can[32:44, 10:22].reshape(-1, 3), can[32:44, 42:54].reshape(-1, 3)],
            axis=0,
        )
        _, cb, cr = rgb_to_ycbcr(cheek)
        mean_cb = float(np.mean(cb))
        mean_cr = float(np.mean(cr))
        in_skin_envelope = (96.0 <= mean_cb <= 136.0) and (130.0 <= mean_cr <= 176.0)
        if in_skin_envelope:
            kept.append(d)
    return kept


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
                upper_y = (
                    0.299 * can[12:38, 10:54, 0] + 0.587 * can[12:38, 10:54, 1] + 0.114 * can[12:38, 10:54, 2]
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


def _refine_upper_face_translation(
    rgb: np.ndarray,
    ref_upper_y: np.ndarray,
    init_le: tuple[float, float],
    init_re: tuple[float, float],
    search_px: float = 2.5,
) -> tuple[tuple[float, float], tuple[float, float], float]:
    """在 64x64 刚性上半脸（双眼+鼻梁）做极速亚像素平移与轻量尺度稳像，消除 YuNet 量化微抖与眨眼缩放漂移。"""
    def eval_pose(le: tuple[float, float], re: tuple[float, float]) -> float:
        canon = warp_canonical(rgb, le, re, size=64)
        cy = 0.299 * canon[..., 0] + 0.587 * canon[..., 1] + 0.114 * canon[..., 2]
        return ncc(cy[12:38, 10:54], ref_upper_y)

    le = np.array(init_le, dtype=np.float64)
    re = np.array(init_re, dtype=np.float64)
    best_sc = eval_pose((le[0], le[1]), (re[0], re[1]))
    for step_t in (search_px * 0.55, 0.65):
        for axis in (0, 1):
            for sgn in (-1.0, 1.0):
                d = np.zeros(2, dtype=np.float64)
                d[axis] = sgn * step_t
                sc = eval_pose((le[0] + d[0], le[1] + d[1]), (re[0] + d[0], re[1] + d[1]))
                if sc > best_sc + 0.002:
                    best_sc = sc
                    le, re = le + d, re + d
    # 围绕两眼中点做轻量尺度微调，仅当显著提升上半脸相关性（+0.004）时采用
    mid = 0.5 * (le + re)
    half_vec = 0.5 * (re - le)
    base_sc = best_sc
    best_le, best_re = le, re
    for scale_mul in (0.96, 1.0, 1.04):
        if scale_mul == 1.0:
            continue
        cand_le = mid - half_vec * scale_mul
        cand_re = mid + half_vec * scale_mul
        sc = eval_pose((float(cand_le[0]), float(cand_le[1])), (float(cand_re[0]), float(cand_re[1])))
        if sc > best_sc and sc > base_sc + 0.004:
            best_sc = sc
            best_le, best_re = cand_le, cand_re
    le, re = best_le, best_re
    return (float(le[0]), float(le[1])), (float(re[0]), float(re[1])), float(best_sc)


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
                        anchor_candidates.append((idx, float(d0.score), cand_upper))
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
                anchor_candidates.append((last_idx, float(ds[0].score), cand_upper))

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

    best_anchor_score = -1.0
    anchor_idx = -1
    anchor_upper_y: np.ndarray | None = None
    for idx, score, cand_upper in pass1["anchor_candidates"]:
        rank = 0.7 * ncc(cand_upper, reference_upper_y) + 0.3 * score if reference_upper_y is not None else score
        if rank > best_anchor_score:
            best_anchor_score = rank
            anchor_idx = idx
            anchor_upper_y = cand_upper

    if anchor_upper_y is None:
        any_multi = pass1["any_multi"]
        st = "multi_face" if any_multi else "no_face"
        fc = 2 if any_multi else 0
        return [FrameTrack(frame_idx=i, status=st, face_count=fc) for i in range(total_frames)], [None] * total_frames, reference_upper_y, fps, w, h

    ref_template = reference_upper_y if reference_upper_y is not None else anchor_upper_y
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
    """从标准脸口区提取真实物理嘴型指标（上下红唇间真实开口高、暗腔、露齿、嘴角宽与外观向量）。"""
    can_f = canon_rgb.astype(np.float32)
    mx, my = int(round(calib.cx)), int(round(calib.cy))
    x0, x1 = max(0, mx - 38), min(CANON_SIZE, mx + 38)
    y0, y1 = max(0, my - 20), min(CANON_SIZE, my + 24)
    patch = can_f[y0:y1, x0:x1]
    py, pcb, pcr = rgb_to_ycbcr(patch)

    ring = calib.ring_mask
    cheek_y = float(np.mean(0.299 * can_f[ring, 0] + 0.587 * can_f[ring, 1] + 0.114 * can_f[ring, 2]))
    cheek_cr = float(np.mean(128.0 + 0.5 * can_f[ring, 0] - 0.418688 * can_f[ring, 1] - 0.081312 * can_f[ring, 2]))
    ring_mean_rgb = np.mean(can_f[ring], axis=0).astype(np.float32)

    ph, pw = py.shape
    cx_p = pw // 2
    cy_p = int(round(calib.cy - y0))

    cr_excess = pcr - cheek_cr
    lip_thr = max(6.5, float(np.percentile(cr_excess, 84)) * 0.58)
    lip_mask = cr_excess >= lip_thr

    mid_band = lip_mask[max(0, cy_p - 14):min(ph, cy_p + 16), :]
    col_hits = np.nonzero(np.sum(mid_band, axis=0) >= 2)[0]
    px_lip_w = float(col_hits[-1] - col_hits[0] + 1) if len(col_hits) >= 2 else 26.0
    yu_lip_w = px_lip_w
    if track is not None and track.left_eye and track.right_eye and track.mouth_left and track.mouth_right:
        mcx, mcy = frame_to_canon_xy(
            np.array([track.mouth_left[0], track.mouth_right[0]], dtype=np.float32),
            np.array([track.mouth_left[1], track.mouth_right[1]], dtype=np.float32),
            track.left_eye,
            track.right_eye,
            size=CANON_SIZE,
        )
        yu_lip_w = float(np.hypot(mcx[1] - mcx[0], mcy[1] - mcy[0]))
    lip_w = 0.65 * px_lip_w + 0.35 * yu_lip_w

    c0, c1 = max(0, cx_p - 14), min(pw, cx_p + 14)
    center_cr = np.mean(cr_excess[:, c0:c1], axis=1)
    center_y = py[:, c0:c1]
    center_cb = pcb[:, c0:c1]
    center_cr2 = pcr[:, c0:c1]

    up_slice = center_cr[max(0, cy_p - 14):max(1, cy_p + 1)]
    lo_slice = center_cr[min(ph - 1, cy_p):min(ph, cy_p + 18)]
    r_up = max(0, cy_p - 14) + int(np.argmax(up_slice)) if up_slice.size else max(0, cy_p - 4)
    r_lo = min(ph - 1, cy_p) + int(np.argmax(lo_slice)) if lo_slice.size else min(ph - 1, cy_p + 4)
    lip_h = float(max(3.0, r_lo - r_up + 1))

    inner_band = np.zeros_like(center_y, dtype=bool)
    if r_lo - r_up >= 2:
        inner_band[r_up + 1:r_lo, :] = True

    dark_cavity = inner_band & (center_y < cheek_y - 34.0)
    teeth_mask = (
        inner_band
        & (center_y > cheek_y - 20.0)
        & (center_cr2 < cheek_cr + 4.5)
        & (np.abs(center_cb - 128.0) < 12.0)
    )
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
) -> tuple[np.ndarray, np.ndarray, float]:
    """
    YCbCr 2D 方向光照平面拟合 + 柔和低频边界补偿 + 单掩膜宽核无缝融合：
      - 杜绝高/低频掩膜错配引起的牙齿模糊缩团；
      - 杜绝跨帧大幅移位裁断嘴角引起的双嘴角残影；
      - 精确匹配左右/上下方向性布光梯度，消除中段合成缝。
    """
    target_f = target_canon.astype(np.float32)
    if frame_weight <= 1e-4:
        return target_f, np.zeros((CANON_SIZE, CANON_SIZE), dtype=np.float32), 0.0

    donor_f = donor_canon.astype(np.float32)
    if prev_donor_canon is not None and jump_blend > 1e-3:
        donor_f = (1.0 - jump_blend) * donor_f + jump_blend * prev_donor_canon.astype(np.float32)

    ty, tcb, tcr = rgb_to_ycbcr(target_f)
    dy, dcb, dcr = rgb_to_ycbcr(donor_f)
    ring = calib.ring_mask
    pinv = calib.plane_pinv_ring
    gx_n, gy_n = calib.grid_x_norm, calib.grid_y_norm
    ring_w = calib.ring_w if calib.ring_w is not None else ring.astype(np.float32)
    w_blur = calib.ring_w_blur if calib.ring_w_blur is not None else (gaussian_blur_separable(ring_w, 16.0) + 1e-5)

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

    alpha = calib.synth_mask * float(frame_weight)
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
