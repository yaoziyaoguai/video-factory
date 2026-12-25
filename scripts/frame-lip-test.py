"""非专案、可重复、纯合成的真口型引擎单元测试（含 YuNet 摘要门禁、同长同气口 A/B 不同口形、口外零改动、遮挡与多人回退）。"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

try:
    import av  # type: ignore[import-not-found]
except ModuleNotFoundError:
    av = None  # type: ignore[assignment]

HAS_ORT = importlib.util.find_spec("onnxruntime") is not None
import numpy as np

SCRIPTS_DIR = Path(__file__).resolve().parent


def _load(filename: str, name: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


SYNC = _load("frame-lip-sync.py", "frame_lip_sync_test_target")
VIS = SYNC.VIS
PHON = SYNC.PHON


def _synth_face_frame(
    width: int,
    height: int,
    cx: float,
    cy: float,
    iod: float,
    mouth_open: float,
    mouth_width_scale: float,
    show_teeth: bool = False,
    occluder: bool = False,
    second_face: bool = False,
) -> np.ndarray:
    """绘制带清晰眼、鼻、红唇、口腔暗腔/露齿、衣着与背景纹理的合成人脸帧（纯 numpy）。"""
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    img = np.zeros((height, width, 3), dtype=np.float32)
    # 柔和背景 + 底部衣着条纹（用于校验口外/衣着像素零修改）
    img[..., 0] = 62.0 + 18.0 * np.sin(xx / 45.0)
    img[..., 1] = 74.0 + 14.0 * np.cos(yy / 40.0)
    img[..., 2] = 96.0
    collar_y = int(cy + iod * 2.05)
    if collar_y < height:
        img[collar_y:, :, 0] = 228.0
        img[collar_y:, :, 1] = 222.0
        img[collar_y:, :, 2] = 212.0
        # 领口红内搭 + 工牌蓝带
        mid_band = np.abs(xx[collar_y:, :] - cx) < iod * 0.55
        img[collar_y:, :][mid_band] = np.array([185.0, 42.0, 48.0], dtype=np.float32)

    def draw_one(fcx: float, fcy: float, fiod: float, m_open: float, m_wscale: float, teeth: bool):
        # 肤色椭圆脸
        face_r = np.hypot((xx - fcx) / (fiod * 1.15), (yy - (fcy + fiod * 0.45)) / (fiod * 1.48))
        face_mask = face_r <= 1.0
        shade = 1.0 - 0.12 * np.clip(face_r, 0.0, 1.0)
        img[face_mask, 0] = 212.0 * shade[face_mask]
        img[face_mask, 1] = 176.0 * shade[face_mask]
        img[face_mask, 2] = 154.0 * shade[face_mask]

        # 双眼（刚性上半脸特征）
        for ex in (fcx - 0.5 * fiod, fcx + 0.5 * fiod):
            eye_r = np.hypot((xx - ex) / (fiod * 0.16), (yy - fcy) / (fiod * 0.10))
            img[eye_r <= 1.0] = np.array([245.0, 244.0, 242.0], dtype=np.float32)
            iris_r = np.hypot((xx - ex) / (fiod * 0.08), (yy - fcy) / (fiod * 0.08))
            img[iris_r <= 1.0] = np.array([42.0, 36.0, 34.0], dtype=np.float32)
            # 眉毛
            brow = (np.abs(xx - ex) < fiod * 0.19) & (np.abs(yy - (fcy - fiod * 0.18)) < fiod * 0.04)
            img[brow] = np.array([68.0, 52.0, 46.0], dtype=np.float32)

        # 鼻梁与鼻尖
        nose_r = np.hypot((xx - fcx) / (fiod * 0.11), (yy - (fcy + fiod * 0.55)) / (fiod * 0.14))
        img[nose_r <= 1.0] = np.array([196.0, 158.0, 138.0], dtype=np.float32)

        # 嘴唇（严格受 mouth_open 和 mouth_width_scale 控制：闭唇/圆唇/展唇/大开口形态截然不同！）
        my = fcy + fiod * 1.06
        mw = fiod * (0.42 * m_wscale)
        mh = fiod * (0.11 + 0.20 * m_open)
        lip_r = np.hypot((xx - fcx) / max(mw, 4.0), (yy - my) / max(mh, 2.5))
        img[lip_r <= 1.0] = np.array([196.0, 74.0, 82.0], dtype=np.float32)

        if m_open > 0.12:
            cav_w = mw * 0.72
            cav_h = fiod * (0.15 * m_open)
            cav_r = np.hypot((xx - fcx) / max(cav_w, 2.0), (yy - my) / max(cav_h, 1.5))
            img[cav_r <= 1.0] = np.array([38.0, 26.0, 28.0], dtype=np.float32)
            if teeth:
                teeth_m = (cav_r <= 0.92) & (yy < my) & (yy > my - cav_h * 0.72)
                img[teeth_m] = np.array([238.0, 236.0, 234.0], dtype=np.float32)

    draw_one(cx, cy, iod, mouth_open, mouth_width_scale, show_teeth)
    if second_face:
        draw_one(cx + iod * 2.8, cy + 8.0, iod * 0.92, 0.25, 1.0, False)

    if occluder:
        # 横穿嘴部与下脸颊的深色话筒遮挡物
        my = int(cy + iod * 1.06)
        y0, y1 = max(0, my - int(iod * 0.28)), min(height, my + int(iod * 0.35))
        x0, x1 = max(0, int(cx - iod * 0.95)), min(width, int(cx + iod * 0.95))
        img[y0:y1, x0:x1] = np.array([30.0, 34.0, 44.0], dtype=np.float32)

    return np.clip(np.round(img), 0, 255).astype(np.uint8)


def _synth_formant_wav(path: Path, duration_sec: float, segments: list[tuple[float, float, float, float]], sr: int = 16000):
    """合成具有真实 F1/F2 共振峰差异与精确气口停顿的 16kHz WAV（无外部素材依赖）。"""
    import wave

    n = int(round(duration_sec * sr))
    t = np.arange(n, dtype=np.float32) / float(sr)
    sig = np.zeros(n, dtype=np.float32)
    for s0, s1, f1, f2 in segments:
        i0, i1 = max(0, int(round(s0 * sr))), min(n, int(round(s1 * sr)))
        if i1 <= i0:
            continue
        tt = t[i0:i1] - s0
        env = np.sin(np.pi * np.clip(tt / max(s1 - s0, 1e-3), 0.0, 1.0)) ** 0.4
        sig[i0:i1] += env * (0.45 * np.sin(2 * np.pi * f1 * tt) + 0.35 * np.sin(2 * np.pi * f2 * tt) + 0.15 * np.sin(2 * np.pi * 160.0 * tt))
    pcm = np.clip(np.round(sig * 24000.0), -32767, 32767).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


class _StubFaceDetector:
    """为纯合成几何人脸提供确定性五点地标（模拟 YuNet 相同数据结构，避免依赖真实人脸照片）。"""

    def __init__(self, frame_specs: list[list[tuple[float, float, float]]]):
        self.active = True
        self.status_note = "active"
        self.model_sha256 = "synthetic_test_stub"
        self._specs = frame_specs
        self._call = 0

    def detect(self, rgb: np.ndarray, score_threshold: float | None = None):
        # 通过画面底部标志或调用帧序列定位；按位置匹配所有合成脸
        h, w, _ = rgb.shape
        # 直接按 rgb 与预存规格匹配最近帧（简单且支持 stride 与跨文件检测）
        idx = min(self._call, len(self._specs) - 1)
        self._call += 1
        out = []
        for cx, cy, iod in self._specs[idx]:
            out.append(
                VIS.FaceDetection(
                    box=(cx - iod * 1.1, cy - iod * 0.8, iod * 2.2, iod * 2.6),
                    left_eye=(cx - 0.5 * iod, cy),
                    right_eye=(cx + 0.5 * iod, cy),
                    nose_tip=(cx, cy + 0.55 * iod),
                    mouth_left=(cx - 0.42 * iod, cy + 1.06 * iod),
                    mouth_right=(cx + 0.42 * iod, cy + 1.06 * iod),
                    iod=iod,
                    roll_deg=0.0,
                    yaw_ratio=0.0,
                    score=0.98,
                    backend="yunet_onnx",
                )
            )
        return out


class TestFrameLipSync(unittest.TestCase):
    @unittest.skipIf(not HAS_ORT, "onnxruntime unavailable in minimal local env")
    def test_yunet_bundled_model_sha256_and_tamper_gate(self):
        model_path, expected_sha = VIS.resolve_default_yunet_path()
        self.assertIsNotNone(model_path, "Bundled YuNet ONNX model should exist in scripts/frame-lip-models/")
        self.assertEqual(expected_sha, VIS.YUNET_SHA256)
        det = VIS.YuNetOnnxDetector(model_path=model_path, expected_sha256=expected_sha, threads=1)
        self.assertTrue(det.active, f"YuNet should load cleanly: {det.status_note}")
        # 篡改摘要或缺失摘要必须拒绝加载
        bad = VIS.YuNetOnnxDetector(model_path=model_path, expected_sha256="0" * 64, threads=1)
        self.assertFalse(bad.active)
        self.assertEqual(bad.status_note, "rejected_sha256_mismatch")
        missing_sha = VIS.YuNetOnnxDetector(model_path=model_path, expected_sha256="", threads=1)
        self.assertFalse(missing_sha.active)

    def test_same_rhythm_different_script_visemes_diverge(self):
        """验证同长、同停顿气口下不同台词与共振峰生成截然不同的圆/展/开/闭视素轨迹（非音量驱动）。"""
        with tempfile.TemporaryDirectory(prefix="lip-phon-") as td:
            wa = Path(td) / "a.wav"
            wb = Path(td) / "b.wav"
            # 同长 2.0s，完全相同的发声区间 [0.3..1.0] 和 [1.15..1.75]（同气口！），但共振峰与台词相反：
            # A: 低 F2 (ROUND: 我们/古堡/木屋) vs B: 高 F1/F2 (OPEN/SPREAD: 大家/一起/起飞)
            _synth_formant_wav(wa, 2.0, [(0.30, 1.00, 350.0, 920.0), (1.15, 1.75, 360.0, 950.0)])
            _synth_formant_wav(wb, 2.0, [(0.30, 1.00, 780.0, 2250.0), (1.15, 1.75, 420.0, 2450.0)])
            pcm_a = PHON.decode_audio_mono_16k(str(wa))
            pcm_b = PHON.decode_audio_mono_16k(str(wb))
            wbs_a = [
                {"text": "木屋", "offsetMs": 300, "durationMs": 700},
                {"text": "古堡", "offsetMs": 1150, "durationMs": 600},
            ]
            wbs_b = [
                {"text": "大家", "offsetMs": 300, "durationMs": 700},
                {"text": "一起", "offsetMs": 1150, "durationMs": 600},
            ]
            ta = PHON.extract_acoustic_viseme_timeline(pcm_a, 48, 24.0, wbs_a)
            tb = PHON.extract_acoustic_viseme_timeline(pcm_b, 48, 24.0, wbs_b)

            # 静音帧闭唇一致
            self.assertGreater(float(ta["close_target"][:5].mean()), 0.8)
            self.assertGreater(float(tb["close_target"][:5].mean()), 0.8)
            # 发声段 A 圆唇明显高于 B，B 开口/展唇明显高于 A
            self.assertGreater(float(ta["round_target"][10:22].mean()), float(tb["round_target"][10:22].mean()) + 0.35)
            self.assertGreater(float(tb["open_target"][10:22].mean()), float(ta["open_target"][10:22].mean()) + 0.25)
            self.assertGreater(float(tb["spread_target"][30:40].mean()), float(ta["spread_target"][30:40].mean()) + 0.35)

    @unittest.skipIf(av is None, "av unavailable in minimal local env")
    def test_synthetic_end_to_end_ab_protection_occlusion_and_multiface(self):
        """端到端验证：同长同气口 A/B 口型显著不同 + 口外像素绝对零改动 + 遮挡与多脸保守回退 + 静图库拒绝。"""
        with tempfile.TemporaryDirectory(prefix="lip-e2e-") as td:
            root = Path(td)
            W, H, FPS = 480, 320, 24.0

            # 1) 构造 72 帧同人口形库视频（覆盖闭唇、窄圆唇、宽展唇、大开口四类真实形态，并附带与张嘴同步的原声语流）
            corpus_frames = []
            corpus_audio_segs = []
            for i in range(72):
                iod = 64.0 + 6.0 * np.sin(2 * np.pi * i / 72.0)
                phase = i % 24
                t0_s = i / FPS
                t1_s = (i + 1) / FPS
                if phase < 6:
                    m_open, m_w, teeth = 0.04, 0.95, False       # 闭唇 SIL/MBP（静音停顿）
                elif phase < 12:
                    m_open, m_w, teeth = 0.55, 0.62, False       # 窄圆唇 ROUND
                    corpus_audio_segs.append((t0_s, t1_s, 360.0, 940.0))
                elif phase < 18:
                    m_open, m_w, teeth = 0.42, 1.32, True        # 宽展露齿 SPREAD
                    corpus_audio_segs.append((t0_s, t1_s, 430.0, 2380.0))
                else:
                    m_open, m_w, teeth = 0.95, 1.05, True        # 大开口 OPEN
                    corpus_audio_segs.append((t0_s, t1_s, 820.0, 1450.0))
                corpus_frames.append(_synth_face_frame(W, H, 240.0, 108.0, iod, m_open, m_w, show_teeth=teeth))
            corpus_wav = root / "corpus.wav"
            _synth_formant_wav(corpus_wav, 72 / FPS, corpus_audio_segs)
            corpus_mp4 = root / "corpus.mp4"
            SYNC._encode_full_mp4(str(corpus_mp4), corpus_frames, W, H, FPS, audio_path=str(corpus_wav))

            # 静默无原声单人空镜（有单人脸但无口播声音 -> 必须拦截保护！）
            silent_broll_mp4 = root / "silent_broll.mp4"
            SYNC._encode_full_mp4(str(silent_broll_mp4), corpus_frames, W, H, FPS)

            # 有背景恒定噪声但嘴型不动/与语音无关的旁人画面 -> 必须拦截保护！
            nonspeak_wav = root / "nonspeak.wav"
            _synth_formant_wav(nonspeak_wav, 48 / FPS, [(0.1, 0.9, 500.0, 1500.0), (1.2, 1.9, 520.0, 1550.0)])
            target_frames = [_synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.05, 0.95, False) for _ in range(48)]
            target_mp4 = root / "target.mp4"
            SYNC._encode_full_mp4(str(target_mp4), target_frames, W, H, FPS)
            nonspeak_broll_mp4 = root / "nonspeak_broll.mp4"
            # 反相嘴动（声音静音时张嘴、声音响时闭嘴）验证音画相关性门禁
            anti_frames = [
                _synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.05 if (2 <= i <= 21 or 29 <= i <= 45) else 0.85, 1.0, False)
                for i in range(48)
            ]
            SYNC._encode_full_mp4(str(nonspeak_broll_mp4), anti_frames, W, H, FPS, audio_path=str(nonspeak_wav))

            # 同长同气口 A / B 音轨
            wa, wb = root / "a.wav", root / "b.wav"
            _synth_formant_wav(wa, 2.0, [(0.30, 1.00, 350.0, 920.0), (1.15, 1.75, 360.0, 950.0)])
            _synth_formant_wav(wb, 2.0, [(0.30, 1.00, 820.0, 2200.0), (1.15, 1.75, 420.0, 2480.0)])
            wbs_a = [{"text": "木屋", "offsetMs": 300, "durationMs": 700}, {"text": "古堡", "offsetMs": 1150, "durationMs": 600}]
            wbs_b = [{"text": "大家", "offsetMs": 300, "durationMs": 700}, {"text": "一起", "offsetMs": 1150, "durationMs": 600}]

            # 注入合成检测器工厂（与 YuNet 相同接口）
            orig_cls = VIS.YuNetOnnxDetector

            class _PatchedDet:
                def __init__(self, *a, **kw):
                    self.active = True
                    self.status_note = "active"
                    self.model_sha256 = "synthetic_test"

                def detect(self, rgb, score_threshold=None):
                    # 检查右侧是否出现第二张脸（用于测试多脸回退）
                    right_face_patch = rgb[100:130, 380:460]
                    has_second = float(right_face_patch[..., 0].mean()) > 120.0
                    faces = [(240.0, 108.0, 66.0)]
                    if has_second:
                        faces.append((240.0 + 66.0 * 2.8, 116.0, 66.0 * 0.92))
                    return [
                        VIS.FaceDetection(
                            box=(fx - fiod * 1.1, fy - fiod * 0.8, fiod * 2.2, fiod * 2.6),
                            left_eye=(fx - 0.5 * fiod, fy),
                            right_eye=(fx + 0.5 * fiod, fy),
                            nose_tip=(fx, fy + 0.55 * fiod),
                            mouth_left=(fx - 0.42 * fiod, fy + 1.06 * fiod),
                            mouth_right=(fx + 0.42 * fiod, fy + 1.06 * fiod),
                            iod=fiod,
                            roll_deg=0.0,
                            yaw_ratio=0.0,
                            score=0.98,
                            backend="yunet_onnx",
                        )
                        for fx, fy, fiod in faces
                    ]

            VIS.YuNetOnnxDetector = _PatchedDet
            try:
                ov_a, out_a = root / "ovA.mov", root / "outA.mp4"
                ov_b, out_b = root / "ovB.mov", root / "outB.mp4"
                ra = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, overlay_out=str(ov_a), output_mp4=str(out_a),
                    detect_stride=1, skip_asr=True,
                )
                rb = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(corpus_mp4), target_audio=str(wb),
                    target_word_boundaries=wbs_b, overlay_out=str(ov_b), output_mp4=str(out_b),
                    detect_stride=1, skip_asr=True,
                )
                self.assertTrue(ra["applied"], ra)
                self.assertTrue(rb["applied"], rb)

                # A/B 实测口形几何与选帧必须明显不同（同长同气口不同台词！）
                sel_a = np.array(ra["per_frame_audit"]["selected_corpus_frame"])
                sel_b = np.array(rb["per_frame_audit"]["selected_corpus_frame"])
                open_a = np.array(ra["per_frame_audit"]["synth_open_px"])
                open_b = np.array(rb["per_frame_audit"]["synth_open_px"])
                wid_a = np.array(ra["per_frame_audit"]["synth_width_px"])
                wid_b = np.array(rb["per_frame_audit"]["synth_width_px"])
                self.assertGreater(float(np.mean(sel_a[8:42] != sel_b[8:42])), 0.5)
                self.assertGreater(float(np.mean(np.abs(open_a[8:42] - open_b[8:42])) + np.mean(np.abs(wid_a[8:42] - wid_b[8:42]))), 3.0)
                # 严格验证口外像素保护：RGBA ROI 仅包住嘴区，绝不触及眼(y=108)和衣领(y>=243)
                roi = ra["roi"]
                self.assertGreater(roi["y"], 125, "ROI must stay strictly below eyes/nose")
                self.assertLess(roi["y"] + roi["height"], 242, "ROI must stay strictly above clothing collar")

                # 2) 遮挡回退测试：帧 14..32 嘴部加不透明挡条 -> 遮挡帧在 overlay 中 alpha 必须为 0
                occ_frames = [_synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.05, 0.95, False, occluder=(14 <= i <= 32)) for i in range(48)]
                occ_mp4 = root / "occ.mp4"
                occ_ov = root / "occ_ov.mov"
                SYNC._encode_full_mp4(str(occ_mp4), occ_frames, W, H, FPS)
                rocc = SYNC.run_lip_sync(
                    target_video=str(occ_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, overlay_out=str(occ_ov), detect_stride=1, skip_asr=True,
                )
                self.assertTrue(rocc["applied"])
                self.assertGreaterEqual(rocc["frame_stats"]["occluded"], 15)
                with av.open(str(occ_ov)) as cov:
                    for idx, f in enumerate(cov.decode(video=0)):
                        if 15 <= idx <= 31:
                            self.assertEqual(int(f.to_ndarray(format="rgba")[..., 3].max()), 0)

                # 3) 多脸回退测试：双人同框必须整段保守回退原片
                mf_frames = [_synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.05, 0.95, False, second_face=True) for _ in range(36)]
                mf_mp4 = root / "mf.mp4"
                SYNC._encode_full_mp4(str(mf_mp4), mf_frames, W, H, FPS)
                rmf = SYNC.run_lip_sync(
                    target_video=str(mf_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                )
                self.assertFalse(rmf["applied"])
                self.assertEqual(rmf["reason_code"], "MULTI_FACE_FALLBACK")

                # 4) 静止闭嘴库缺乏口型多样性证据 -> 拒绝伪造并保护原片
                frozen_mp4 = root / "frozen_corpus.mp4"
                SYNC._encode_full_mp4(str(frozen_mp4), target_frames, W, H, FPS, audio_path=str(nonspeak_wav))
                rfrozen = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(frozen_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                )
                self.assertFalse(rfrozen["applied"])
                self.assertEqual(rfrozen["reason_code"], "CORPUS_INSUFFICIENT_MOUTH_DIVERSITY")

                # 5) 静默单人空镜与嘴型不随源语流同步的旁人画面 -> 必须拒修保护原片
                rsilent = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(silent_broll_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                )
                self.assertFalse(rsilent["applied"])
                self.assertEqual(rsilent["reason_code"], "CORPUS_NO_SPEECH_AUDIO")

                ranti = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(nonspeak_broll_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                )
                self.assertFalse(ranti["applied"])
                self.assertEqual(ranti["reason_code"], "CORPUS_NOT_ACTIVE_SPEAKER")

                # 6) 跨人物身份保护：参考图为甲（原合成脸），而分镜为完全不同肤色/眉眼特征的乙 -> 必须拦截 SPEAKER_IDENTITY_MISMATCH！
                ref_a_mp4 = root / "ref_a.mp4"
                SYNC._encode_full_mp4(str(ref_a_mp4), [corpus_frames[0]] * 4, W, H, FPS)
                # 验证同人参考图放行
                r_same = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                    identity_reference=str(ref_a_mp4),
                )
                self.assertTrue(r_same["applied"], r_same)
                # 构造特征完全不同的参考人乙（高反差墨镜/粗黑横眉+深肤色）-> 必须拒绝替换甲的画面
                person_b_frame = corpus_frames[0].copy()
                # 改变上半脸刚性结构（戴深黑墨镜/不同肤色与五官）
                person_b_frame[88:124, 180:300] = np.array([20, 24, 30], dtype=np.uint8)
                person_b_frame[124:155, 195:285] = np.array([120, 92, 82], dtype=np.uint8)
                ref_b_mp4 = root / "ref_b.mp4"
                SYNC._encode_full_mp4(str(ref_b_mp4), [person_b_frame] * 4, W, H, FPS)
                r_diff = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                    identity_reference=str(ref_b_mp4),
                )
                self.assertFalse(r_diff["applied"])
                self.assertEqual(r_diff["reason_code"], "SPEAKER_IDENTITY_MISMATCH")

                # 7) 数据完整性：分块处理长目标段必须覆盖 100% 帧（绝不静默丢尾）+ 长源库就近 corpus_center_ms 截取
                ov_chunk = root / "ov_chunk.mov"
                r_chunk = SYNC.run_lip_sync(
                    target_video=str(target_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, overlay_out=str(ov_chunk),
                    detect_stride=1, skip_asr=True,
                    max_corpus_frames=48, corpus_center_ms=2000.0, target_chunk_frames=20,
                )
                self.assertTrue(r_chunk["applied"], r_chunk)
                self.assertEqual(r_chunk["frame_stats"]["total"], 48, "chunked target must cover 100% frames without tail drop")
                self.assertGreater(r_chunk["corpus_stats"]["corpus_start_frame"], 0, "corpus window must shift near corpus_center_ms")
                with av.open(str(ov_chunk)) as cov:
                    self.assertEqual(sum(1 for _ in cov.decode(video=0)), 48)
            finally:
                VIS.YuNetOnnxDetector = orig_cls

    @unittest.skipIf(av is None, "av unavailable in minimal local env")
    def test_inanimate_false_positive_filter_and_human_skin_multiface_redline(self):
        """验证低分非肤色无机背景圆物伪框自动剔除不误触发 multi_face，同时低分真实人类肤色第二张脸 100% 保留触发 MULTI_FACE_FALLBACK。"""
        with tempfile.TemporaryDirectory(prefix="lip-fp-") as td:
            root = Path(td)
            W, H, FPS = 480, 320, 24.0
            yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)

            # 构造同人口形库（72 帧单人说话）
            corpus_frames = []
            corpus_audio_segs = []
            for i in range(72):
                phase = i % 24
                t0_s, t1_s = i / FPS, (i + 1) / FPS
                if phase < 6:
                    m_open, m_w, teeth = 0.04, 0.95, False
                elif phase < 12:
                    m_open, m_w, teeth = 0.55, 0.62, False
                    corpus_audio_segs.append((t0_s, t1_s, 360.0, 940.0))
                elif phase < 18:
                    m_open, m_w, teeth = 0.42, 1.32, True
                    corpus_audio_segs.append((t0_s, t1_s, 430.0, 2380.0))
                else:
                    m_open, m_w, teeth = 0.95, 1.05, True
                    corpus_audio_segs.append((t0_s, t1_s, 820.0, 1450.0))
                corpus_frames.append(_synth_face_frame(W, H, 240.0, 108.0, 66.0, m_open, m_w, show_teeth=teeth))
            corpus_wav = root / "corpus.wav"
            _synth_formant_wav(corpus_wav, 72 / FPS, corpus_audio_segs)
            corpus_mp4 = root / "corpus.mp4"
            SYNC._encode_full_mp4(str(corpus_mp4), corpus_frames, W, H, FPS, audio_path=str(corpus_wav))

            wa = root / "a.wav"
            _synth_formant_wav(wa, 2.0, [(0.30, 1.00, 350.0, 920.0), (1.15, 1.75, 360.0, 950.0)])
            wbs_a = [{"text": "木屋", "offsetMs": 300, "durationMs": 700}, {"text": "古堡", "offsetMs": 1150, "durationMs": 600}]

            # 场景 1：前景主脸 (240,108,iod=66) + 左后方金黄色金属圆盘 (56,88,iod=28, RGB=(224,192,120) -> Cb≈86.6<94, 非肤色)
            bg_x, bg_y, bg_iod = 56.0, 88.0, 28.0
            gold_frames = []
            skin_second_frames = []
            for _ in range(48):
                base = _synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.05, 0.95, False)
                disc_mask = np.hypot((xx - bg_x) / (bg_iod * 1.15), (yy - (bg_y + bg_iod * 0.45)) / (bg_iod * 1.48)) <= 1.0
                fg = base.copy()
                fg[disc_mask] = np.array([224, 192, 120], dtype=np.uint8)
                gold_frames.append(fg)

                # 场景 2：同一位置、同一尺度、同样低分 (score=0.65)，但为真实人类肤色 (RGB=(200,174,156) -> Cb≈114.6, Cr≈142.5)
                fs = base.copy()
                fs[disc_mask] = np.array([200, 174, 156], dtype=np.uint8)
                skin_second_frames.append(fs)

            # 直接验证 YCbCr 采样确实满足 Cb<94（非肤色）与 Cb≈114, Cr≈143（人类肤色）
            gold_can = VIS.warp_canonical(gold_frames[0], (bg_x - 0.5 * bg_iod, bg_y), (bg_x + 0.5 * bg_iod, bg_y), size=64)
            gold_cheek = np.concatenate([gold_can[32:44, 10:22].reshape(-1, 3), gold_can[32:44, 42:54].reshape(-1, 3)], axis=0)
            _, gold_cb, _ = VIS.rgb_to_ycbcr(gold_cheek)
            self.assertLess(float(np.mean(gold_cb)), 94.0)

            skin_can = VIS.warp_canonical(skin_second_frames[0], (bg_x - 0.5 * bg_iod, bg_y), (bg_x + 0.5 * bg_iod, bg_y), size=64)
            skin_cheek = np.concatenate([skin_can[32:44, 10:22].reshape(-1, 3), skin_can[32:44, 42:54].reshape(-1, 3)], axis=0)
            _, skin_cb, skin_cr = VIS.rgb_to_ycbcr(skin_cheek)
            self.assertGreaterEqual(float(np.mean(skin_cb)), 108.0)
            self.assertLessEqual(float(np.mean(skin_cb)), 122.0)
            self.assertGreaterEqual(float(np.mean(skin_cr)), 138.0)
            self.assertLessEqual(float(np.mean(skin_cr)), 148.0)

            gold_mp4 = root / "target_gold_bg.mp4"
            skin_mp4 = root / "target_skin_second.mp4"
            gold_ref_mp4 = root / "ref_gold_bg.mp4"
            SYNC._encode_full_mp4(str(gold_mp4), gold_frames, W, H, FPS)
            SYNC._encode_full_mp4(str(skin_mp4), skin_second_frames, W, H, FPS)
            SYNC._encode_full_mp4(str(gold_ref_mp4), [gold_frames[0]] * 4, W, H, FPS)

            def _make_det(fx: float, fy: float, fiod: float, score: float):
                return VIS.FaceDetection(
                    box=(fx - fiod * 1.1, fy - fiod * 0.8, fiod * 2.2, fiod * 2.6),
                    left_eye=(fx - 0.5 * fiod, fy),
                    right_eye=(fx + 0.5 * fiod, fy),
                    nose_tip=(fx, fy + 0.55 * fiod),
                    mouth_left=(fx - 0.42 * fiod, fy + 1.06 * fiod),
                    mouth_right=(fx + 0.42 * fiod, fy + 1.06 * fiod),
                    iod=fiod,
                    roll_deg=0.0,
                    yaw_ratio=0.0,
                    score=score,
                    backend="yunet_onnx",
                )

            # 直接单元测试高分红线：即使是非肤色金黄圆盘，只要 score>=0.72 也 100% 保留不剔除
            high_score_kept = VIS.filter_inanimate_false_positive_detections(
                gold_frames[0],
                [_make_det(240.0, 108.0, 66.0, 0.96), _make_det(bg_x, bg_y, bg_iod, 0.74)],
            )
            self.assertEqual(len(high_score_kept), 2)

            orig_cls = VIS.YuNetOnnxDetector

            class _PatchedBgDet:
                def __init__(self, *a, **kw):
                    self.active = True
                    self.status_note = "active"
                    self.model_sha256 = "synthetic_fp_test"

                def detect(self, rgb, score_threshold=None):
                    dets = [_make_det(240.0, 108.0, 66.0, 0.96)]
                    patch = rgb[int(bg_y):int(bg_y + 20), int(bg_x - 10):int(bg_x + 10)]
                    # 画面左后方出现圆盘或第二人脸时，模拟 YuNet 返回低分次级候选（金盘 0.64 / 肤色脸 0.65）
                    if float(patch[..., 0].mean()) > 150.0:
                        sec_score = 0.64 if float(patch[..., 2].mean()) < 138.0 else 0.65
                        dets.append(_make_det(bg_x, bg_y, bg_iod, sec_score))
                    return dets

            VIS.YuNetOnnxDetector = _PatchedBgDet
            try:
                # 1) 参考图含左后方金黄伪框：extract_reference_upper_face 同样过滤伪框返回 OK
                det_inst = _PatchedBgDet()
                ref_u, ref_c, ref_st = VIS.extract_reference_upper_face(str(gold_ref_mp4), det_inst)
                self.assertEqual(ref_st, "OK")
                self.assertIsNotNone(ref_u)
                self.assertIsNotNone(ref_c)

                # 2) 前景主脸 + 左后方低分金黄圆物伪框 -> 自动剔除，不误触发 multi_face，顺利通过
                r_gold = SYNC.run_lip_sync(
                    target_video=str(gold_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                    identity_reference=str(gold_ref_mp4),
                )
                self.assertTrue(r_gold["applied"], r_gold)
                self.assertEqual(r_gold["frame_stats"]["multi_face"], 0)

                # 3) 安全红线：前景主脸 + 左后方低分真实人类肤色小脸 (score=0.65, Cb≈114, Cr≈143) -> 100% 保留触发 MULTI_FACE_FALLBACK
                r_skin = SYNC.run_lip_sync(
                    target_video=str(skin_mp4), corpus_video=str(corpus_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                )
                self.assertFalse(r_skin["applied"], r_skin)
                self.assertEqual(r_skin["reason_code"], "MULTI_FACE_FALLBACK")
            finally:
                VIS.YuNetOnnxDetector = orig_cls

    @unittest.skipIf(av is None, "av unavailable in minimal local env")
    def test_compound_corpus_target_direct_identity_and_blink_iod_stabilization(self):
        """验证：复合多镜 corpus + 单人 target 直验 identity_reference 通过且不混入异人/多人帧；跨人 target 配同人 corpus 仍拦截；单帧眨眼眼距缩点稳像不误杀。"""
        with tempfile.TemporaryDirectory(prefix="lip-compound-") as td:
            root = Path(td)
            W, H, FPS = 480, 320, 24.0

            def _make_person_b(base_rgb: np.ndarray) -> np.ndarray:
                pb = base_rgb.copy()
                # 明显不同的上半脸结构与肤色（用于区分甲/乙）
                pb[88:124, 180:300] = np.array([20, 24, 30], dtype=np.uint8)
                pb[124:155, 195:285] = np.array([120, 92, 82], dtype=np.uint8)
                return pb

            # 1) 构造 120 帧复合多镜源片 corpus_compound.mp4：
            #    [0..23]: 镜头外乙人物（且检测器故意给更高分 0.99）；
            #    [24..47]: 镜头外双人 multi_face 画面（24/120=20% > 15%）；
            #    [48..119]: 72 帧合格单人甲口播（含闭唇/圆唇/展唇/大开口与同步原声）。
            comp_frames: list[np.ndarray] = []
            comp_audio_segs: list[tuple[float, float, float, float]] = []
            for i in range(24):
                comp_frames.append(_make_person_b(_synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.3, 1.0, False)))
            for i in range(24):
                comp_frames.append(_synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.25, 1.0, False, second_face=True))
            for k in range(72):
                i_abs = 48 + k
                phase = k % 24
                t0_s, t1_s = i_abs / FPS, (i_abs + 1) / FPS
                if phase < 6:
                    m_open, m_w, teeth = 0.04, 0.95, False
                elif phase < 12:
                    m_open, m_w, teeth = 0.55, 0.62, False
                    comp_audio_segs.append((t0_s, t1_s, 360.0, 940.0))
                elif phase < 18:
                    m_open, m_w, teeth = 0.42, 1.32, True
                    comp_audio_segs.append((t0_s, t1_s, 430.0, 2380.0))
                else:
                    m_open, m_w, teeth = 0.95, 1.05, True
                    comp_audio_segs.append((t0_s, t1_s, 820.0, 1450.0))
                comp_frames.append(_synth_face_frame(W, H, 240.0, 108.0, 66.0, m_open, m_w, show_teeth=teeth))

            comp_wav = root / "comp.wav"
            _synth_formant_wav(comp_wav, len(comp_frames) / FPS, comp_audio_segs)
            comp_mp4 = root / "corpus_compound.mp4"
            SYNC._encode_full_mp4(str(comp_mp4), comp_frames, W, H, FPS, audio_path=str(comp_wav))

            # 纯同人甲口形库（用于反例：target 为乙但 corpus 为甲时仍必须拦截 SPEAKER_IDENTITY_MISMATCH）
            pure_a_wav = root / "pure_a.wav"
            pure_a_segs = [(s0 - 48 / FPS, s1 - 48 / FPS, f1, f2) for (s0, s1, f1, f2) in comp_audio_segs]
            _synth_formant_wav(pure_a_wav, 72 / FPS, pure_a_segs)
            pure_a_mp4 = root / "corpus_pure_a.mp4"
            SYNC._encode_full_mp4(str(pure_a_mp4), comp_frames[48:], W, H, FPS, audio_path=str(pure_a_wav))

            target_a_frames = [_synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.05, 0.95, False) for _ in range(48)]
            target_a_mp4 = root / "target_a.mp4"
            SYNC._encode_full_mp4(str(target_a_mp4), target_a_frames, W, H, FPS)

            target_b_frames = [_make_person_b(f) for f in target_a_frames]
            target_b_mp4 = root / "target_b.mp4"
            SYNC._encode_full_mp4(str(target_b_mp4), target_b_frames, W, H, FPS)

            ref_a_mp4 = root / "ref_a.mp4"
            SYNC._encode_full_mp4(str(ref_a_mp4), [target_a_frames[0]] * 4, W, H, FPS)

            wa = root / "a.wav"
            _synth_formant_wav(wa, 2.0, [(0.30, 1.00, 350.0, 920.0), (1.15, 1.75, 360.0, 950.0)])
            wbs_a = [{"text": "木屋", "offsetMs": 300, "durationMs": 700}, {"text": "古堡", "offsetMs": 1150, "durationMs": 600}]

            orig_cls = VIS.YuNetOnnxDetector

            class _PatchedCompoundDet:
                def __init__(self, *a, **kw):
                    self.active = True
                    self.status_note = "active"
                    self.model_sha256 = "synthetic_compound_test"

                def detect(self, rgb, score_threshold=None):
                    # 判定是否人物乙（眼部深黑条）以模拟乙镜头高置信分 0.99、甲镜头 0.94
                    is_person_b = float(rgb[100:115, 220:260].mean()) < 40.0
                    right_face_patch = rgb[100:130, 380:460]
                    has_second = float(right_face_patch[..., 0].mean()) > 120.0
                    faces = [(240.0, 108.0, 66.0, 0.99 if is_person_b else 0.94)]
                    if has_second:
                        faces.append((240.0 + 66.0 * 2.8, 116.0, 66.0 * 0.92, 0.95))
                    return [
                        VIS.FaceDetection(
                            box=(fx - fiod * 1.1, fy - fiod * 0.8, fiod * 2.2, fiod * 2.6),
                            left_eye=(fx - 0.5 * fiod, fy),
                            right_eye=(fx + 0.5 * fiod, fy),
                            nose_tip=(fx, fy + 0.55 * fiod),
                            mouth_left=(fx - 0.42 * fiod, fy + 1.06 * fiod),
                            mouth_right=(fx + 0.42 * fiod, fy + 1.06 * fiod),
                            iod=fiod,
                            roll_deg=0.0,
                            yaw_ratio=0.0,
                            score=sc,
                            backend="yunet_onnx",
                        )
                        for fx, fy, fiod, sc in faces
                    ]

            VIS.YuNetOnnxDetector = _PatchedCompoundDet
            try:
                # 正例：复合多镜 corpus（片头高分乙 + 20% 双人镜头 + 后段单人甲）+ 合格单人甲 target -> 直验通过，且仅选入后段甲帧 (>=48)
                r_ok = SYNC.run_lip_sync(
                    target_video=str(target_a_mp4), corpus_video=str(comp_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                    identity_reference=str(ref_a_mp4),
                )
                self.assertTrue(r_ok["applied"], r_ok)
                self.assertTrue(r_ok["identity_check"]["checked"])
                self.assertTrue(r_ok["identity_check"]["matched"])
                sel_frames = r_ok["per_frame_audit"]["selected_corpus_frame"]
                self.assertTrue(all(idx >= 48 for idx in sel_frames), f"不应混入异人或多人镜头帧: {min(sel_frames)}")

                # 反例：target 为非授权人物乙，即使 corpus 是授权人物甲 -> 仍严格拦截 SPEAKER_IDENTITY_MISMATCH
                r_spoof = SYNC.run_lip_sync(
                    target_video=str(target_b_mp4), corpus_video=str(pure_a_mp4), target_audio=str(wa),
                    target_word_boundaries=wbs_a, detect_stride=1, skip_asr=True,
                    identity_reference=str(ref_a_mp4),
                )
                self.assertFalse(r_spoof["applied"], r_spoof)
                self.assertEqual(r_spoof["reason_code"], "SPEAKER_IDENTITY_MISMATCH")

                # 眨眼单帧眼距缩点稳像：第 18 / 30 帧模拟单帧眨眼眼距内缩 66 -> 54px（偏差 18%），5 帧中值稳像后仍保持 tracked
                class _BlinkIodDet:
                    active = True
                    status_note = "active"
                    model_sha256 = "synthetic_blink"

                    def __init__(self):
                        self._call = 0

                    def detect(self, rgb, score_threshold=None):
                        i = self._call
                        self._call += 1
                        fiod = 54.0 if i in (18, 30) else 66.0
                        fx, fy = 240.0, 108.0
                        return [
                            VIS.FaceDetection(
                                box=(fx - fiod * 1.1, fy - fiod * 0.8, fiod * 2.2, fiod * 2.6),
                                left_eye=(fx - 0.5 * fiod, fy),
                                right_eye=(fx + 0.5 * fiod, fy),
                                nose_tip=(fx, fy + 0.55 * fiod),
                                mouth_left=(fx - 0.42 * fiod, fy + 1.06 * fiod),
                                mouth_right=(fx + 0.42 * fiod, fy + 1.06 * fiod),
                                iod=fiod,
                                roll_deg=0.0,
                                yaw_ratio=0.0,
                                score=0.96,
                                backend="yunet_onnx",
                            )
                        ]

                tracks, _, _, _, _, _ = VIS.track_face_stream(str(target_a_mp4), _BlinkIodDet(), detect_stride=1)
                self.assertEqual(tracks[18].status, "tracked", tracks[18])
                self.assertEqual(tracks[30].status, "tracked", tracks[30])
                self.assertLess(abs(tracks[18].iod - 66.0), 3.5)
                self.assertLess(abs(tracks[30].iod - 66.0), 3.5)
            finally:
                VIS.YuNetOnnxDetector = orig_cls

    @unittest.skipIf(av is None, "av unavailable in minimal local env")
    def test_s28_av_end_to_end_silent_tail_mixed_identity_and_probe_session(self):
        """端到端真实 MP4（PyAV 流式跳帧/解码）验证：静音尾段自然回归、2A+46B 混合段拦截、--probe-speaker-only CLI 与 --session 模式。"""
        with tempfile.TemporaryDirectory(prefix="lip-s28-av-") as td:
            root = Path(td)
            W, H, FPS = 480, 320, 24.0

            def _make_person_b(base_rgb: np.ndarray) -> np.ndarray:
                pb = base_rgb.copy()
                pb[88:124, 180:300] = np.array([20, 24, 30], dtype=np.uint8)
                pb[124:155, 195:285] = np.array([120, 92, 82], dtype=np.uint8)
                return pb

            corpus_frames: list[np.ndarray] = []
            corpus_audio_segs: list[tuple[float, float, float, float]] = []
            for i in range(72):
                phase = i % 24
                t0_s, t1_s = i / FPS, (i + 1) / FPS
                if phase < 6:
                    m_open, m_w, teeth = 0.04, 0.95, False
                elif phase < 12:
                    m_open, m_w, teeth = 0.55, 0.62, False
                    corpus_audio_segs.append((t0_s, t1_s, 360.0, 940.0))
                elif phase < 18:
                    m_open, m_w, teeth = 0.42, 1.32, True
                    corpus_audio_segs.append((t0_s, t1_s, 430.0, 2380.0))
                else:
                    m_open, m_w, teeth = 0.95, 1.05, True
                    corpus_audio_segs.append((t0_s, t1_s, 820.0, 1450.0))
                corpus_frames.append(_synth_face_frame(W, H, 240.0, 108.0, 66.0, m_open, m_w, show_teeth=teeth))
            corpus_wav = root / "corpus.wav"
            _synth_formant_wav(corpus_wav, 72 / FPS, corpus_audio_segs)
            corpus_mp4 = root / "corpus.mp4"
            SYNC._encode_full_mp4(str(corpus_mp4), corpus_frames, W, H, FPS, audio_path=str(corpus_wav))

            # 1) 48 帧目标（全闭唇）+ 前半段发声、后半段 1.0s 持续静音尾段
            closed_a = _synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.04, 0.95, False)
            target_mp4 = root / "target_silent_tail.mp4"
            SYNC._encode_full_mp4(str(target_mp4), [closed_a] * 48, W, H, FPS)
            tail_wav = root / "tail.wav"
            _synth_formant_wav(tail_wav, 2.0, [(0.05, 0.95, 760.0, 1900.0)])
            tail_wbs = [{"text": "大家", "offsetMs": 50, "durationMs": 900}]

            # 2) 2 帧同人甲 + 46 帧异人乙混合段
            person_b = _make_person_b(closed_a)
            mixed_mp4 = root / "mixed_2a_46b.mp4"
            SYNC._encode_full_mp4(str(mixed_mp4), [closed_a] * 2 + [person_b] * 46, W, H, FPS)
            ref_a_mp4 = root / "ref_a.mp4"
            SYNC._encode_full_mp4(str(ref_a_mp4), [closed_a] * 4, W, H, FPS)

            # 3) 无人脸纯景物 B-roll 视频
            broll_frame = np.full((H, W, 3), 88, dtype=np.uint8)
            broll_mp4 = root / "broll_no_face.mp4"
            SYNC._encode_full_mp4(str(broll_mp4), [broll_frame] * 48, W, H, FPS)

            orig_cls = VIS.YuNetOnnxDetector

            class _PatchedAvDet:
                def __init__(self, *a, **kw):
                    self.active = True
                    self.status_note = "active"
                    self.model_sha256 = "synthetic_s28_av"

                def detect(self, rgb, score_threshold=None):
                    # 纯单色 B-roll 无脸
                    if float(np.std(rgb)) < 3.0:
                        return []
                    fx, fy, fiod = 240.0, 108.0, 66.0
                    return [
                        VIS.FaceDetection(
                            box=(fx - fiod * 1.1, fy - fiod * 0.8, fiod * 2.2, fiod * 2.6),
                            left_eye=(fx - 0.5 * fiod, fy),
                            right_eye=(fx + 0.5 * fiod, fy),
                            nose_tip=(fx, fy + 0.55 * fiod),
                            mouth_left=(fx - 0.42 * fiod, fy + 1.06 * fiod),
                            mouth_right=(fx + 0.42 * fiod, fy + 1.06 * fiod),
                            iod=fiod,
                            roll_deg=0.0,
                            yaw_ratio=0.0,
                            score=0.97,
                            backend="yunet_onnx",
                        )
                    ]

            VIS.YuNetOnnxDetector = _PatchedAvDet
            try:
                ov_tail = root / "ov_tail.mov"
                rt = SYNC.run_lip_sync(
                    target_video=str(target_mp4),
                    corpus_video=str(corpus_mp4),
                    target_audio=str(tail_wav),
                    target_word_boundaries=tail_wbs,
                    overlay_out=str(ov_tail),
                    detect_stride=1,
                    skip_asr=True,
                )
                self.assertTrue(rt["applied"], rt)
                self.assertEqual(rt["status"], "applied")
                self.assertGreaterEqual(rt["frame_stats"]["silent_rest"], 16)
                tail_weights = rt["per_frame_audit"]["weights"]
                self.assertTrue(all(w == 0.0 for w in tail_weights[-12:]), tail_weights[-18:])
                with av.open(str(ov_tail)) as cov:
                    alphas = [int(f.to_ndarray(format="rgba")[..., 3].max()) for f in cov.decode(video=0)]
                self.assertEqual(len(alphas), 48)
                self.assertTrue(all(a == 0 for a in alphas[-12:]), alphas[-18:])

                # 2A+46B 混合段必须拦截
                rmix = SYNC.run_lip_sync(
                    target_video=str(mixed_mp4),
                    corpus_video=str(corpus_mp4),
                    target_audio=str(tail_wav),
                    target_word_boundaries=tail_wbs,
                    detect_stride=1,
                    skip_asr=True,
                    identity_reference=str(ref_a_mp4),
                )
                self.assertFalse(rmix["applied"], rmix)
                self.assertEqual(rmix["reason_code"], "SPEAKER_IDENTITY_MISMATCH")
                self.assertIn("upper_ncc_p50", rmix["identity_check"])
                self.assertIn("upper_ncc_p80", rmix["identity_check"])
                self.assertIn("pass_ratio", rmix["identity_check"])

                # --probe-speaker-only CLI 与 --session 模式验证真实 MP4 跳帧探测
                buf_cli = io.StringIO()
                with contextlib.redirect_stdout(buf_cli):
                    rc = SYNC.main([
                        "--probe-speaker-only",
                        "--target-video", str(broll_mp4),
                        "--source-start-ms", "0",
                        "--source-duration-ms", "2000",
                    ])
                self.assertEqual(rc, 0)
                cli_res = json.loads(buf_cli.getvalue().strip())
                self.assertTrue(cli_res["probe_only"])
                self.assertFalse(cli_res["has_face"])
                self.assertEqual(cli_res["face_frames"], 0)
                self.assertEqual(cli_res["sampled_frames"], 3)
                self.assertTrue(cli_res["is_non_speaker_broll"])
                self.assertEqual(cli_res["reason_code"], "NON_SPEAKER_BROLL")

                sess = SYNC.LipSession()
                sess.request = 7
                buf_sess = io.StringIO()
                with contextlib.redirect_stdout(buf_sess):
                    rc2 = SYNC.main(
                        [
                            "--probe-speaker-only",
                            "--target-video", str(target_mp4),
                            "--source-start-ms", "0",
                            "--source-duration-ms", "2000",
                        ],
                        session=sess,
                    )
                self.assertEqual(rc2, 0)
                sess_res = json.loads(buf_sess.getvalue().strip())
                self.assertEqual(sess_res["request"], 7)
                self.assertTrue(sess_res["result"]["probe_only"])
                self.assertTrue(sess_res["result"]["has_face"])
                self.assertEqual(sess_res["result"]["face_frames"], 3)
                self.assertEqual(sess_res["result"]["sampled_frames"], 3)
                self.assertFalse(sess_res["result"]["is_non_speaker_broll"])
                self.assertEqual(sess_res["result"]["reason_code"], "OK")
            finally:
                VIS.YuNetOnnxDetector = orig_cls


class TestFrameLipPureNumpyRegressions(unittest.TestCase):
    """纯 numpy 合成回归单测（零 av/onnxruntime 依赖，本机与隔离容器双环境均全量实跑）。"""

    @staticmethod
    def _make_det(
        fx: float,
        fy: float,
        fiod: float,
        score: float = 0.96,
        roll_deg: float = 0.0,
        yaw_ratio: float = 0.0,
        mouth_dy: float = 1.06,
    ):
        return VIS.FaceDetection(
            box=(fx - fiod * 1.1, fy - fiod * 0.8, fiod * 2.2, fiod * 2.6),
            left_eye=(fx - 0.5 * fiod, fy),
            right_eye=(fx + 0.5 * fiod, fy),
            nose_tip=(fx, fy + 0.55 * fiod),
            mouth_left=(fx - 0.42 * fiod, fy + mouth_dy * fiod),
            mouth_right=(fx + 0.42 * fiod, fy + mouth_dy * fiod),
            iod=fiod,
            roll_deg=roll_deg,
            yaw_ratio=yaw_ratio,
            score=score,
            backend="yunet_onnx",
        )

    @staticmethod
    def _make_track(fx: float, fy: float, fiod: float, mouth_dy: float = 1.06, idx: int = 0):
        return VIS.FrameTrack(
            frame_idx=idx,
            status="tracked",
            face_count=1,
            left_eye=(fx - 0.5 * fiod, fy),
            right_eye=(fx + 0.5 * fiod, fy),
            nose_tip=(fx, fy + 0.55 * fiod),
            mouth_left=(fx - 0.42 * fiod, fy + mouth_dy * fiod),
            mouth_right=(fx + 0.42 * fiod, fy + mouth_dy * fiod),
            iod=fiod,
            weight=1.0,
        )

    @staticmethod
    def _make_shifted_wide_open_canon(
        base_closed_canon: np.ndarray,
        calib: Any,
        shift_y: float = -6.0,
        add_red_peak_at_calib_cy: bool = True,
    ) -> np.ndarray:
        """构造类似大张嘴偏移帧：在偏移纵坐标绘制上红唇+白牙+深暗腔+下红唇，并在静态 calib.cy 处放置高 Cr 红舌/红唇诱使旧重叠逻辑塌缩。"""
        out = base_closed_canon.copy().astype(np.float32)
        yy, xx = np.mgrid[0:VIS.CANON_SIZE, 0:VIS.CANON_SIZE].astype(np.float32)
        cx = float(calib.cx)
        # 先抹平旧闭唇为脸颊肤色，避免残留干扰
        skin = np.mean(out[calib.ring_mask], axis=0)
        clear_m = np.hypot((xx - cx) / 34.0, (yy - float(calib.cy)) / 24.0) <= 1.0
        out[clear_m] = skin

        my = float(calib.cy) + shift_y
        # 上下红唇外环
        outer = np.hypot((xx - cx) / 26.0, (yy - my) / 14.0) <= 1.0
        out[outer] = np.array([196.0, 74.0, 82.0], dtype=np.float32)
        # 真实大开口腔体（16px 垂直暗腔 + 上排白牙）
        cav = np.hypot((xx - cx) / 19.0, (yy - my) / 9.0) <= 1.0
        out[cav] = np.array([34.0, 24.0, 26.0], dtype=np.float32)
        teeth = cav & (yy >= my - 8.0) & (yy <= my - 3.0)
        out[teeth] = np.array([236.0, 234.0, 232.0], dtype=np.float32)
        if add_red_peak_at_calib_cy:
            # 在静态 calib.cy 处叠加高亮红唇/舌峰：旧实现 up_slice/lo_slice 在 cy_p 重叠时必然 r_up==r_lo 导致归零
            peak_row = (np.abs(yy - float(calib.cy)) <= 1.2) & (np.abs(xx - cx) <= 18.0)
            out[peak_row] = np.array([216.0, 62.0, 70.0], dtype=np.float32)
        return np.clip(np.round(out), 0, 255).astype(np.uint8)

    def test_wide_open_shifted_mouth_descriptor_never_collapses_and_closed_stays_zero(self):
        """验收项 1：大张嘴偏移帧描述子永不归零（inner_h>=6.0, open_vis>=0.65, close_vis<=0.15），且闭唇帧保持零开口。"""
        W, H = 480, 320
        fx, fy, fiod = 240.0, 108.0, 66.0
        le, re = (fx - 0.5 * fiod, fy), (fx + 0.5 * fiod, fy)
        tr = self._make_track(fx, fy, fiod)

        def to_canon(m_open: float, m_w: float, teeth: bool) -> np.ndarray:
            fr = _synth_face_frame(W, H, fx, fy, fiod, m_open, m_w, show_teeth=teeth)
            return np.clip(np.round(VIS.warp_canonical(fr, le, re)), 0, 255).astype(np.uint8)

        closed_can = to_canon(0.04, 0.95, False)
        mid_can = to_canon(0.45, 0.90, True)
        open_can = to_canon(0.90, 1.05, True)
        calib = VIS.calibrate_canonical_mouth([closed_can, mid_can, open_can], [tr, tr, tr])

        # 构造上移仰头与下移张颌两类对抗大张嘴帧（均在 calib.cy 放置最强 Cr 峰值）
        shifted_up = self._make_shifted_wide_open_canon(closed_can, calib, shift_y=-6.0, add_red_peak_at_calib_cy=True)
        shifted_dn = self._make_shifted_wide_open_canon(closed_can, calib, shift_y=7.0, add_red_peak_at_calib_cy=True)
        tr_up = self._make_track(fx, fy, fiod, mouth_dy=1.06 - 6.0 / 64.0)
        tr_dn = self._make_track(fx, fy, fiod, mouth_dy=1.06 + 7.0 / 64.0)

        d_closed = VIS.extract_mouth_descriptor(closed_can, calib, track=tr)
        d_up_tracked = VIS.extract_mouth_descriptor(shifted_up, calib, track=tr_up)
        d_up_notrack = VIS.extract_mouth_descriptor(shifted_up, calib, track=None)
        d_dn_tracked = VIS.extract_mouth_descriptor(shifted_dn, calib, track=tr_dn)

        # 闭唇（含深红唇）绝不被误判为暗腔或露齿
        self.assertLessEqual(d_closed["inner_h"], 1.5, d_closed)
        self.assertLess(d_closed["cavity"], 0.008, d_closed)

        # 浅色冷光肤色闭唇帧 + 嘴角外侧普通肤色 + 嘴下下巴阴影 + 鼻下阴影：绝不能误判白牙或暗腔
        pale_can = closed_can.copy().astype(np.float32)
        pale_skin_mask = (pale_can[..., 0] > 175) & (pale_can[..., 1] > 140)
        pale_can[pale_skin_mask] = np.array([200.0, 174.0, 156.0], dtype=np.float32)
        yy_c, xx_c = np.mgrid[0:VIS.CANON_SIZE, 0:VIS.CANON_SIZE].astype(np.float32)
        # 模拟唇角收窄使 c0:c1 外侧露出普通肤色 + 唇下 11px 下巴凹陷阴影（比脸颊暗 36 亮度）
        corner_skin = (np.abs(yy_c - float(calib.cy)) <= 6.0) & (np.abs(xx_c - float(calib.cx)) >= 10.0) & (np.abs(xx_c - float(calib.cx)) <= 16.0)
        pale_can[corner_skin] = np.array([200.0, 174.0, 156.0], dtype=np.float32)
        chin_shadow = (yy_c >= float(calib.cy) + 10.0) & (yy_c <= float(calib.cy) + 16.0) & (np.abs(xx_c - float(calib.cx)) <= 12.0)
        pale_can[chin_shadow] = np.array([154.0, 134.0, 122.0], dtype=np.float32)
        d_pale_closed = VIS.extract_mouth_descriptor(pale_can.astype(np.uint8), calib, track=tr)
        self.assertLessEqual(d_pale_closed["inner_h"], 1.5, d_pale_closed)
        self.assertLess(d_pale_closed["cavity"], 0.008, d_pale_closed)
        self.assertLess(d_pale_closed["teeth"], 0.01, d_pale_closed)

        # 大张嘴偏移帧（有无 track）必须检出真实开口高（>=8.0）与暗腔（>0.04）
        for label, d_open in (("up_tracked", d_up_tracked), ("up_notrack", d_up_notrack), ("dn_tracked", d_dn_tracked)):
            self.assertGreaterEqual(d_open["inner_h"], 8.0, f"{label}: {d_open}")
            self.assertGreater(d_open["cavity"], 0.04, f"{label}: {d_open}")

        # 归一化后大张嘴偏移帧 open_vis >= 0.65 且 close_vis <= 0.15，且有声/静音开口对比清晰（av_corr > 0.15）
        d_mid = VIS.extract_mouth_descriptor(mid_can, calib, track=tr)
        descs = [d_pale_closed] * 8 + [d_mid] * 6 + [d_up_tracked, d_up_notrack, d_dn_tracked]
        geom = SYNC._normalize_corpus_geometry(descs)
        for idx in (-3, -2, -1):
            self.assertGreaterEqual(float(geom["open"][idx]), 0.65)
            self.assertLessEqual(float(geom["close"][idx]), 0.15)
        self.assertGreaterEqual(float(geom["close"][0]), 0.85)
        energies = np.array([0.05] * 8 + [0.65] * 6 + [0.95, 0.95, 0.95], dtype=np.float32)
        inner_hs = geom["raw_inner_h"]
        av_corr = float(np.corrcoef(inner_hs, energies)[0, 1])
        self.assertGreater(av_corr, 0.15)
        self.assertGreater(float(inner_hs[8:].mean()), float(inner_hs[:8].mean()) + 2.0)

    def test_binary_occlusion_no_corner_hole_and_silent_natural_rest_blend_back(self):
        """验收项 2：keep_map=None 杜绝微笑嘴角抠洞 + 真遮挡 occ>=0.56 仍整帧回退 + 持续静音尾段闭唇原片自然回归。"""
        W, H = 480, 320
        fx, fy, fiod = 240.0, 108.0, 66.0
        le, re = (fx - 0.5 * fiod, fy), (fx + 0.5 * fiod, fy)
        tr = self._make_track(fx, fy, fiod)

        closed_can = np.clip(np.round(VIS.warp_canonical(_synth_face_frame(W, H, fx, fy, fiod, 0.04, 0.95, False), le, re)), 0, 255).astype(np.uint8)
        open_can = np.clip(np.round(VIS.warp_canonical(_synth_face_frame(W, H, fx, fy, fiod, 0.92, 1.05, True), le, re)), 0, 255).astype(np.uint8)
        occ_can = np.clip(np.round(VIS.warp_canonical(_synth_face_frame(W, H, fx, fy, fiod, 0.05, 0.95, False, occluder=True), le, re)), 0, 255).astype(np.uint8)
        calib = VIS.calibrate_canonical_mouth([closed_can, closed_can, open_can], [tr, tr, tr])

        # 1) 微笑抬头右嘴角局部暗影/色偏（未达 0.56 遮挡阈值，但旧 keep_map 会局部抠洞）
        smile_corner = closed_can.copy()
        cy_i, cx_i = int(round(calib.cy)), int(round(calib.cx))
        smile_corner[cy_i - 5 : cy_i + 6, cx_i + 12 : cx_i + 23] = np.array([76, 86, 48], dtype=np.uint8)
        occ_smile, legacy_keep = VIS.detect_mouth_occlusion(smile_corner, calib)
        self.assertLess(occ_smile, 0.56)
        self.assertLess(float(legacy_keep[calib.synth_mask > 0.95].min()), 0.35, "旧 keep_map 确实会在嘴角抠洞")

        _, alpha_no_hole, _ = VIS.prepare_mouth_layer(smile_corner, open_can, calib, frame_weight=1.0, keep_map=None)
        self.assertGreaterEqual(float(alpha_no_hole[calib.synth_mask > 0.99].min()), 0.99, "keep_map=None 必须保证实心核无抠洞")

        # 2) 真遮挡（横穿话筒挡条）必须仍满足 occ >= 0.56 整帧回退
        occ_bar, _ = VIS.detect_mouth_occlusion(occ_can, calib)
        self.assertGreaterEqual(occ_bar, 0.56)

        # 3) 持续静音尾段闭唇原片自然回归（4 帧余弦斜坡降至 0.0）；原片张嘴时不回落；发声重起前 4 帧升回 1.0
        T = 48
        valid_mask = np.ones(T, dtype=bool)
        vad = np.ones(T, dtype=np.float32) * 0.85
        close_target = np.ones(T, dtype=np.float32) * 0.10
        # 句中持续静音 [10..21]（12 帧）+ 尾段持续静音 [34..47]（14 帧）
        vad[10:22] = 0.05
        close_target[10:22] = 0.95
        vad[34:48] = 0.05
        close_target[34:48] = 0.95

        canons_closed = [closed_can] * T
        tracks = [tr] * T
        w_closed, rest_mask = SYNC.compute_silent_natural_rest_weights(valid_mask, vad, close_target, canons_closed, tracks, calib)
        self.assertTrue(bool(np.all(rest_mask[10:22])))
        self.assertTrue(bool(np.all(rest_mask[34:48])))
        # 句中静音：前 4 帧余弦降落，中间归零，发声重起前 4 帧（18..21）余弦升回，22 恢复 1.0
        self.assertAlmostEqual(float(w_closed[9]), 1.0, places=3)
        self.assertAlmostEqual(float(w_closed[10]), 0.8536, places=3)
        self.assertAlmostEqual(float(w_closed[11]), 0.5, places=3)
        self.assertAlmostEqual(float(w_closed[12]), 0.1464, places=3)
        self.assertAlmostEqual(float(w_closed[13]), 0.0, places=3)
        self.assertAlmostEqual(float(w_closed[17]), 0.0, places=3)
        self.assertAlmostEqual(float(w_closed[18]), 0.0, places=3)
        self.assertAlmostEqual(float(w_closed[19]), 0.1464, places=3)
        self.assertAlmostEqual(float(w_closed[20]), 0.5, places=3)
        self.assertAlmostEqual(float(w_closed[21]), 0.8536, places=3)
        self.assertAlmostEqual(float(w_closed[22]), 1.0, places=3)
        # 尾段静音：34..37 4 帧余弦降落，37..47 保持 0.0
        self.assertAlmostEqual(float(w_closed[34]), 0.8536, places=3)
        self.assertAlmostEqual(float(w_closed[35]), 0.5, places=3)
        self.assertAlmostEqual(float(w_closed[36]), 0.1464, places=3)
        self.assertTrue(bool(np.all(w_closed[37:48] == 0.0)))

        # 若原片在静音尾段仍在张嘴说话（inner_h > 1.5），必须保持 weight=1.0 由闭唇供体闭合
        canons_open_tail = [closed_can] * 34 + [open_can] * 14
        w_open_tail, rest_open = SYNC.compute_silent_natural_rest_weights(valid_mask, vad, close_target, canons_open_tail, tracks, calib)
        self.assertFalse(bool(np.any(rest_open[34:48])))
        self.assertTrue(bool(np.all(w_open_tail[34:48] == 1.0)))

        # 4) 端到端 run_lip_sync（纯内存流 + 真实 ffmpeg WAV，验证静音尾段回归 + 真遮挡仍整帧回退）
        with tempfile.TemporaryDirectory(prefix="lip-rest-mem-") as td:
            root = Path(td)
            FPS = 24.0
            corpus_frames: list[np.ndarray] = []
            corpus_audio_segs: list[tuple[float, float, float, float]] = []
            for i in range(72):
                phase = i % 24
                t0_s, t1_s = i / FPS, (i + 1) / FPS
                if phase < 6:
                    m_open, m_w, teeth = 0.04, 0.95, False
                elif phase < 12:
                    m_open, m_w, teeth = 0.55, 0.62, False
                    corpus_audio_segs.append((t0_s, t1_s, 360.0, 940.0))
                elif phase < 18:
                    m_open, m_w, teeth = 0.42, 1.32, True
                    corpus_audio_segs.append((t0_s, t1_s, 430.0, 2380.0))
                else:
                    m_open, m_w, teeth = 0.95, 1.05, True
                    corpus_audio_segs.append((t0_s, t1_s, 820.0, 1450.0))
                corpus_frames.append(_synth_face_frame(W, H, fx, fy, fiod, m_open, m_w, show_teeth=teeth))
            corpus_wav = root / "corpus.wav"
            _synth_formant_wav(corpus_wav, 72 / FPS, corpus_audio_segs)

            tail_wav = root / "tail.wav"
            _synth_formant_wav(tail_wav, 2.0, [(0.05, 0.95, 760.0, 1900.0)])
            tail_wbs = [{"text": "大家", "offsetMs": 50, "durationMs": 900}]

            closed_fr = _synth_face_frame(W, H, fx, fy, fiod, 0.04, 0.95, False)
            occ_fr = _synth_face_frame(W, H, fx, fy, fiod, 0.05, 0.95, False, occluder=True)
            streams = {
                "corpus": corpus_frames,
                "target_tail": [closed_fr] * 48,
                "target_occ": [occ_fr if (8 <= i <= 20) else closed_fr for i in range(48)],
            }
            orig_det = VIS.YuNetOnnxDetector
            orig_meta = VIS.probe_video_stream_meta
            orig_iter = VIS.iter_video_frames
            orig_dec = PHON.decode_audio_mono_16k

            class _MemDet:
                def __init__(self, *a, **kw):
                    self.active = True
                    self.status_note = "active"
                    self.model_sha256 = "mem_rest"

                def detect(self, rgb, score_threshold=None):
                    return [TestFrameLipPureNumpyRegressions._make_det(fx, fy, fiod, score=0.97)]

            VIS.YuNetOnnxDetector = _MemDet
            VIS.probe_video_stream_meta = lambda p: (FPS, W, H, len(streams[p]))
            VIS.iter_video_frames = lambda p, start_frame=0, max_frames=None: (
                (i, f) for i, f in enumerate(streams[p][start_frame : (None if max_frames is None else start_frame + max_frames)])
            )
            PHON.decode_audio_mono_16k = lambda p, **kw: orig_dec(str(corpus_wav) if p == "corpus" else p, **kw)
            try:
                r_tail = SYNC.run_lip_sync(
                    target_video="target_tail",
                    corpus_video="corpus",
                    target_audio=str(tail_wav),
                    target_word_boundaries=tail_wbs,
                    detect_stride=1,
                    skip_asr=True,
                )
                self.assertTrue(r_tail["applied"], r_tail)
                self.assertEqual(r_tail["status"], "applied")
                self.assertGreaterEqual(r_tail["frame_stats"]["silent_rest"], 16)
                self.assertEqual(r_tail["natural_rest_frames"], r_tail["frame_stats"]["silent_rest"])
                self.assertGreaterEqual(len(r_tail["natural_rest_ranges"]), 1)
                self.assertEqual(
                    sum(e - s for s, e in r_tail["natural_rest_ranges"]),
                    r_tail["natural_rest_frames"],
                )
                for s_r, e_r in r_tail["natural_rest_ranges"]:
                    self.assertGreaterEqual(s_r, 0)
                    self.assertLess(s_r, e_r)
                    self.assertLessEqual(e_r, 48)
                self.assertLessEqual(r_tail["qc"]["mean_seam_l1"], 8.0)
                self.assertTrue(all(w == 0.0 for w in r_tail["per_frame_audit"]["weights"][-12:]))
                self.assertTrue(all(o <= 1.5 for o in r_tail["per_frame_audit"]["synth_open_px"][-12:]))

                # 静音尾段与真实遮挡并存时，natural_rest_ranges 绝不能包含任何遮挡回退帧
                occ_in_tail_frames = [occ_fr if (8 <= i <= 20 or 38 <= i <= 41) else closed_fr for i in range(48)]
                streams["target_occ"] = occ_in_tail_frames
                r_occ = SYNC.run_lip_sync(
                    target_video="target_occ",
                    corpus_video="corpus",
                    target_audio=str(tail_wav),
                    target_word_boundaries=tail_wbs,
                    detect_stride=1,
                    skip_asr=True,
                )
                self.assertTrue(r_occ["applied"], r_occ)
                self.assertGreaterEqual(r_occ["frame_stats"]["occluded"], 15)
                self.assertTrue(all(w == 0.0 for w in r_occ["per_frame_audit"]["weights"][9:20]))
                occ_indices = set(range(8, 21)) | set(range(38, 42))
                for s_r, e_r in r_occ["natural_rest_ranges"]:
                    self.assertTrue(set(range(s_r, e_r)).isdisjoint(occ_indices), f"回退帧不得落入 natural_rest_ranges: {[s_r, e_r]}")
            finally:
                VIS.YuNetOnnxDetector = orig_det
                VIS.probe_video_stream_meta = orig_meta
                VIS.iter_video_frames = orig_iter
                PHON.decode_audio_mono_16k = orig_dec

    def test_anatomical_geometry_torso_print_transient_ghost_and_distant_skin_redline(self):
        """验收项 3：五点解剖学比例 + 躯干极小图案过滤 + 瞬态幽灵多脸收敛 + 远景真肤色旁人 100% 保持 MULTI_FACE_FALLBACK。"""
        # 1) 五点解剖学比例校验
        self.assertTrue(VIS.is_anatomically_valid_landmarks((207.0, 108.0), (273.0, 108.0), (240.0, 144.0), (212.0, 178.0), (268.0, 178.0)))
        # 畸变伪框：鼻尖在两眼之上 / 嘴心贴近两眼 / 嘴宽过窄或过宽
        self.assertFalse(VIS.is_anatomically_valid_landmarks((207.0, 108.0), (273.0, 108.0), (240.0, 105.0), (212.0, 178.0), (268.0, 178.0)))
        self.assertFalse(VIS.is_anatomically_valid_landmarks((207.0, 108.0), (273.0, 108.0), (240.0, 144.0), (212.0, 140.0), (268.0, 140.0)))
        self.assertFalse(VIS.is_anatomically_valid_landmarks((207.0, 108.0), (273.0, 108.0), (240.0, 144.0), (235.0, 178.0), (245.0, 178.0)))
        self.assertFalse(VIS.is_anatomically_valid_landmarks((207.0, 108.0), (273.0, 108.0), (240.0, 144.0), (180.0, 178.0), (300.0, 178.0)))

        # 2) 躯干正下方极小图案排除 vs 远景真实肤色旁人 100% 保留
        W, H = 480, 480
        base = _synth_face_frame(W, H, 240.0, 108.0, 70.0, 0.05, 0.95, False)
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        # 躯干正下方 (x=248, y=280 -> |dx|=8<=63, dy=172 in [129.5, 364], iod=18<=21)，哪怕是肤色且高分 0.88 也滤除
        torso_d = self._make_det(248.0, 280.0, 18.0, score=0.88)
        d0 = self._make_det(240.0, 108.0, 70.0, score=0.96)
        kept_torso = VIS.filter_inanimate_false_positive_detections(base, [d0, torso_d])
        self.assertEqual(len(kept_torso), 1)

        # 左后方远景真肤色旁人 (x=56, y=88, iod=28=0.40*iod0, score=0.65, RGB=(200,174,156)) -> 必须 100% 保留！
        skin_scene = base.copy()
        disc = np.hypot((xx - 56.0) / (28.0 * 1.15), (yy - (88.0 + 28.0 * 0.45)) / (28.0 * 1.48)) <= 1.0
        skin_scene[disc] = np.array([200, 174, 156], dtype=np.uint8)
        bystander_d = self._make_det(56.0, 88.0, 28.0, score=0.65)
        kept_bystander = VIS.filter_inanimate_false_positive_detections(skin_scene, [d0, bystander_d])
        self.assertEqual(len(kept_bystander), 2, "远景真肤色旁人绝不能被过滤！")

        # 3) Pass 1 瞬态幽灵多脸抑制：T=142, stride=2, 关键帧 12,16,18,20,26 出现远距幽灵框 -> 全部收敛回单脸
        far_ghost = self._make_det(410.0, 220.0, 26.0, score=0.76)
        dets_ghost = {k: [d0, far_ghost] if k in (12, 16, 18, 20, 26) else [d0] for k in range(0, 142, 2)}
        suppressed = VIS._suppress_transient_ghost_multiface(dets_ghost, total_frames=142)
        self.assertEqual(suppressed, 5)
        self.assertTrue(all(len(v) == 1 for v in dets_ghost.values()))

        # 反例 A：持续在场远景旁人（T=48 全段）-> 绝不抑制
        dets_persist = {k: [d0, bystander_d] for k in range(48)}
        self.assertEqual(VIS._suppress_transient_ghost_multiface(dets_persist, total_frames=48), 0)
        self.assertTrue(all(len(v) == 2 for v in dets_persist.values()))

        # 反例 B：连续跨度 L_max > 6（关键帧 16,18,20,22 -> span=7）-> 绝不抑制
        dets_long = {k: [d0, far_ghost] if k in (16, 18, 20, 22) else [d0] for k in range(0, 142, 2)}
        self.assertEqual(VIS._suppress_transient_ghost_multiface(dets_long, total_frames=142), 0)

        # 反例 C：次级框靠近主脸嘴心（dist <= 1.8 * iod0）-> 绝不抑制
        near_mouth = self._make_det(240.0 + 70.0, 108.0 + 75.0, 26.0, score=0.76)
        dets_near = {k: [d0, near_mouth] if k in (12, 16) else [d0] for k in range(0, 142, 2)}
        self.assertEqual(VIS._suppress_transient_ghost_multiface(dets_near, total_frames=142), 0)

        # 反例 D [P2-5]：长镜头同位置间歇旁人（总跨度 > 24 且次级框中心空间聚集 < 1.2 * median_iod0）-> 绝不抑制
        dets_intermittent_bystander = {k: [d0] for k in range(0, 240, 2)}
        for idx_k, (bx, by) in ((10, (56.0, 88.0)), (46, (58.0, 90.0)), (92, (55.0, 87.0)), (140, (60.0, 91.0))):
            dets_intermittent_bystander[idx_k] = [d0, self._make_det(bx, by, 26.0, score=0.65)]
        self.assertEqual(VIS._suppress_transient_ghost_multiface(dets_intermittent_bystander, total_frames=240), 0)
        self.assertEqual(len(dets_intermittent_bystander[10]), 2)
        self.assertEqual(len(dets_intermittent_bystander[140]), 2)

        # 对照：长镜头上完全随机散落在画面不同角落的孤立幽灵框（最大位移 >= 1.2 * median_iod0）-> 仍正常抑制
        dets_scattered_ghost = {k: [d0] for k in range(0, 240, 2)}
        for idx_k, (bx, by) in ((10, (40.0, 50.0)), (100, (430.0, 270.0))):
            dets_scattered_ghost[idx_k] = [d0, self._make_det(bx, by, 24.0, score=0.68)]
        self.assertEqual(VIS._suppress_transient_ghost_multiface(dets_scattered_ghost, total_frames=240), 2)

        # 4) 端到端 track_face_stream（纯内存流）：验证 142 帧瞬态幽灵+躯干极小图案收敛为 0 multi_face，而 48 帧远景真肤色旁人 100% 触发 multi_face
        streams = {
            "ghost_142": [base] * 142,
            "bystander_48": [skin_scene] * 48,
        }
        orig_meta = VIS.probe_video_stream_meta
        orig_iter = VIS.iter_video_frames
        VIS.probe_video_stream_meta = lambda p: (24.0, W, H, len(streams[p]))
        VIS.iter_video_frames = lambda p, start_frame=0, max_frames=None: (
            (i, f) for i, f in enumerate(streams[p][start_frame : (None if max_frames is None else start_frame + max_frames)])
        )
        try:
            class _GhostStreamDet:
                active = True
                status_note = "active"
                model_sha256 = "ghost_stream"

                def __init__(self):
                    self._key_idx = 0

                def detect(self, rgb, score_threshold=None):
                    f_idx = self._key_idx * 2
                    self._key_idx += 1
                    res = [d0, torso_d]
                    if f_idx in (12, 16, 18, 20, 26):
                        res.append(far_ghost)
                    return res

            g_tracks, _, _, _, _, _ = VIS.track_face_stream("ghost_142", _GhostStreamDet(), detect_stride=2)
            self.assertEqual(len(g_tracks), 142)
            self.assertEqual(sum(1 for t in g_tracks if t.status == "multi_face"), 0)
            self.assertEqual(sum(1 for t in g_tracks if t.status == "tracked"), 142)

            class _BystanderStreamDet:
                active = True
                status_note = "active"
                model_sha256 = "bystander_stream"

                def detect(self, rgb, score_threshold=None):
                    return [d0, bystander_d]

            b_tracks, _, _, _, _, _ = VIS.track_face_stream("bystander_48", _BystanderStreamDet(), detect_stride=1)
            self.assertEqual(len(b_tracks), 48)
            self.assertEqual(sum(1 for t in b_tracks if t.status == "multi_face"), 48)
        finally:
            VIS.probe_video_stream_meta = orig_meta
            VIS.iter_video_frames = orig_iter

    def test_medoid_anchor_and_multiframe_quantile_identity_verification(self):
        """验收项 4：Medoid 拒绝单帧高分异常帧 + 多帧分位数同人放行 + 异人 & 2 帧同人+46 帧异人 100% 拦截 SPEAKER_IDENTITY_MISMATCH。"""
        W, H, FPS = 480, 320, 24.0
        fx, fy, fiod = 240.0, 108.0, 66.0
        le, re = (fx - 0.5 * fiod, fy), (fx + 0.5 * fiod, fy)

        frame_a = _synth_face_frame(W, H, fx, fy, fiod, 0.05, 0.95, False)
        frame_b = frame_a.copy()
        frame_b[88:124, 180:300] = np.array([20, 24, 30], dtype=np.uint8)
        frame_b[124:155, 195:285] = np.array([120, 92, 82], dtype=np.uint8)

        can_a_192 = np.clip(np.round(VIS.warp_canonical(frame_a, le, re, size=192)), 0, 255).astype(np.uint8)
        can_b_192 = np.clip(np.round(VIS.warp_canonical(frame_b, le, re, size=192)), 0, 255).astype(np.uint8)
        can_a_64 = VIS.warp_canonical(frame_a, le, re, size=64)
        ref_upper_a = (0.299 * can_a_64[12:38, 10:54, 0] + 0.587 * can_a_64[12:38, 10:54, 1] + 0.114 * can_a_64[12:38, 10:54, 2]).astype(np.float32)
        ref_cheek_a = np.mean(
            np.concatenate([can_a_64[32:44, 10:22].reshape(-1, 3), can_a_64[32:44, 42:54].reshape(-1, 3)], axis=0),
            axis=0,
        ).astype(np.float32)

        # 1) Medoid 选锚：10 帧稳定正面甲 (q=0.92) + 1 帧异常高分异脸/眨眼偏移帧 (q=0.99) -> Medoid 拒绝 0.99 异常帧
        can_b_64 = VIS.warp_canonical(frame_b, le, re, size=64)
        upper_b = (0.299 * can_b_64[12:38, 10:54, 0] + 0.587 * can_b_64[12:38, 10:54, 1] + 0.114 * can_b_64[12:38, 10:54, 2]).astype(np.float32)
        cands = [(0, 0.99, upper_b)] + [(k, 0.92, ref_upper_a) for k in range(1, 11)]
        chosen_idx, chosen_upper = VIS.select_medoid_anchor(cands, reference_upper_y=None)
        self.assertNotEqual(chosen_idx, 0, "Medoid 必须过滤单帧最高分异常帧")
        self.assertIsNotNone(chosen_upper)
        self.assertGreater(VIS.ncc(chosen_upper, ref_upper_a), 0.99)

        # 2) 多帧刚性微平移分位数核验：同人含 ±1.0px 眼位微抖放行；异人与 2A+46B 混合段 100% 拦截
        jitter_same = []
        for k in range(15):
            dx = ((k % 3) - 1) * 0.9
            dy = (((k // 3) % 3) - 1) * 0.8
            c = np.clip(np.round(VIS.warp_canonical(frame_a, (le[0] + dx, le[1] + dy), (re[0] + dx, re[1] + dy), size=192)), 0, 255).astype(np.uint8)
            jitter_same.append(c)
        res_same = VIS.verify_multiframe_upper_face_identity(jitter_same, ref_upper_a, ref_cheek_a, max_samples=15, search_px=1.0, allow_scale=False)
        self.assertTrue(res_same["matched"], res_same)
        self.assertGreaterEqual(res_same["upper_ncc_p50"], 0.54)
        self.assertGreaterEqual(res_same["upper_ncc_p80"], 0.65)
        self.assertGreaterEqual(res_same["struct_ncc_p50"], 0.45)
        self.assertGreaterEqual(res_same["struct_ncc_p80"], 0.50)
        self.assertGreaterEqual(res_same["pass_ratio"], 0.80)

        res_diff = VIS.verify_multiframe_upper_face_identity([can_b_192] * 48, ref_upper_a, ref_cheek_a, max_samples=15, search_px=1.0, allow_scale=False)
        self.assertFalse(res_diff["matched"], res_diff)

        res_mixed = VIS.verify_multiframe_upper_face_identity([can_a_192] * 2 + [can_b_192] * 46, ref_upper_a, ref_cheek_a, max_samples=15, search_px=1.0, allow_scale=False)
        self.assertFalse(res_mixed["matched"], res_mixed)
        self.assertLess(res_mixed["pass_ratio"], 0.25)

        # 3) 端到端 run_lip_sync（纯内存流注入，无 av 依赖）验证 2A+46B 混合段返回 SPEAKER_IDENTITY_MISMATCH
        with tempfile.TemporaryDirectory(prefix="lip-id-mem-") as td:
            root = Path(td)
            wa = root / "a.wav"
            _synth_formant_wav(wa, 2.0, [(0.30, 1.00, 350.0, 920.0), (1.15, 1.75, 360.0, 950.0)])
            mixed_frames = [frame_a] * 2 + [frame_b] * 46
            ref_frames = [frame_a] * 4
            streams = {
                "mixed_target": mixed_frames,
                "ref_a": ref_frames,
            }

            orig_det = VIS.YuNetOnnxDetector
            orig_meta = VIS.probe_video_stream_meta
            orig_iter = VIS.iter_video_frames

            class _MemDet:
                def __init__(self, *a, **kw):
                    self.active = True
                    self.status_note = "active"
                    self.model_sha256 = "mem_stub"

                def detect(self, rgb, score_threshold=None):
                    return [TestFrameLipPureNumpyRegressions._make_det(fx, fy, fiod, score=0.96)]

            VIS.YuNetOnnxDetector = _MemDet
            VIS.probe_video_stream_meta = lambda p: (FPS, W, H, len(streams[p]))
            VIS.iter_video_frames = lambda p, start_frame=0, max_frames=None: (
                (i, f) for i, f in enumerate(streams[p][start_frame : (None if max_frames is None else start_frame + max_frames)])
            )
            try:
                r_mix = SYNC.run_lip_sync(
                    target_video="mixed_target",
                    corpus_video="mixed_target",
                    target_audio=str(wa),
                    detect_stride=1,
                    skip_asr=True,
                    identity_reference="ref_a",
                )
                self.assertFalse(r_mix["applied"], r_mix)
                self.assertEqual(r_mix["reason_code"], "SPEAKER_IDENTITY_MISMATCH")
                self.assertIn("upper_ncc_p50", r_mix["identity_check"])
                self.assertIn("upper_ncc_p80", r_mix["identity_check"])
                self.assertIn("struct_ncc_p50", r_mix["identity_check"])
                self.assertIn("struct_ncc_p80", r_mix["identity_check"])
                self.assertIn("pass_ratio", r_mix["identity_check"])
                self.assertIn("chroma_delta", r_mix["identity_check"])
            finally:
                VIS.YuNetOnnxDetector = orig_det
                VIS.probe_video_stream_meta = orig_meta
                VIS.iter_video_frames = orig_iter

    def test_short_blink_bridging_vs_sustained_mismatch_and_eye_occlusion(self):
        """缺陷 2 回归锁死：1~3 帧瞬态眨眼/眯眼微笑自动桥接为 tracked；持续 >5 帧、手遮眼/低分、边界缺邻帧或空间跳变 100% 保持拦截。"""
        W, H = 480, 320
        fx, fy, fiod = 240.0, 108.0, 66.0
        base_fr = _synth_face_frame(W, H, fx, fy, fiod, 0.05, 0.95, False)

        # 构造真实闭眼/眯眼微笑帧：用眼睑肤色遮住瞳孔、下压眉弓并抬颊微笑，使 Pass 2 稳像后的 l_ncc 真实跌入 [0.32, 0.44]
        blink_fr = base_fr.copy()
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        for ex in (fx - 0.5 * fiod, fx + 0.5 * fiod):
            eye_patch = np.hypot((xx - ex) / (fiod * 0.24), (yy - fy) / (fiod * 0.24)) <= 1.0
            blink_fr[eye_patch] = np.array([204, 168, 148], dtype=np.uint8)
            lid_line = (np.abs(xx - ex) <= fiod * 0.19) & (np.abs(yy - (fy + 3.5)) <= 1.6)
            blink_fr[lid_line] = np.array([104, 82, 74], dtype=np.uint8)
            # 眯眼微笑时下睑皮肤亮起、眉弓略下压偏移
            lower_brow = (np.abs(xx - ex) < fiod * 0.21) & (np.abs(yy - (fy - fiod * 0.11)) < fiod * 0.045)
            blink_fr[lower_brow] = np.array([82, 66, 60], dtype=np.uint8)
        le, re = (fx - 0.5 * fiod, fy), (fx + 0.5 * fiod, fy)
        c_base = VIS.warp_canonical(base_fr, le, re, size=64)
        y_base = (0.299 * c_base[12:38, 10:54, 0] + 0.587 * c_base[12:38, 10:54, 1] + 0.114 * c_base[12:38, 10:54, 2]).astype(np.float32)
        _, _, blink_ncc = VIS._refine_upper_face_translation(blink_fr, y_base, le, re, search_px=2.5)
        self.assertGreaterEqual(blink_ncc, 0.28, f"blink_ncc={blink_ncc}")
        self.assertLess(blink_ncc, 0.46, f"blink_ncc={blink_ncc}")

        # 手遮眼/异物挡眼帧（深黑块盖住整个眼区 -> l_ncc < 0.28）
        hand_eye_fr = base_fr.copy()
        hand_eye_fr[int(fy - 18) : int(fy + 18), int(fx - 60) : int(fx + 60)] = np.array([25, 25, 25], dtype=np.uint8)

        streams = {
            "short_blinks": [blink_fr if i in (10, 11, 12, 25) else base_fr for i in range(40)],
            "long_6f": [blink_fr if (14 <= i <= 19) else base_fr for i in range(40)],
            "hand_eye": [hand_eye_fr if i in (15, 16) else base_fr for i in range(40)],
            "edge_start": [blink_fr if i in (0, 1) else base_fr for i in range(40)],
        }
        orig_meta = VIS.probe_video_stream_meta
        orig_iter = VIS.iter_video_frames
        VIS.probe_video_stream_meta = lambda p: (24.0, W, H, len(streams[p]))
        VIS.iter_video_frames = lambda p, start_frame=0, max_frames=None: (
            (i, f) for i, f in enumerate(streams[p][start_frame : (None if max_frames is None else start_frame + max_frames)])
        )
        try:
            class _BlinkDet:
                active = True
                status_note = "active"
                model_sha256 = "blink_stub"

                def __init__(self, low_score_on: set[int] | None = None, jump_on: set[int] | None = None):
                    self._call = 0
                    self._low_score_on = low_score_on or set()
                    self._jump_on = jump_on or set()

                def detect(self, rgb, score_threshold=None):
                    idx = self._call
                    self._call += 1
                    sc = 0.68 if idx in self._low_score_on else 0.93
                    dx = 26.0 if idx in self._jump_on else 0.0
                    return [TestFrameLipPureNumpyRegressions._make_det(fx + dx, fy, fiod, score=sc)]

            # 1) 1~3 帧短眨眼（10,11,12 与 25）：全部桥接为 tracked（40/40，零 partial_fallback）
            t_ok, c_ok, _, _, _, _ = VIS.track_face_stream("short_blinks", _BlinkDet(), detect_stride=1)
            self.assertEqual(sum(1 for t in t_ok if t.status == "tracked"), 40, [t.status for t in t_ok])
            self.assertTrue(all(c is not None for c in c_ok))

            # 2) 反例 A：连续 6 帧低 NCC（>5 帧）绝不桥接
            t_long, _, _, _, _, _ = VIS.track_face_stream("long_6f", _BlinkDet(), detect_stride=1)
            self.assertTrue(all(t_long[k].status != "tracked" for k in range(14, 20)))

            # 3) 反例 B：手遮眼（l_ncc < 0.28）绝不桥接
            t_hand, _, _, _, _, _ = VIS.track_face_stream("hand_eye", _BlinkDet(), detect_stride=1)
            self.assertTrue(all(t_hand[k].status != "tracked" for k in (15, 16)))

            # 4) 反例 C：检测置信度不足（score < 0.80）绝不桥接
            t_lowsc, _, _, _, _, _ = VIS.track_face_stream("short_blinks", _BlinkDet(low_score_on={25}), detect_stride=1)
            self.assertNotEqual(t_lowsc[25].status, "tracked")

            # 5) 反例 D：片头边界缺左侧邻帧绝不桥接
            t_edge, _, _, _, _, _ = VIS.track_face_stream("edge_start", _BlinkDet(), detect_stride=1)
            self.assertNotEqual(t_edge[0].status, "tracked")
            self.assertNotEqual(t_edge[1].status, "tracked")

            # 6) 反例 E：空间位置突变（>= 0.25 * iod）绝不桥接
            t_jump, _, _, _, _, _ = VIS.track_face_stream("short_blinks", _BlinkDet(jump_on={25}), detect_stride=1)
            self.assertNotEqual(t_jump[25].status, "tracked")
        finally:
            VIS.probe_video_stream_meta = orig_meta
            VIS.iter_video_frames = orig_iter

    def test_identity_struct_ncc_cross_lighting_vs_same_lighting_different_person(self):
        """缺陷 3 回归锁死：allow_scale=False 禁止尺度凑分 + struct_ncc 放行同人跨打光（±25%亮度/侧光/微平移）且 100% 拦截同肤色同打光异五官异人。"""
        def _render_portrait_192(
            *,
            brow_y: float = -13.5,
            brow_arch: float = 3.6,
            brow_thick: float = 3.2,
            eye_rx: float = 11.4,
            eye_ry: float = 6.0,
            nose_w: float = 7.8,
            nose_y: float = 33.0,
            face_w: float = 72.0,
            hair_mode: str = "center",
            bright: float = 1.0,
            color_mul: tuple[float, float, float] = (1.0, 1.0, 1.0),
            grad_light: float = 0.0,
            dx: float = 0.0,
            dy: float = 0.0,
        ) -> np.ndarray:
            yy, xx = np.mgrid[0:VIS.CANON_SIZE, 0:VIS.CANON_SIZE].astype(np.float32)
            xx = xx - dx
            yy = yy - dy
            cx, cy, iod = 96.0, 68.0, 64.0
            r_face = np.hypot((xx - cx) / face_w, (yy - (cy + 27.0)) / 93.0)
            shade = 1.0 - 0.14 * np.clip(r_face ** 1.6, 0.0, 1.5)
            img = np.empty((VIS.CANON_SIZE, VIS.CANON_SIZE, 3), dtype=np.float32)
            img[..., 0] = 208.0 * shade
            img[..., 1] = 176.0 * shade
            img[..., 2] = 156.0 * shade
            img[r_face > 1.0] = np.array([118.0, 122.0, 128.0], dtype=np.float32)
            # 方向性打光梯度（仅加亮度不改五官结构）
            img += (grad_light * (xx - cx) / cx)[..., None]

            # 鼻梁高光 + 鼻翼阴影 + 鼻底阴影
            nose_hl = np.exp(-0.5 * ((xx - cx) / (nose_w * 0.65)) ** 2) * np.exp(-0.5 * ((yy - (cy + 16.5)) / 16.5) ** 2)
            img += (16.0 * nose_hl)[..., None]
            for sgn in (-1.0, 1.0):
                ns = np.exp(-0.5 * ((xx - (cx + sgn * nose_w * 1.15)) / 4.2) ** 2) * np.exp(-0.5 * ((yy - (cy + 19.5)) / 14.4) ** 2)
                img -= (18.0 * ns)[..., None]
            nb = np.exp(-0.5 * ((xx - cx) / (nose_w * 1.35)) ** 2) * np.exp(-0.5 * ((yy - (cy + nose_y)) / 4.5) ** 2)
            img -= (26.0 * nb)[..., None]

            # 双眼、眼睑线与眉弓
            for sgn in (-1.0, 1.0):
                ex = cx + sgn * 0.5 * iod
                sock = np.exp(-0.5 * (((xx - ex) / (eye_rx * 1.45)) ** 2 + ((yy - cy) / (eye_ry * 1.6)) ** 2))
                img -= (24.0 * sock)[..., None]
                eye = np.hypot((xx - ex) / eye_rx, (yy - cy) / eye_ry) <= 1.0
                img[eye] = np.array([232.0, 230.0, 228.0], dtype=np.float32)
                iris = np.hypot((xx - ex) / (eye_ry * 0.92), (yy - cy) / (eye_ry * 0.92)) <= 1.0
                img[iris] = np.array([44.0, 38.0, 36.0], dtype=np.float32)
                lid = np.exp(-0.5 * ((xx - ex) / (eye_rx * 1.05)) ** 2) * np.exp(-0.5 * ((yy - (cy - eye_ry * 0.85)) / 2.2) ** 2)
                img -= (55.0 * lid)[..., None]
                rel_x = (xx - ex) / (eye_rx * 1.3)
                by = cy + brow_y - brow_arch * (1.0 - rel_x ** 2)
                brow = (np.abs(rel_x) <= 1.0) * np.exp(-0.5 * ((yy - by) / brow_thick) ** 2)
                img -= (68.0 * brow)[..., None]

            if hair_mode == "center":
                hm = yy < (31.5 + 0.18 * np.abs(xx - cx))
                img[hm] = np.array([48.0, 42.0, 40.0], dtype=np.float32)
            else:
                hm = ((yy < (45.0 + 0.30 * (84.0 - xx))) & (xx < 102.0)) | (yy < 28.5)
                img[hm] = np.array([46.0, 40.0, 38.0], dtype=np.float32)

            img[..., 0] *= bright * color_mul[0]
            img[..., 1] *= bright * color_mul[1]
            img[..., 2] *= bright * color_mul[2]
            return np.clip(np.round(img), 0, 255).astype(np.uint8)

        ref_can = _render_portrait_192(hair_mode="center")
        ref64 = ref_can[::3, ::3].astype(np.float32)
        ref_upper = (0.299 * ref64[8:38, 10:54, 0] + 0.587 * ref64[8:38, 10:54, 1] + 0.114 * ref64[8:38, 10:54, 2]).astype(np.float32)
        ref_cheek = np.mean(
            np.concatenate([ref64[32:44, 10:22].reshape(-1, 3), ref64[32:44, 42:54].reshape(-1, 3)], axis=0),
            axis=0,
        ).astype(np.float32)

        # 1) 验证 allow_scale=False 严格保持眼距不变，绝不做尺度形变凑高分
        init_le = (VIS.CANON_LE[0] / 3.0, VIS.CANON_LE[1] / 3.0)
        init_re = (VIS.CANON_RE[0] / 3.0, VIS.CANON_RE[1] / 3.0)
        orig_iod = float(np.hypot(init_re[0] - init_le[0], init_re[1] - init_le[1]))
        r_le, r_re, _ = VIS._refine_upper_face_translation(ref64, ref_upper, init_le, init_re, search_px=1.0, allow_scale=False)
        new_iod = float(np.hypot(r_re[0] - r_le[0], r_re[1] - r_le[1]))
        self.assertAlmostEqual(new_iod, orig_iod, places=5)

        # 2) 同人跨不同亮度（±25%）、色温偏移、侧光梯度与轻微平移 -> 必须稳过 matched=True
        same_cross_light = [
            _render_portrait_192(hair_mode="center", bright=1.24, color_mul=(1.03, 1.00, 0.96), grad_light=22.0, dx=1.5, dy=-1.2),
            _render_portrait_192(hair_mode="center", bright=0.76, color_mul=(0.97, 1.00, 1.04), grad_light=-20.0, dx=-1.5, dy=1.2),
            _render_portrait_192(hair_mode="center", bright=1.12, eye_ry=4.9, brow_y=-12.8, dx=0.8, dy=-0.8),
        ] * 5
        res_same_light = VIS.verify_multiframe_upper_face_identity(
            same_cross_light, ref_upper, ref_cheek, max_samples=15, search_px=1.0, allow_scale=False
        )
        self.assertTrue(res_same_light["matched"], res_same_light)
        self.assertGreaterEqual(res_same_light["struct_ncc_p50"], 0.60)
        self.assertGreaterEqual(res_same_light["upper_ncc_p50"], 0.70)

        # 3) 同棚同肤色同打光异人（不同眉弓/眼型/鼻宽/斜分发型，chroma 几乎一致且原始灰度 NCC 较高）-> 必须 100% 拦截 matched=False
        diff_same_studio = [
            _render_portrait_192(
                hair_mode="side_part",
                brow_y=-18.0,
                brow_arch=6.6,
                brow_thick=2.4,
                eye_rx=9.9,
                eye_ry=4.95,
                nose_w=10.2,
                nose_y=37.8,
                face_w=66.0,
                bright=1.0,
            )
        ] * 15
        res_diff_studio = VIS.verify_multiframe_upper_face_identity(
            diff_same_studio, ref_upper, ref_cheek, max_samples=15, search_px=1.0, allow_scale=False
        )
        self.assertLess(res_diff_studio["chroma_delta"], 12.0, "确认肤色打光几乎一致（非靠色差拦截）")
        self.assertFalse(res_diff_studio["matched"], res_diff_studio)
        self.assertLess(res_diff_studio["struct_ncc_p50"], 0.45)

        # 4) 2 帧同人 + 46 帧同棚异人混合段 -> 100% 拦截
        res_mix_studio = VIS.verify_multiframe_upper_face_identity(
            [ref_can] * 2 + [diff_same_studio[0]] * 46, ref_upper, ref_cheek, max_samples=15, search_px=1.0, allow_scale=False
        )
        self.assertFalse(res_mix_studio["matched"], res_mix_studio)
        self.assertLess(res_mix_studio["struct_ncc_p50"], 0.45)

    def test_probe_speaker_only_cli_and_session_contract(self):
        """验收项 5：--probe-speaker-only（CLI 直调与 --session 模式）精确契约、采样时刻与无脸/有脸/不可用判定。"""
        W, H = 480, 320
        face_rgb = _synth_face_frame(W, H, 240.0, 108.0, 66.0, 0.05, 0.95, False)
        blank_rgb = np.full((H, W, 3), 90, dtype=np.uint8)
        recorded_ts: list[list[float]] = []

        orig_det = VIS.YuNetOnnxDetector
        orig_sample = VIS.sample_video_frames_at_ms

        class _ProbeDet:
            active_flag = True

            def __init__(self, *a, **kw):
                self.active = self.__class__.active_flag
                self.status_note = "active" if self.active else "missing_model"
                self.model_sha256 = "probe_stub"

            def detect(self, rgb, score_threshold=None):
                if not self.active or float(np.std(rgb)) < 3.0:
                    return []
                return [TestFrameLipPureNumpyRegressions._make_det(240.0, 108.0, 66.0, score=0.96)]

        recorded_windows: list[tuple[float | None, float | None]] = []

        def _fake_sample(
            path: str,
            ts_ms: list[float],
            window_start_ms: float | None = None,
            window_end_ms: float | None = None,
            max_tolerance_sec: float = 0.6,
        ):
            recorded_ts.append(list(ts_ms))
            recorded_windows.append((window_start_ms, window_end_ms))
            if path == "broll_video":
                return [blank_rgb, blank_rgb, blank_rgb]
            if path == "speaker_video":
                return [face_rgb, face_rgb, face_rgb]
            return []

        VIS.YuNetOnnxDetector = _ProbeDet
        VIS.sample_video_frames_at_ms = _fake_sample
        try:
            # 1) CLI 直接调用：无脸 B-roll -> is_non_speaker_broll=True, reason_code="NON_SPEAKER_BROLL"，且透传窗口边界
            buf1 = io.StringIO()
            with contextlib.redirect_stdout(buf1):
                rc1 = SYNC.main([
                    "--probe-speaker-only",
                    "--target-video", "broll_video",
                    "--source-start-ms", "1000",
                    "--source-duration-ms", "4000",
                    "--threads", "2",
                    "--ffmpeg", "ffmpeg",
                ])
            self.assertEqual(rc1, 0)
            res1 = json.loads(buf1.getvalue().strip())
            self.assertEqual(recorded_ts[-1], [1600.0, 3000.0, 4400.0])
            self.assertEqual(recorded_windows[-1], (1000.0, 5000.0))
            self.assertEqual(
                res1,
                {
                    "probe_only": True,
                    "has_face": False,
                    "face_frames": 0,
                    "sampled_frames": 3,
                    "is_non_speaker_broll": True,
                    "reason_code": "NON_SPEAKER_BROLL",
                },
            )

            # 2) --session 模式：有脸视频 -> is_non_speaker_broll=False, has_face=True, reason_code="OK"
            sess = SYNC.LipSession()
            sess.request = 3
            buf2 = io.StringIO()
            with contextlib.redirect_stdout(buf2):
                rc2 = SYNC.main(
                    [
                        "--probe-speaker-only",
                        "--target-video", "speaker_video",
                        "--source-start-ms", "200",
                        "--source-duration-ms", "2000",
                    ],
                    session=sess,
                )
            self.assertEqual(rc2, 0)
            res2 = json.loads(buf2.getvalue().strip())
            self.assertEqual(res2["request"], 3)
            self.assertEqual(
                res2["result"],
                {
                    "probe_only": True,
                    "has_face": True,
                    "face_frames": 3,
                    "sampled_frames": 3,
                    "is_non_speaker_broll": False,
                    "reason_code": "OK",
                },
            )

            # 3) 空帧（采样失败 sampled_frames==0）保守不得误判为 NON_SPEAKER_BROLL
            res_empty = SYNC.probe_speaker_only(target_video="unreadable", source_start_ms=0.0, source_duration_ms=2000.0)
            self.assertFalse(res_empty["is_non_speaker_broll"])
            self.assertEqual(res_empty["sampled_frames"], 0)
            self.assertEqual(res_empty["reason_code"], "OK")

            # 4) 检测器不可用 -> is_non_speaker_broll=False, reason_code="DETECTOR_UNAVAILABLE"
            _ProbeDet.active_flag = False
            res_unavail = SYNC.probe_speaker_only(target_video="broll_video", source_start_ms=0.0, source_duration_ms=2000.0)
            self.assertEqual(
                res_unavail,
                {
                    "probe_only": True,
                    "has_face": False,
                    "face_frames": 0,
                    "sampled_frames": 0,
                    "is_non_speaker_broll": False,
                    "reason_code": "DETECTOR_UNAVAILABLE",
                },
            )
        finally:
            VIS.YuNetOnnxDetector = orig_det
            VIS.sample_video_frames_at_ms = orig_sample

    def test_sample_frames_long_gop_forward_continue_and_no_zero_fallback(self):
        """审计项 [P1-3]：60fps 长 GOP 顺向续解可达目标窗；超上限截断/越界/EOF 严格丢弃，绝不回退文件第 0 帧跨窗借帧。"""

        class _FakeFrame:
            def __init__(self, idx: int, fps: float):
                self.pts = idx
                self.time = idx / fps
                self._idx = idx

            def to_ndarray(self, format: str = "rgb24") -> np.ndarray:
                # 在首像素写入帧号高/低字节便于精确验证采到的帧时刻
                arr = np.zeros((4, 4, 3), dtype=np.uint8)
                arr[0, 0, 0] = (self._idx >> 8) & 0xFF
                arr[0, 0, 1] = self._idx & 0xFF
                return arr

        class _FakeStream:
            def __init__(self, fps: float, total_frames: int):
                self.time_base = 1.0 / fps
                self.average_rate = fps
                self.base_rate = fps
                self.start_time = 0
                self.duration = total_frames
                self.thread_count = 1

        class _FakeContainer:
            def __init__(self, fps: float, total_frames: int, keyint: int):
                self.fps = fps
                self.total_frames = total_frames
                self.keyint = keyint
                self.duration = int(round((total_frames / fps) * 1_000_000))
                self.streams = type("S", (), {"video": [_FakeStream(fps, total_frames)]})()
                self.seek_calls: list[int] = []
                self._pos = 0

            def seek(self, offset: int, backward: bool = True, any_frame: bool = False, stream: Any = None):
                self.seek_calls.append(int(offset))
                if offset >= self.total_frames:
                    self._pos = self.total_frames
                else:
                    self._pos = (max(0, int(offset)) // self.keyint) * self.keyint

            def decode(self, video: int = 0):
                p = self._pos
                while p < self.total_frames:
                    yield _FakeFrame(p, self.fps)
                    p += 1

        def _frame_idx(rgb: np.ndarray) -> int:
            return (int(rgb[0, 0, 0]) << 8) | int(rgb[0, 0, 1])

        # 1) 60fps、keyint=300（5 秒长 GOP）：[4100, 4400, 4700]ms 跨越旧 180 帧截断线，仅 1 次 seek 顺向续解并命中精确帧
        c1 = _FakeContainer(fps=60.0, total_frames=360, keyint=300)
        out1 = VIS._sample_frames_from_container(
            c1, [4100.0, 4400.0, 4700.0], window_start_ms=4000.0, window_end_ms=5000.0, max_tolerance_sec=0.6
        )
        self.assertEqual(len(out1), 3)
        self.assertEqual(len(c1.seek_calls), 1, "同 GOP 升序时间戳应顺向续解而非重复 seek")
        idxs1 = [_frame_idx(f) for f in out1]
        self.assertTrue(all(240 <= ix <= 285 for ix in idxs1), idxs1)

        # 2) 极端超长 GOP（keyint=1200 @ 60fps = 20s）：请求 18500ms 超过 12s 追帧上限停在 12.0s -> 严格丢弃，不返回 12.0s 越界帧，也不回退第 0 帧！
        c2 = _FakeContainer(fps=60.0, total_frames=1200, keyint=1200)
        out2 = VIS._sample_frames_from_container(
            c2, [18500.0], window_start_ms=18000.0, window_end_ms=19500.0, max_tolerance_sec=0.6
        )
        self.assertEqual(out2, [])
        self.assertNotIn(0, c2.seek_calls, "严禁回退 seek 到第 0 帧")

        # 3) seek 越过 EOF 无帧可读 -> 严格返回空列表，绝不回退文件第 0 帧！
        c3 = _FakeContainer(fps=24.0, total_frames=240, keyint=48)
        out3 = VIS._sample_frames_from_container(
            c3, [25000.0], window_start_ms=24000.0, window_end_ms=26000.0, max_tolerance_sec=0.6
        )
        self.assertEqual(out3, [])
        self.assertNotIn(0, c3.seek_calls, "EOF 时严禁回退 seek 到第 0 帧")

    def test_natural_rest_ranges_merge_and_probe_framing_ms_contract(self):
        """审计项 [P1-1] & [P0-1]：验证 natural_rest_ranges 半开合并，以及 --probe-framing-ms CLI 与 --session 全状态契约。"""
        # 1) mask_to_half_open_ranges 半开合并校验
        self.assertEqual(SYNC.mask_to_half_open_ranges(np.zeros(10, dtype=bool)), [])
        m = np.zeros(48, dtype=bool)
        m[0:6] = True
        m[14] = True
        m[30:48] = True
        self.assertEqual(SYNC.mask_to_half_open_ranges(m), [[0, 6], [14, 15], [30, 48]])

        # 2) --probe-framing-ms 全分支（OK / NO_FACE / MULTI_FACE / POSE_OUT_OF_RANGE / UNREADABLE / DETECTOR_UNAVAILABLE）与 CLI/--session
        W, H = 1920, 1080
        rgb_ok = np.full((H, W, 3), 120, dtype=np.uint8)
        rgb_no = np.full((H, W, 3), 80, dtype=np.uint8)
        rgb_multi = np.full((H, W, 3), 160, dtype=np.uint8)
        rgb_pose = np.full((H, W, 3), 200, dtype=np.uint8)
        recorded_ms: list[list[float]] = []

        orig_det = VIS.YuNetOnnxDetector
        orig_sample = VIS.sample_video_frames_at_ms

        class _FramingDet:
            active_flag = True

            def __init__(self, *a, **kw):
                self.active = self.__class__.active_flag
                self.status_note = "active" if self.active else "missing_model"
                self.model_sha256 = "framing_stub"

            def detect(self, rgb, score_threshold=None):
                if not self.active:
                    return []
                val = int(rgb[0, 0, 0])
                if val == 80:
                    return []
                if val == 160:
                    return [
                        TestFrameLipPureNumpyRegressions._make_det(640.0, 250.0, 62.4, score=0.96),
                        TestFrameLipPureNumpyRegressions._make_det(1280.0, 260.0, 58.0, score=0.92),
                    ]
                if val == 200:
                    return [TestFrameLipPureNumpyRegressions._make_det(960.0, 260.0, 62.0, score=0.95, roll_deg=32.0)]
                return [
                    VIS.FaceDetection(
                        box=(880.0, 200.0, 160.0, 190.0),
                        left_eye=(928.8, 250.0),
                        right_eye=(991.2, 250.0),
                        nose_tip=(960.0, 286.0),
                        mouth_left=(935.0, 318.5),
                        mouth_right=(985.0, 318.5),
                        iod=62.4,
                        roll_deg=0.0,
                        yaw_ratio=0.05,
                        score=0.97,
                        backend="yunet_onnx",
                    )
                ]

        def _fake_sample_framing(
            path: str,
            ts_ms: list[float],
            window_start_ms: float | None = None,
            window_end_ms: float | None = None,
            max_tolerance_sec: float = 0.6,
        ):
            recorded_ms.append(list(ts_ms))
            mapping = {"ok": [rgb_ok], "no": [rgb_no], "multi": [rgb_multi], "pose": [rgb_pose], "bad": []}
            return mapping[path]

        VIS.YuNetOnnxDetector = _FramingDet
        VIS.sample_video_frames_at_ms = _fake_sample_framing
        try:
            # CLI 直接调用（含 0ms 边界，确保 falsy 0.0 正常触发 --probe-framing-ms）
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = SYNC.main(["--target-video", "ok", "--probe-framing-ms", "0"])
            self.assertEqual(rc, 0)
            self.assertEqual(recorded_ms[-1], [0.0])
            self.assertEqual(
                json.loads(buf.getvalue().strip()),
                {
                    "probe_framing": True,
                    "has_single_frontal_face": True,
                    "iod": 62.4,
                    "mouth_y": 318.5,
                    "frame_height": 1080,
                    "frame_width": 1920,
                    "eye_mid_x": 960.0,
                    "eye_mid_y": 250.0,
                    "chest_badge_bottom_ratio": round(min(1.0, (250.0 + 7.4 * 62.4) / 1080.0), 4),
                    "reason_code": "OK",
                },
            )

            # --session 模式包装 {"request": ..., "result": ...}
            sess = SYNC.LipSession()
            sess.request = 4
            buf_s = io.StringIO()
            with contextlib.redirect_stdout(buf_s):
                rc_s = SYNC.main(["--target-video", "ok", "--probe-framing-ms", "1250"], session=sess)
            self.assertEqual(rc_s, 0)
            self.assertEqual(recorded_ms[-1], [1250.0])
            payload_s = json.loads(buf_s.getvalue().strip())
            self.assertEqual(payload_s["request"], 4)
            self.assertEqual(payload_s["result"]["reason_code"], "OK")
            self.assertEqual(payload_s["result"]["frame_height"], 1080)

            # 其余 4 种业务分支 + 检测器不可用
            for key, expected_code in (
                ("no", "NO_FACE"),
                ("multi", "MULTI_FACE"),
                ("pose", "POSE_OUT_OF_RANGE"),
                ("bad", "UNREADABLE"),
            ):
                r = SYNC.probe_framing_at_ms(target_video=key, probe_ms=500.0)
                self.assertEqual(
                    r,
                    {
                        "probe_framing": True,
                        "has_single_frontal_face": False,
                        "iod": None,
                        "mouth_y": None,
                        "frame_height": None,
                        "reason_code": expected_code,
                    },
                )

            _FramingDet.active_flag = False
            r_unavail = SYNC.probe_framing_at_ms(target_video="ok", probe_ms=500.0)
            self.assertEqual(
                r_unavail,
                {
                    "probe_framing": True,
                    "has_single_frontal_face": False,
                    "iod": None,
                    "mouth_y": None,
                    "frame_height": None,
                    "reason_code": "DETECTOR_UNAVAILABLE",
                },
            )
        finally:
            VIS.YuNetOnnxDetector = orig_det
            VIS.sample_video_frames_at_ms = orig_sample

    def test_s29_chest_badge_and_red_background_fp_vs_bystander_redline(self):
        """S29 目标 1：胸口挂绳证件照工牌（含下胸 7.5*iod）与虚焦高饱和红橙背景物过滤 vs 侧方/远景/红灯下真人类旁人 100% 保留红线。"""
        W, H = 960, 720
        fx, fy, fiod = 480.0, 140.0, 64.0
        base = _synth_face_frame(W, H, fx, fy, fiod, 0.05, 0.95, False)
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        d0 = self._make_det(fx, fy, fiod, score=0.95)

        # 1) 规则 1：主讲人胸口挂绳工牌证件照（分别测上胸 dy=3.2*iod 与中下胸 dy=7.4*iod，微偏右 dx=+0.45*iod，iod=0.33*iod0，即使高分 0.89 且肤色也过滤）
        badge_upper = self._make_det(fx + 0.45 * fiod, fy + 3.2 * fiod, 0.33 * fiod, score=0.89)
        badge_lanyard = self._make_det(fx - 0.18 * fiod, fy + 7.4 * fiod, 0.32 * fiod, score=0.87)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(base, [d0, badge_upper])), 1)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(base, [d0, badge_lanyard])), 1)

        # 反例 A：肩外侧方小脸旁人（|dx| = 1.65*iod0 > 1.05*iod0，同胸高 dy=3.0*iod0，低分 0.65 且为真肤色）-> 必须 100% 保留！
        bx_side, by_side, biod = fx + 1.65 * fiod, fy + 3.0 * fiod, 0.32 * fiod
        side_scene = base.copy()
        disc_side = np.hypot((xx - bx_side) / (biod * 1.15), (yy - (by_side + biod * 0.45)) / (biod * 1.48)) <= 1.0
        side_scene[disc_side] = np.array([200, 174, 156], dtype=np.uint8)
        bystander_side = self._make_det(bx_side, by_side, biod, score=0.65)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(side_scene, [d0, bystander_side])), 2)

        # 反例 B：前景躯干正前方同景深儿童/蹲姿真人（头尺寸 d.iod=0.52*iod0 > 0.35*iod0）-> 必须 100% 保留！
        child_front = self._make_det(fx, fy + 4.2 * fiod, 0.52 * fiod, score=0.85)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(base, [d0, child_front])), 2)

        # 2) 规则 2：右侧远景虚焦高饱和红橙包装袋伪框（复现 hostD.mp4 实测 RGB≈(175,108,79) -> Cb≈102, Cr≈164, Cr-Cb≈62, score=0.64）-> 准确剔除
        rx_fp, ry_fp, riod = 910.0, 230.0, 18.0
        red_bag_scene = base.copy()
        disc_r = np.hypot((xx - rx_fp) / (riod * 1.2), (yy - (ry_fp + riod * 0.45)) / (riod * 1.5)) <= 1.0
        red_bag_scene[disc_r] = np.array([175, 108, 79], dtype=np.uint8)
        red_bag_det = self._make_det(rx_fp, ry_fp, riod, score=0.64)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(red_bag_scene, [d0, red_bag_det])), 1)

        # 反例 C：同样右侧位置、同样小尺寸、同样低分 0.64，但为多种真实人类肤色（偏暖黄/小麦色/深棕肤色）-> 100% 保留触发 multi_face！
        for skin_rgb in ((200, 174, 156), (188, 142, 112), (142, 100, 76), (92, 64, 48)):
            real_far = base.copy()
            real_far[disc_r] = np.array(skin_rgb, dtype=np.uint8)
            self.assertEqual(
                len(VIS.filter_inanimate_false_positive_detections(real_far, [d0, red_bag_det])),
                2,
                f"真实人类肤色 {skin_rgb} 绝不能被过滤",
            )

        # 反例 D：同位置高分红橙物（score=0.74 >= 0.72 硬红线）-> 绝不剔除
        self.assertEqual(
            len(VIS.filter_inanimate_false_positive_detections(red_bag_scene, [d0, self._make_det(rx_fp, ry_fp, riod, score=0.74)])),
            2,
        )

        # 反例 E：红色舞台灯场景（主讲人自身也偏红 RGB=(190,115,85)）下同灯旁人 -> 场景自适应放宽红橙上限，100% 保留！
        red_stage = base.copy()
        face0_mask = np.hypot((xx - fx) / (fiod * 1.15), (yy - (fy + fiod * 0.45)) / (fiod * 1.48)) <= 1.0
        red_stage[face0_mask] = np.array([190, 115, 85], dtype=np.uint8)
        red_stage[disc_r] = np.array([175, 108, 79], dtype=np.uint8)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(red_stage, [d0, red_bag_det])), 2)

        # 3) 审计项 [P2-3] 深下胸区（dy > 5.2*iod）分屏 / 画中画真脸防误滤守卫：
        # 3a) 上下分屏硬边（y=360 横贯全幅的深蓝下屏）下的下方真人（即便 score=0.80 < 0.88 且落在躯干柱内）-> 绝不误滤，保留触发 multi_face！
        split_scene = base.copy()
        split_y = int(fy + 3.4 * fiod)
        split_scene[split_y:, :] = np.array([28, 52, 88], dtype=np.uint8)
        sub_y_split = fy + 6.3 * fiod
        sub_iod = 0.30 * fiod
        split_face_mask = np.hypot((xx - fx) / (sub_iod * 1.15), (yy - (sub_y_split + sub_iod * 0.45)) / (sub_iod * 1.48)) <= 1.0
        split_scene[split_face_mask] = np.array([204, 172, 152], dtype=np.uint8)
        split_det = self._make_det(fx, sub_y_split, sub_iod, score=0.80)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(split_scene, [d0, split_det])), 2)

        # 3b) 下方画中画（PiP）清晰矩形小窗中的真人（窗宽 2.6*fiod，深色背景 + 亮边框，即便 score=0.78）-> 绝不误滤，保留触发 multi_face！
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
        pip_det = self._make_det(pip_cx, pip_cy, sub_iod, score=0.78)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(pip_scene, [d0, pip_det])), 2)

        # 3c) 无硬边框但高置信（score=0.91）且双侧背景与主讲人上胸浅衣颜色显著断层且无小工牌卡片的深区真人 -> 绝不误滤！
        soft_pip_scene = base.copy()
        grad_y0 = int(fy + 5.2 * fiod)
        # 用柔和渐变避免触发水平硬边，仅靠高置信 + 连续异色背景断层守卫保护
        for ry in range(grad_y0, H):
            alpha = min(1.0, (ry - grad_y0) / 48.0)
            soft_pip_scene[ry, :] = np.clip(
                soft_pip_scene[ry, :].astype(np.float32) * (1.0 - alpha) + np.array([26.0, 68.0, 52.0]) * alpha,
                0, 255,
            ).astype(np.uint8)
        soft_det = self._make_det(fx, fy + 6.8 * fiod, sub_iod, score=0.91)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(soft_pip_scene, [d0, soft_det])), 2)

        # 3d) 连续同色上衣上的真实挂绳工牌卡片（宽 ~1.0*fiod，即使 score=0.90）-> 仍精准剔除，保持 multi_face==0！
        real_badge_scene = base.copy()
        bcx, bcy = fx, fy + 7.2 * fiod
        real_badge_scene[int(bcy - 0.55 * fiod):int(min(H, bcy + 0.65 * fiod)), int(bcx - 0.48 * fiod):int(bcx + 0.48 * fiod)] = np.array([68, 128, 188], dtype=np.uint8)
        high_badge_det = self._make_det(bcx, bcy, 0.28 * fiod, score=0.90)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(real_badge_scene, [d0, high_badge_det])), 1)

        # 3e) 审计回归 [NEW-P1-1]：左/右贴边画中画小窗（xl<=2 或 xr>=W-3）绝不抛 ValueError 且准确保留触发 multi_face！
        W_e, H_e = 640, 560
        fiod_e = 56.0
        for edge_side in ("left", "right"):
            edge_scene = np.full((H_e, W_e, 3), (222, 218, 210), dtype=np.uint8)
            fx_e = 130.0 if edge_side == "left" else 510.0
            fy_e = 100.0
            d0_e = self._make_det(fx_e, fy_e, fiod_e, score=0.94)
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
            sub_e = self._make_det(fx_e, fy_e + 6.5 * fiod_e, 0.28 * fiod_e, score=0.80)
            kept_edge = VIS.filter_inanimate_false_positive_detections(edge_scene, [d0_e, sub_e])
            self.assertEqual(len(kept_edge), 2, f"{edge_side} 贴边画中画真脸不应崩溃且须触发 multi_face")

        # 3f) 审计回归 [NEW-P1-1]：居中单人挂绳工牌 + 左贴边扁平人名条（x=0..360 < 60% 画幅）绝不崩溃且不把挂绳工牌误放行成 multi_face！
        lt_scene = np.full((H_e, W_e, 3), (222, 218, 210), dtype=np.uint8)
        fx_lt, fy_lt = 320.0, 96.0
        d0_lt = self._make_det(fx_lt, fy_lt, fiod_e, score=0.94)
        # 在 d 上方叠加左贴边扁平人名条横幅（高 24px，未纵向包覆下方挂绳工牌）
        bar_y0 = int(fy_lt + 5.4 * fiod_e)
        lt_scene[bar_y0:bar_y0 + 24, 0:360] = np.array([24, 42, 76], dtype=np.uint8)
        lt_badge_y = fy_lt + 7.2 * fiod_e
        lt_scene[int(lt_badge_y - 0.55 * fiod_e):int(min(H_e, lt_badge_y + 0.65 * fiod_e)), int(fx_lt - 0.45 * fiod_e):int(fx_lt + 0.45 * fiod_e)] = np.array([68, 128, 188], dtype=np.uint8)
        lt_badge_det = self._make_det(fx_lt, lt_badge_y, 0.26 * fiod_e, score=0.85)
        self.assertEqual(len(VIS.filter_inanimate_false_positive_detections(lt_scene, [d0_lt, lt_badge_det])), 1)

    def test_s29_upper_lip_compression_feather_softening(self):
        """S29 目标 3：大张嘴压成闭唇帧时，上唇-人中过渡带消除上唇残线、严守鼻孔下方、且不降低口内有效像素差值。"""
        W, H = 480, 320
        fx, fy, fiod = 240.0, 108.0, 66.0
        le, re = (fx - 0.5 * fiod, fy), (fx + 0.5 * fiod, fy)
        tr = self._make_track(fx, fy, fiod)

        closed_can = np.clip(np.round(VIS.warp_canonical(_synth_face_frame(W, H, fx, fy, fiod, 0.04, 0.95, False), le, re)), 0, 255).astype(np.uint8)
        open_can = np.clip(np.round(VIS.warp_canonical(_synth_face_frame(W, H, fx, fy, fiod, 0.92, 1.15, True), le, re)), 0, 255).astype(np.uint8)
        calib = VIS.calibrate_canonical_mouth([closed_can, closed_can, open_can], [tr, tr, tr])
        self.assertIsNotNone(calib.upper_soft_mask)
        # 严格保护鼻孔以上区域（gy <= nose_y + 7.2 处 alpha 必须严格为 0）
        nose_cut = int(np.floor(calib.nose_y + 7.2))
        self.assertEqual(float(calib.upper_soft_mask[:nose_cut, :].max()), 0.0)

        # 构造上抬大笑目标帧（在旧上羽化带内绘制上抬红唇与暗腔边线）
        raised_smile = open_can.copy().astype(np.float32)
        yy, xx = np.mgrid[0:VIS.CANON_SIZE, 0:VIS.CANON_SIZE].astype(np.float32)
        upper_ghost_band = (yy >= calib.cy - calib.ry_up * 0.92) & (yy <= calib.cy - calib.ry_up * 0.72) & (np.abs(xx - calib.cx) <= 22.0)
        raised_smile[upper_ghost_band] = np.array([175.0, 60.0, 68.0], dtype=np.float32)
        raised_u8 = np.clip(np.round(raised_smile), 0, 255).astype(np.uint8)

        layer0, alpha0, _ = VIS.prepare_mouth_layer(raised_u8, closed_can, calib, 1.0, compression_strength=0.0)
        layer1, alpha1, _ = VIS.prepare_mouth_layer(raised_u8, closed_can, calib, 1.0, compression_strength=1.0)
        comp0 = raised_smile * (1.0 - alpha0[..., None]) + layer0 * alpha0[..., None]
        comp1 = raised_smile * (1.0 - alpha1[..., None]) + layer1 * alpha1[..., None]

        # 1) 上抬残线处（upper_ghost_band）新合成应显著更贴近闭唇供体肤色（减少残线残留）
        err0 = float(np.mean(np.abs(comp0[upper_ghost_band] - closed_can.astype(np.float32)[upper_ghost_band])))
        err1 = float(np.mean(np.abs(comp1[upper_ghost_band] - closed_can.astype(np.float32)[upper_ghost_band])))
        self.assertLess(err1, err0 * 0.65, f"上唇残线误差应显著降低: old={err0:.2f}, new={err1:.2f}")

        # 2) 口内有效口型差值不得下降（保障 effect-verification）
        in_diff0 = float(np.mean(np.abs(comp0[calib.inner_mask] - raised_smile[calib.inner_mask])))
        in_diff1 = float(np.mean(np.abs(comp1[calib.inner_mask] - raised_smile[calib.inner_mask])))
        self.assertGreaterEqual(in_diff1, in_diff0 - 0.5)

    def test_s29_probe_framing_reference_image_contract(self):
        """S29 跨包冻结契约：--probe-framing-ms --reference-image（7.4*iod 标尺、中下胸工牌区 ref_badge_zone_*、衣领同但工牌异、裁切边界与 --session）。"""
        W, H = 960, 720
        fx, fy, fiod = 480.0, 110.0, 56.0
        # 构造带真实中下胸挂绳工牌图案（[4.5..8.3*iod]）的参考图与同人同牌目标图
        ref_rgb = _synth_face_frame(W, H, fx, fy, fiod, 0.05, 0.95, False)
        by0, by1 = int(fy + 5.2 * fiod), int(fy + 7.6 * fiod)
        bx0, bx1 = int(fx - 0.55 * fiod), int(fx + 0.55 * fiod)
        # 参考工牌：蓝顶 + 明黄圆徽 + 浅白底
        ref_rgb[by0:by1, bx0:bx1] = np.array([235, 238, 242], dtype=np.uint8)
        ref_rgb[by0:by0 + int(0.6 * fiod), bx0:bx1] = np.array([58, 128, 196], dtype=np.uint8)
        ref_rgb[by0 + int(0.4 * fiod):by0 + int(1.0 * fiod), int(fx - 0.25 * fiod):int(fx + 0.25 * fiod)] = np.array([242, 198, 42], dtype=np.uint8)
        same_rgb = ref_rgb.copy()

        # 仅换错版深色证件照工牌（上胸衣领 [1.8..4.5*iod] 100% 完全相同，验证 ref_chest_* 不被相同衣领淹没！）
        wrong_badge_rgb = ref_rgb.copy()
        wrong_badge_rgb[by0:by1, bx0:bx1] = np.array([42, 66, 118], dtype=np.uint8)
        wrong_badge_rgb[by0 + int(0.9 * fiod):by1 - int(0.3 * fiod), int(fx - 0.35 * fiod):int(fx + 0.35 * fiod)] = np.array([24, 24, 28], dtype=np.uint8)

        # 异人异装目标图
        diff_rgb = wrong_badge_rgb.copy()
        diff_rgb[int(fy - 16):int(fy + 16), int(fx - 50):int(fx + 50)] = np.array([28, 32, 38], dtype=np.uint8)
        diff_rgb[int(fy + 1.8 * fiod):int(fy + 4.5 * fiod), int(fx - 1.25 * fiod):int(fx + 1.25 * fiod)] = np.array([30, 165, 95], dtype=np.uint8)

        # 近景压牌/裁牌目标图（画幅底边截断工牌区至 visible_ratio < 0.55，且 chest_badge_bottom_ratio >= 0.80）
        crop_mid_h = int(fy + 6.1 * fiod)  # visible_ratio ≈ (6.1 - 4.5) / 3.8 ≈ 0.421
        crop_mid_rgb = ref_rgb[:crop_mid_h, :].copy()
        # 极近景重度裁牌（visible_ratio < 0.25 -> 不输出 ref_badge_zone_ncc / ref_badge_zone_chroma_l1）
        crop_heavy_h = int(fy + 5.0 * fiod)  # visible_ratio ≈ (5.0 - 4.5) / 3.8 ≈ 0.132
        crop_heavy_rgb = ref_rgb[:crop_heavy_h, :].copy()

        noface_rgb = np.full((H, W, 3), 90, dtype=np.uint8)

        orig_det = VIS.YuNetOnnxDetector
        orig_sample = VIS.sample_video_frames_at_ms

        class _RefFramingDet:
            def __init__(self, *a, **kw):
                self.active = True
                self.status_note = "active"
                self.model_sha256 = "ref_framing_stub"

            def detect(self, rgb, score_threshold=None):
                if float(np.std(rgb)) < 3.0:
                    return []
                return [TestFrameLipPureNumpyRegressions._make_det(fx, fy, fiod, score=0.96)]

        mapping = {
            "same": [same_rgb],
            "wrong_badge": [wrong_badge_rgb],
            "diff": [diff_rgb],
            "crop_mid": [crop_mid_rgb],
            "crop_heavy": [crop_heavy_rgb],
            "ref": [ref_rgb],
            "ref_noface": [noface_rgb],
        }
        VIS.YuNetOnnxDetector = _RefFramingDet
        VIS.sample_video_frames_at_ms = lambda p, ts, **kw: mapping.get(p, [])
        try:
            # 1) 同人同牌 CLI 调用
            buf1 = io.StringIO()
            with contextlib.redirect_stdout(buf1):
                rc1 = SYNC.main(["--target-video", "same", "--probe-framing-ms", "1000", "--reference-image", "ref"])
            self.assertEqual(rc1, 0)
            r_same = json.loads(buf1.getvalue().strip())
            self.assertTrue(r_same["has_single_frontal_face"])
            self.assertEqual(r_same["frame_width"], W)
            self.assertEqual(r_same["frame_height"], H)
            self.assertEqual(r_same["eye_mid_x"], fx)
            self.assertEqual(r_same["eye_mid_y"], fy)
            self.assertAlmostEqual(r_same["chest_badge_bottom_ratio"], min(1.0, (fy + 7.4 * fiod) / H), places=4)
            self.assertLess(r_same["chest_badge_bottom_ratio"], 0.80)
            self.assertTrue(r_same["ref_match_checked"])
            self.assertGreater(r_same["ref_upper_face_ncc"], 0.95)
            self.assertLess(r_same["ref_upper_face_chroma_dist"], 1.0)
            self.assertAlmostEqual(r_same["ref_badge_zone_visible_ratio"], 1.0, places=4)
            self.assertGreater(r_same["ref_badge_zone_ncc"], 0.95)
            self.assertLess(r_same["ref_badge_zone_chroma_l1"], 1.0)
            self.assertGreater(r_same["ref_chest_ncc"], 0.95)
            self.assertLess(r_same["ref_chest_chroma_l1"], 1.0)

            # 2) 上胸衣领 100% 相同但中下胸工牌错版 -> ref_badge_zone_* 与 ref_chest_*（最差侧）精准暴露工牌差异！
            r_wb = SYNC.probe_framing_at_ms(target_video="wrong_badge", probe_ms=1000.0, reference_image="ref")
            self.assertTrue(r_wb["ref_match_checked"])
            self.assertGreater(r_wb["ref_upper_face_ncc"], 0.95)
            self.assertLess(r_wb["ref_badge_zone_ncc"], 0.65)
            self.assertGreater(r_wb["ref_badge_zone_chroma_l1"], 25.0)
            self.assertEqual(r_wb["ref_chest_ncc"], r_wb["ref_badge_zone_ncc"])
            self.assertEqual(r_wb["ref_chest_chroma_l1"], r_wb["ref_badge_zone_chroma_l1"])

            # 3) 异人异装 --session 模式调用
            sess = SYNC.LipSession()
            sess.request = 9
            buf2 = io.StringIO()
            with contextlib.redirect_stdout(buf2):
                rc2 = SYNC.main(["--target-video", "diff", "--probe-framing-ms", "1000", "--reference-image", "ref"], session=sess)
            self.assertEqual(rc2, 0)
            p_diff = json.loads(buf2.getvalue().strip())
            self.assertEqual(p_diff["request"], 9)
            r_diff = p_diff["result"]
            self.assertTrue(r_diff["ref_match_checked"])
            self.assertLess(r_diff["ref_upper_face_ncc"], 0.40)
            self.assertGreater(r_diff["ref_chest_chroma_l1"], 40.0)

            # 4) 近景裁牌边界：visible_ratio ∈ [0.25, 0.55) 保留输出且 chest_badge_bottom_ratio >= 0.80；
            #    visible_ratio < 0.25 时省略 ref_badge_zone_ncc / ref_badge_zone_chroma_l1 仅报告可见占比
            r_cmid = SYNC.probe_framing_at_ms(target_video="crop_mid", probe_ms=1000.0, reference_image="ref")
            self.assertGreaterEqual(r_cmid["chest_badge_bottom_ratio"], 0.80)
            self.assertLess(r_cmid["ref_badge_zone_visible_ratio"], 0.55)
            self.assertGreaterEqual(r_cmid["ref_badge_zone_visible_ratio"], 0.25)
            self.assertIn("ref_badge_zone_ncc", r_cmid)
            self.assertIn("ref_badge_zone_chroma_l1", r_cmid)

            r_cheavy = SYNC.probe_framing_at_ms(target_video="crop_heavy", probe_ms=1000.0, reference_image="ref")
            self.assertEqual(r_cheavy["chest_badge_bottom_ratio"], 1.0)
            self.assertLess(r_cheavy["ref_badge_zone_visible_ratio"], 0.25)
            self.assertNotIn("ref_badge_zone_ncc", r_cheavy)
            self.assertNotIn("ref_badge_zone_chroma_l1", r_cheavy)
            self.assertIn("ref_chest_ncc", r_cheavy)

            # 5) 参考图无人脸：基础构图字段仍返回 OK，但不附加 ref_match_checked
            r_no_ref = SYNC.probe_framing_at_ms(target_video="same", probe_ms=1000.0, reference_image="ref_noface")
            self.assertTrue(r_no_ref["has_single_frontal_face"])
            self.assertNotIn("ref_match_checked", r_no_ref)
        finally:
            VIS.YuNetOnnxDetector = orig_det
            VIS.sample_video_frames_at_ms = orig_sample


if __name__ == "__main__":
    unittest.main()
