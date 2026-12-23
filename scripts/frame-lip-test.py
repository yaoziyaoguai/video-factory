"""非专案、可重复、纯合成的真口型引擎单元测试（含 YuNet 摘要门禁、同长同气口 A/B 不同口形、口外零改动、遮挡与多人回退）。"""
from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

import av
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


if __name__ == "__main__":
    unittest.main()
