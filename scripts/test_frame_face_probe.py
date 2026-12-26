"""单帧人脸构图几何与参考形象一致性探针单元测试（YuNet SHA-256 门禁、证件照伪框过滤与分屏/PiP 真脸守卫、48x48 胸区对比与 CLI JSON 契约）。"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

HAS_ORT = importlib.util.find_spec("onnxruntime") is not None
SCRIPTS_DIR = Path(__file__).resolve().parent


def _load_face_probe():
    spec = importlib.util.spec_from_file_location("frame_face_probe", SCRIPTS_DIR / "frame-face-probe.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["frame_face_probe"] = mod
    spec.loader.exec_module(mod)
    return mod


PROBE = _load_face_probe()


def _synth_portrait_frame(width: int, height: int, cx: float, cy: float, iod: float) -> np.ndarray:
    """生成带眼、眉、鼻、唇、衣领与背景纹理的合成单人肖像帧（纯 numpy）。"""
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    img = np.zeros((height, width, 3), dtype=np.float32)
    img[..., 0] = 62.0 + 18.0 * np.sin(xx / 45.0)
    img[..., 1] = 74.0 + 14.0 * np.cos(yy / 40.0)
    img[..., 2] = 96.0
    collar_y = int(cy + iod * 2.05)
    if collar_y < height:
        img[collar_y:, :, 0] = 228.0
        img[collar_y:, :, 1] = 222.0
        img[collar_y:, :, 2] = 212.0
        mid_band = np.abs(xx[collar_y:, :] - cx) < iod * 0.55
        img[collar_y:, :][mid_band] = np.array([185.0, 42.0, 48.0], dtype=np.float32)

    face_r = np.hypot((xx - cx) / (iod * 1.15), (yy - (cy + iod * 0.45)) / (iod * 1.48))
    face_mask = face_r <= 1.0
    shade = 1.0 - 0.12 * np.clip(face_r, 0.0, 1.0)
    img[face_mask, 0] = 212.0 * shade[face_mask]
    img[face_mask, 1] = 176.0 * shade[face_mask]
    img[face_mask, 2] = 154.0 * shade[face_mask]

    for ex in (cx - 0.5 * iod, cx + 0.5 * iod):
        eye_r = np.hypot((xx - ex) / (iod * 0.16), (yy - cy) / (iod * 0.10))
        img[eye_r <= 1.0] = np.array([245.0, 244.0, 242.0], dtype=np.float32)
        iris_r = np.hypot((xx - ex) / (iod * 0.08), (yy - cy) / (iod * 0.08))
        img[iris_r <= 1.0] = np.array([42.0, 36.0, 34.0], dtype=np.float32)
        brow = (np.abs(xx - ex) < iod * 0.19) & (np.abs(yy - (cy - iod * 0.18)) < iod * 0.04)
        img[brow] = np.array([68.0, 52.0, 46.0], dtype=np.float32)

    nose_r = np.hypot((xx - cx) / (iod * 0.11), (yy - (cy + iod * 0.55)) / (iod * 0.14))
    img[nose_r <= 1.0] = np.array([196.0, 158.0, 138.0], dtype=np.float32)

    my = cy + iod * 1.06
    lip_r = np.hypot((xx - cx) / max(iod * 0.40, 4.0), (yy - my) / max(iod * 0.12, 2.5))
    img[lip_r <= 1.0] = np.array([196.0, 74.0, 82.0], dtype=np.float32)

    return np.clip(np.round(img), 0, 255).astype(np.uint8)


def _make_det(cx: float, cy: float, iod: float, score: float = 0.95, roll_deg: float = 0.0, yaw_ratio: float = 0.04):
    return PROBE.FaceDetection(
        box=(cx - iod * 1.1, cy - iod * 0.8, iod * 2.2, iod * 2.6),
        left_eye=(cx - 0.5 * iod, cy),
        right_eye=(cx + 0.5 * iod, cy),
        nose_tip=(cx, cy + 0.55 * iod),
        mouth_left=(cx - 0.42 * iod, cy + 1.06 * iod),
        mouth_right=(cx + 0.42 * iod, cy + 1.06 * iod),
        iod=iod,
        roll_deg=roll_deg,
        yaw_ratio=yaw_ratio,
        score=score,
        backend="yunet_onnx",
    )


class TestFrameFaceProbe(unittest.TestCase):
    def test_yunet_sha256_verification_and_tamper_interception(self):
        model_path, expected_sha = PROBE.resolve_default_yunet_path()
        self.assertIsNotNone(model_path, "Bundled YuNet ONNX model must exist in scripts/frame-face-models/")
        assert model_path is not None
        self.assertIn("frame-face-models", model_path)
        self.assertEqual(expected_sha, PROBE.YUNET_SHA256)
        self.assertTrue(PROBE.verify_sha256(model_path, expected_sha))

        # 摘要不匹配与空摘要必须直接拒载
        bad = PROBE.YuNetOnnxDetector(model_path=model_path, expected_sha256="0" * 64, threads=1)
        self.assertFalse(bad.active)
        self.assertEqual(bad.status_note, "rejected_sha256_mismatch")

        missing_sha = PROBE.YuNetOnnxDetector(model_path=model_path, expected_sha256="", threads=1)
        self.assertFalse(missing_sha.active)
        self.assertEqual(missing_sha.status_note, "rejected_missing_sha256")

        # 文件字节被篡改时必须拒载
        with tempfile.TemporaryDirectory(prefix="face-probe-tamper-") as td:
            tampered = Path(td) / "tampered.onnx"
            raw = bytearray(Path(model_path).read_bytes())
            raw[-1] ^= 0xFF
            tampered.write_bytes(bytes(raw))
            tampered_det = PROBE.YuNetOnnxDetector(model_path=str(tampered), expected_sha256=expected_sha, threads=1)
            self.assertFalse(tampered_det.active)
            self.assertEqual(tampered_det.status_note, "rejected_sha256_mismatch")

        if HAS_ORT:
            det = PROBE.YuNetOnnxDetector(model_path=model_path, expected_sha256=expected_sha, threads=1)
            self.assertTrue(det.active, f"YuNet should load cleanly: {det.status_note}")
            self.assertEqual(det.model_sha256, expected_sha)

    def test_chest_badge_false_positive_filter_and_split_pip_true_face_guard(self):
        W, H = 960, 720
        fx, fy, fiod = 480.0, 140.0, 64.0
        base = _synth_portrait_frame(W, H, fx, fy, fiod)
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        d0 = _make_det(fx, fy, fiod, score=0.95)

        # 1) 上胸与中下胸挂绳印刷证件照工牌伪框应被过滤
        badge_upper = _make_det(fx + 0.45 * fiod, fy + 3.2 * fiod, 0.33 * fiod, score=0.89)
        badge_lanyard = _make_det(fx - 0.18 * fiod, fy + 7.4 * fiod, 0.32 * fiod, score=0.87)
        self.assertEqual(len(PROBE.filter_inanimate_false_positive_detections(base, [d0, badge_upper])), 1)
        self.assertEqual(len(PROBE.filter_inanimate_false_positive_detections(base, [d0, badge_lanyard])), 1)

        # 连续同色上衣上的高置信度工牌卡片仍精准过滤
        real_badge_scene = base.copy()
        bcx, bcy = fx, fy + 7.2 * fiod
        real_badge_scene[int(bcy - 0.55 * fiod):int(min(H, bcy + 0.65 * fiod)), int(bcx - 0.48 * fiod):int(bcx + 0.48 * fiod)] = np.array([68, 128, 188], dtype=np.uint8)
        high_badge_det = _make_det(bcx, bcy, 0.28 * fiod, score=0.90)
        self.assertEqual(len(PROBE.filter_inanimate_false_positive_detections(real_badge_scene, [d0, high_badge_det])), 1)

        # 2) 上下分屏硬边下的下方真人必须保留（触发 MULTI_FACE）
        split_scene = base.copy()
        split_y = int(fy + 3.4 * fiod)
        split_scene[split_y:, :] = np.array([28, 52, 88], dtype=np.uint8)
        sub_y_split = fy + 6.3 * fiod
        sub_iod = 0.30 * fiod
        split_face_mask = np.hypot((xx - fx) / (sub_iod * 1.15), (yy - (sub_y_split + sub_iod * 0.45)) / (sub_iod * 1.48)) <= 1.0
        split_scene[split_face_mask] = np.array([204, 172, 152], dtype=np.uint8)
        split_det = _make_det(fx, sub_y_split, sub_iod, score=0.80)
        self.assertEqual(len(PROBE.filter_inanimate_false_positive_detections(split_scene, [d0, split_det])), 2)

        # 3) 画中画（PiP）居中矩形小窗与左/右贴边小窗中的真人必须保留
        pip_scene = base.copy()
        pip_cx, pip_cy = fx + 0.1 * fiod, fy + 6.6 * fiod
        pip_x0, pip_x1 = int(pip_cx - 1.3 * fiod), int(pip_cx + 1.3 * fiod)
        pip_y0, pip_y1 = int(pip_cy - 1.0 * fiod), int(min(H - 1, pip_cy + 1.2 * fiod))
        pip_scene[pip_y0:pip_y1, pip_x0:pip_x1] = np.array([34, 48, 62], dtype=np.uint8)
        pip_scene[pip_y0:pip_y0 + 2, pip_x0:pip_x1] = np.array([245, 245, 245], dtype=np.uint8)
        pip_scene[pip_y0:pip_y1, pip_x0:pip_x0 + 2] = np.array([245, 245, 245], dtype=np.uint8)
        pip_scene[pip_y0:pip_y1, pip_x1 - 2:pip_x1] = np.array([245, 245, 245], dtype=np.uint8)
        pip_face_mask = np.hypot((xx - pip_cx) / (sub_iod * 1.15), (yy - (pip_cy + sub_iod * 0.45)) / (sub_iod * 1.48)) <= 1.0
        pip_scene[pip_face_mask] = np.array([206, 174, 154], dtype=np.uint8)
        pip_det = _make_det(pip_cx, pip_cy, sub_iod, score=0.78)
        self.assertEqual(len(PROBE.filter_inanimate_false_positive_detections(pip_scene, [d0, pip_det])), 2)

        W_e, H_e, fiod_e = 640, 560, 56.0
        for edge_side in ("left", "right"):
            edge_scene = np.full((H_e, W_e, 3), (222, 218, 210), dtype=np.uint8)
            fx_e = 130.0 if edge_side == "left" else 510.0
            fy_e = 100.0
            d0_e = _make_det(fx_e, fy_e, fiod_e, score=0.94)
            pip_y0_e = int(fy_e + 5.5 * fiod_e)
            pip_y1_e = int(min(H_e, fy_e + 7.8 * fiod_e))
            if edge_side == "left":
                edge_scene[pip_y0_e:pip_y1_e, 0:260] = np.array([32, 50, 72], dtype=np.uint8)
                edge_scene[pip_y0_e:pip_y0_e + 2, 0:260] = np.array([245, 245, 245], dtype=np.uint8)
                edge_scene[pip_y0_e:pip_y1_e, 258:260] = np.array([245, 245, 245], dtype=np.uint8)
            else:
                edge_scene[pip_y0_e:pip_y1_e, 380:W_e] = np.array([32, 50, 72], dtype=np.uint8)
                edge_scene[pip_y0_e:pip_y0_e + 2, 380:W_e] = np.array([245, 245, 245], dtype=np.uint8)
                edge_scene[pip_y0_e:pip_y1_e, 380:382] = np.array([245, 245, 245], dtype=np.uint8)
            sub_e = _make_det(fx_e, fy_e + 6.5 * fiod_e, 0.28 * fiod_e, score=0.80)
            kept_edge = PROBE.filter_inanimate_false_positive_detections(edge_scene, [d0_e, sub_e])
            self.assertEqual(len(kept_edge), 2)

    def test_chest_roi_48_extraction_and_comparison(self):
        W, H = 960, 720
        fx, fy, fiod = 480.0, 110.0, 56.0
        ref_rgb = _synth_portrait_frame(W, H, fx, fy, fiod)
        by0, by1 = int(fy + 5.2 * fiod), int(fy + 7.6 * fiod)
        bx0, bx1 = int(fx - 0.55 * fiod), int(fx + 0.55 * fiod)
        ref_rgb[by0:by1, bx0:bx1] = np.array([235, 238, 242], dtype=np.uint8)
        ref_rgb[by0:by0 + int(0.6 * fiod), bx0:bx1] = np.array([58, 128, 196], dtype=np.uint8)
        ref_rgb[by0 + int(0.4 * fiod):by0 + int(1.0 * fiod), int(fx - 0.25 * fiod):int(fx + 0.25 * fiod)] = np.array([242, 198, 42], dtype=np.uint8)

        r_patch, r_gray, r_vis, r_valid = PROBE.extract_chest_roi_48(ref_rgb, fx, fy, fiod, y_start_iod=4.5, y_end_iod=8.3)
        self.assertEqual(r_patch.shape, (48, 48, 3))
        self.assertEqual(r_gray.shape, (48, 48))
        self.assertAlmostEqual(r_vis, 1.0, places=4)
        self.assertEqual(int(np.sum(r_valid)), 48)

        # 微小位移同工牌（allow_shift=True 对齐后高相关、低色差）
        shifted_rgb = np.roll(ref_rgb, shift=3, axis=0)
        s_patch, s_gray, _, s_valid = PROBE.extract_chest_roi_48(shifted_rgb, fx, fy, fiod, y_start_iod=4.5, y_end_iod=8.3)
        same_ncc, same_l1 = PROBE.compare_chest_roi_48(s_patch, s_gray, s_valid, r_patch, r_gray, r_valid, allow_shift=True)
        assert same_ncc is not None and same_l1 is not None
        self.assertGreater(same_ncc, 0.90)
        self.assertLess(same_l1, 8.0)

        # 错版深色工牌应显著拉低 NCC 并升高 L1
        wrong_rgb = ref_rgb.copy()
        wrong_rgb[by0:by1, bx0:bx1] = np.array([42, 66, 118], dtype=np.uint8)
        wrong_rgb[by0 + int(0.9 * fiod):by1 - int(0.3 * fiod), int(fx - 0.35 * fiod):int(fx + 0.35 * fiod)] = np.array([24, 24, 28], dtype=np.uint8)
        w_patch, w_gray, _, w_valid = PROBE.extract_chest_roi_48(wrong_rgb, fx, fy, fiod, y_start_iod=4.5, y_end_iod=8.3)
        wrong_ncc, wrong_l1 = PROBE.compare_chest_roi_48(w_patch, w_gray, w_valid, r_patch, r_gray, r_valid, allow_shift=True)
        assert wrong_ncc is not None and wrong_l1 is not None
        self.assertLess(wrong_ncc, 0.65)
        self.assertGreater(wrong_l1, 25.0)

    def test_probe_framing_at_ms_and_cli_json_output(self):
        W, H = 960, 720
        fx, fy, fiod = 480.0, 110.0, 56.0
        ref_rgb = _synth_portrait_frame(W, H, fx, fy, fiod)
        by0, by1 = int(fy + 5.2 * fiod), int(fy + 7.6 * fiod)
        bx0, bx1 = int(fx - 0.55 * fiod), int(fx + 0.55 * fiod)
        ref_rgb[by0:by1, bx0:bx1] = np.array([235, 238, 242], dtype=np.uint8)
        ref_rgb[by0:by0 + int(0.6 * fiod), bx0:bx1] = np.array([58, 128, 196], dtype=np.uint8)
        same_rgb = ref_rgb.copy()

        wrong_badge_rgb = ref_rgb.copy()
        wrong_badge_rgb[by0:by1, bx0:bx1] = np.array([32, 40, 88], dtype=np.uint8)
        crop_heavy_rgb = ref_rgb[:int(fy + 5.0 * fiod), :].copy()
        noface_rgb = np.full((H, W, 3), 90, dtype=np.uint8)
        multi_rgb = np.full((H, W, 3), 160, dtype=np.uint8)
        pose_rgb = np.full((H, W, 3), 200, dtype=np.uint8)

        orig_det = PROBE.YuNetOnnxDetector
        orig_sample = PROBE.sample_video_frames_at_ms

        class _StubDet:
            active_flag = True

            def __init__(self, *a, **kw):
                self.active = self.__class__.active_flag
                self.status_note = "active" if self.active else "missing_model"
                self.model_sha256 = "stub_sha"

            def detect(self, rgb, score_threshold=None):
                if not self.active:
                    return []
                if float(np.std(rgb)) < 3.0:
                    val = int(rgb[0, 0, 0])
                    if val == 160:
                        return [_make_det(300.0, 200.0, 56.0, score=0.96), _make_det(660.0, 210.0, 54.0, score=0.92)]
                    if val == 200:
                        return [_make_det(480.0, 200.0, 56.0, score=0.95, roll_deg=32.0)]
                    return []
                return [_make_det(fx, fy, fiod, score=0.97)]

        mapping = {
            "same": [same_rgb],
            "wrong_badge": [wrong_badge_rgb],
            "crop_heavy": [crop_heavy_rgb],
            "ref": [ref_rgb],
            "no": [noface_rgb],
            "multi": [multi_rgb],
            "pose": [pose_rgb],
            "bad": [],
        }
        PROBE.YuNetOnnxDetector = _StubDet
        PROBE.sample_video_frames_at_ms = lambda p, ts, **kw: mapping.get(p, [])
        try:
            # 1) main() CLI JSON 输出（含 --reference-image 与 0ms 边界）
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = PROBE.main(["--target-video", "same", "--probe-framing-ms", "0", "--reference-image", "ref"])
            self.assertEqual(rc, 0)
            r_same = json.loads(buf.getvalue().strip())
            self.assertTrue(r_same["probe_framing"])
            self.assertTrue(r_same["has_single_frontal_face"])
            self.assertEqual(r_same["reason_code"], "OK")
            self.assertEqual(r_same["frame_width"], W)
            self.assertEqual(r_same["frame_height"], H)
            self.assertAlmostEqual(r_same["chest_badge_bottom_ratio"], min(1.0, (fy + 7.4 * fiod) / H), places=4)
            self.assertTrue(r_same["ref_match_checked"])
            self.assertGreater(r_same["ref_upper_face_ncc"], 0.95)
            self.assertGreater(r_same["ref_badge_zone_ncc"], 0.95)
            self.assertGreater(r_same["ref_chest_ncc"], 0.95)

            # 2) 衣领同而中下胸工牌错版 -> ref_chest_ncc 取最差侧暴露工牌差异
            r_wb = PROBE.probe_framing_at_ms(target_video="wrong_badge", probe_ms=500.0, reference_image="ref")
            self.assertLess(r_wb["ref_badge_zone_ncc"], 0.65)
            self.assertEqual(r_wb["ref_chest_ncc"], r_wb["ref_badge_zone_ncc"])

            # 3) 重度裁牌（visible_ratio < 0.25）省略 ref_badge_zone_ncc / ref_badge_zone_chroma_l1
            r_crop = PROBE.probe_framing_at_ms(target_video="crop_heavy", probe_ms=500.0, reference_image="ref")
            self.assertEqual(r_crop["chest_badge_bottom_ratio"], 1.0)
            self.assertLess(r_crop["ref_badge_zone_visible_ratio"], 0.25)
            self.assertNotIn("ref_badge_zone_ncc", r_crop)

            # 4) 各失败状态码与真实子进程 CLI JSON 输出
            for key, code in (("no", "NO_FACE"), ("multi", "MULTI_FACE"), ("pose", "POSE_OUT_OF_RANGE"), ("bad", "UNREADABLE")):
                res = PROBE.probe_framing_at_ms(target_video=key, probe_ms=250.0)
                self.assertFalse(res["has_single_frontal_face"])
                self.assertEqual(res["reason_code"], code)

            _StubDet.active_flag = False
            res_unavail = PROBE.probe_framing_at_ms(target_video="same", probe_ms=250.0)
            self.assertEqual(res_unavail["reason_code"], "DETECTOR_UNAVAILABLE")
        finally:
            PROBE.YuNetOnnxDetector = orig_det
            PROBE.sample_video_frames_at_ms = orig_sample

        # 5) 真实子进程调用 scripts/frame-face-probe.py 验证独立 CLI JSON 输出
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "frame-face-probe.py"),
                "--probe-framing-ms",
                "0",
                "--target-video",
                str(SCRIPTS_DIR / "nonexistent-video.mp4"),
                "--yunet-sha256",
                "0" * 64,
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        cli_json = json.loads(proc.stdout.strip())
        self.assertEqual(
            cli_json,
            {
                "probe_framing": True,
                "has_single_frontal_face": False,
                "iod": None,
                "mouth_y": None,
                "frame_height": None,
                "reason_code": "DETECTOR_UNAVAILABLE",
            },
        )


if __name__ == "__main__":
    unittest.main()
