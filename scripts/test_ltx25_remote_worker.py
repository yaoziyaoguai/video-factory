#!/usr/bin/env python3
"""Dedicated offline acceptance test suite for Colab LTX-2.5 remote worker (LTX-2 v1.6.3).

Covers without GPU allocation, credentials, or network:
1. Pinned upstream code/model SHA & real `importlib.metadata` startup version verification.
2. Official LTX-2 v1.6.3 release signatures for load/stream_chunks/encode_media_segments
   (including real MP4 encoding via ffmpeg and both audio/muted modes).
3. 3-shot single-process batch daemon reuse with official `RetentionPolicy` and public-API hit proof.
4. Honest `NO_RETENTION_POLICY` behavior (never fabricates `warm_memory` on low-RAM / disk offload).
5. Fail-fast explicit termination on missing required assets & incompatible flags.
6. Drive/local cache evidence, corrupt safetensors quarantine, manifest rebuild, and legacy revision compat.
7. Strictly 1 inference/shot with zero CLI fallback or second inference on errors.
8. `mock_inference_mp4` compatibility & static source-hygiene invariants.
"""

from __future__ import annotations

import contextlib
import dataclasses
import enum
import hashlib
import importlib.metadata
import importlib.util
import json
import os
import pathlib
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKER_PATH = REPO_ROOT / ".agents" / "skills" / "colab-ltx-video" / "scripts" / "ltx25_remote_worker.py"


def load_worker_module() -> Any:
    spec = importlib.util.spec_from_file_location("ltx25_remote_worker_e1_test", str(WORKER_PATH))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


WORKER = load_worker_module()


# --- Helpers for valid test media & safetensors fixtures ---


def write_safetensors(
    dest: pathlib.Path,
    *,
    tensors: dict[str, int] | None = None,
    metadata: dict[str, str] | None = None,
    payload_byte: bytes = b"\x01",
) -> pathlib.Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tensor_sizes = tensors or {"weight": 256}
    header: dict[str, Any] = {}
    if metadata is not None:
        header["__metadata__"] = metadata
    offset = 0
    for name, nbytes in tensor_sizes.items():
        header[name] = {"dtype": "BF16", "shape": [max(1, nbytes // 2)], "data_offsets": [offset, offset + nbytes]}
        offset += nbytes
    header_bytes = json.dumps(header).encode("utf-8")
    dest.write_bytes(struct.pack("<Q", len(header_bytes)) + header_bytes + (payload_byte * offset))
    return dest


def write_valid_gemma4_safetensors(
    dest: pathlib.Path,
    *,
    include_config: bool = True,
    model_type: str = "gemma4_unified",
    include_tokenizer_tensor: bool = True,
    include_embedded_assets: bool = True,
    write_sidecar_assets: bool = False,
    payload_byte: bytes = b"\x01",
    rev_tag: str | None = None,
) -> pathlib.Path:
    metadata: dict[str, str] = {"format": "pt"}
    if rev_tag is not None:
        metadata["rev_tag"] = rev_tag
    if include_config:
        metadata["gemma_config"] = json.dumps({"model_type": model_type, "hidden_size": 3840})
    if include_embedded_assets:
        metadata["hf_asset__tokenizer_config.json"] = json.dumps({"tokenizer_class": "GemmaTokenizerFast"})
        metadata["hf_asset__processor_config.json"] = json.dumps({"processor_class": "Gemma4Processor"})
    tensors = {"embed_tokens.weight": 256}
    if include_tokenizer_tensor:
        tensors["tokenizer_json"] = 128
    write_safetensors(dest, tensors=tensors, metadata=metadata, payload_byte=payload_byte)
    if write_sidecar_assets:
        (dest.parent / "tokenizer_config.json").write_text('{"tokenizer_class": "GemmaTokenizerFast"}', encoding="utf-8")
        (dest.parent / "processor_config.json").write_text('{"processor_class": "Gemma4Processor"}', encoding="utf-8")
    return dest


def _sha256_bytes(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def populate_valid_ltx25_cache(
    cache_dir: pathlib.Path,
    *,
    vae_variant: str = "conv",
    model_revision: str = WORKER.LTX25_VERIFIED_MODEL_REVISION,
    payload_byte: bytes = b"\x01",
    rev_tag: str = "verified",
) -> tuple[dict[str, pathlib.Path], dict[str, dict[str, Any]]]:
    """Seed a genuine revision-isolated cache with provenance + manifest and return `(paths, digests)`."""
    def _seed_dl(*, repo_id: str, filename: str, revision: str, local_dir: pathlib.Path, token: str | None) -> pathlib.Path:
        dest = pathlib.Path(local_dir) / filename
        if "gemma4" in filename:
            return write_valid_gemma4_safetensors(dest, payload_byte=payload_byte, rev_tag=rev_tag)
        return write_safetensors(dest, tensors={"weight": 512}, metadata={"format": "pt", "rev_tag": rev_tag}, payload_byte=payload_byte)

    paths, _ = WORKER.verify_or_download_ltx25_weights(
        cache_dir, vae_variant=vae_variant, model_revision=model_revision, downloader=_seed_dl
    )
    req_files = WORKER.required_ltx25_files(vae_variant)
    digests = {
        rel: {"size_bytes": paths[role].stat().st_size, "sha256": _sha256_bytes(paths[role])}
        for role, rel in req_files.items()
    }
    return paths, digests


def make_fixture_weight_verifier(expected_digests: dict[str, dict[str, Any]]) -> Any:
    return lambda cdir, **kw: WORKER.verify_or_download_ltx25_weights(
        cdir, expected_digests=expected_digests, **kw
    )


def write_sample_png(dest: pathlib.Path) -> pathlib.Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=navy:s=320x180:d=0.05", "-frames:v", "1", str(dest)],
        check=True,
    )
    return dest


def write_real_mp4(dest: pathlib.Path, *, width: int = 1280, height: int = 704, duration: float = 0.5, fps: float = 24.0, with_audio: bool = True) -> pathlib.Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", f"testsrc=size={width}x{height}:rate={int(round(fps))}:duration={duration}",
    ]
    if with_audio:
        cmd.extend(["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=24000:duration={duration}"])
    cmd.extend(["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"])
    if with_audio:
        cmd.extend(["-c:a", "aac", "-shortest"])
    else:
        cmd.append("-an")
    cmd.append(str(dest))
    subprocess.run(cmd, check=True)
    return dest


# --- Strict Lightricks/LTX-2 v1.6.3 signature-matching runtime test doubles ---


def make_fake_v163_runtime(
    *,
    fail_on_stream: Exception | None = None,
    fail_on_encode: Exception | None = None,
    yield_zero_segments: bool = False,
    cuda_available: bool = True,
    sm_capability: tuple[int, int] = (8, 0),
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Construct strict v1.6.3 API test doubles enforcing exact upstream release signatures."""
    import numpy as np

    trace: dict[str, Any] = {
        "pipeline_inits": 0,
        "stream_chunks_calls": 0,
        "encode_calls": 0,
        "inference_mode_active_in_stream": [],
        "inference_mode_active_in_segments": [],
        "encode_video_chunks_numbers": [],
        "encode_saw_audio": [],
        "offload_modes": [],
        "placement_policies": [],
        "registry_clear_calls": 0,
        "cuda_empty_cache_calls": 0,
        "model_paths_used": [],
        "quant_policies_used": [],
        "linear_input_dtypes": [],
        "sdpa_input_dtypes": [],
        "sdpa_kernel_calls": [],
    }

    in_inference_mode = [False]

    class FakeDevice:
        def __init__(self, spec: str) -> None:
            self.type = spec.split(":")[0]
            self.spec = spec

        def __eq__(self, other: object) -> bool:
            return isinstance(other, FakeDevice) and self.spec == other.spec

        def __repr__(self) -> str:
            return f"device({self.spec!r})"

    class FakeTensor:
        """Minimal numpy-backed tensor for offline verification of pre-Ampere FP16 scaling math."""

        def __init__(self, arr: Any, *, dtype: str = "bfloat16", is_cuda: bool = True) -> None:
            self.arr = np.asarray(arr, dtype=np.float32)
            self.dtype = dtype
            self.is_cuda = is_cuda

        @property
        def shape(self) -> tuple[int, ...]:
            return tuple(self.arr.shape)

        @property
        def ndim(self) -> int:
            return int(self.arr.ndim)

        def is_floating_point(self) -> bool:
            return self.dtype in ("bfloat16", "float16", "float32")

        def detach(self) -> FakeTensor:
            return self

        def abs(self) -> FakeTensor:
            return FakeTensor(np.abs(self.arr), dtype=self.dtype, is_cuda=self.is_cuda)

        def amax(self, dim: Any = None, keepdim: bool = False) -> FakeTensor:
            return FakeTensor(np.max(self.arr, axis=dim, keepdims=keepdim), dtype=self.dtype, is_cuda=self.is_cuda)

        def clamp(self, min: float | None = None, max: float | None = None) -> FakeTensor:  # noqa: A002
            return FakeTensor(np.clip(self.arr, min, max), dtype=self.dtype, is_cuda=self.is_cuda)

        def to(self, dtype: str) -> FakeTensor:
            return FakeTensor(self.arr.copy(), dtype=dtype, is_cuda=self.is_cuda)

        def view(self, *shape: int) -> FakeTensor:
            return FakeTensor(self.arr.reshape(shape), dtype=self.dtype, is_cuda=self.is_cuda)

        def reshape(self, *shape: int) -> FakeTensor:
            return FakeTensor(self.arr.reshape(shape), dtype=self.dtype, is_cuda=self.is_cuda)

        def transpose(self, d0: int, d1: int) -> FakeTensor:
            return FakeTensor(np.swapaxes(self.arr, d0, d1), dtype=self.dtype, is_cuda=self.is_cuda)

        def unsqueeze(self, dim: int) -> FakeTensor:
            return FakeTensor(np.expand_dims(self.arr, axis=dim), dtype=self.dtype, is_cuda=self.is_cuda)

        def __truediv__(self, other: Any) -> FakeTensor:
            val = other.arr if isinstance(other, FakeTensor) else other
            return FakeTensor(self.arr / val, dtype=self.dtype, is_cuda=self.is_cuda)

        def __mul__(self, other: Any) -> FakeTensor:
            val = other.arr if isinstance(other, FakeTensor) else other
            return FakeTensor(self.arr * val, dtype=self.dtype, is_cuda=self.is_cuda)

        def __add__(self, other: Any) -> FakeTensor:
            val = other.arr if isinstance(other, FakeTensor) else other
            return FakeTensor(self.arr + val, dtype=self.dtype, is_cuda=self.is_cuda)

    class FakeCuda:
        @staticmethod
        def is_available() -> bool:
            return cuda_available

        @staticmethod
        def get_device_capability(_idx: int = 0) -> tuple[int, int]:
            return sm_capability

        @staticmethod
        def get_device_properties(_idx: int) -> Any:
            return type(
                "Props",
                (),
                {
                    "name": "Tesla T4" if sm_capability < (8, 0) else ("NVIDIA L4" if sm_capability == (8, 9) else "NVIDIA A100-SXM4-40GB"),
                    "total_memory": int((14.6 if sm_capability < (8, 0) else (22.5 if sm_capability == (8, 9) else 40.0)) * (1024**3)),
                    "major": sm_capability[0],
                    "minor": sm_capability[1],
                },
            )()

        @staticmethod
        def empty_cache() -> None:
            trace["cuda_empty_cache_calls"] += 1

    class FakeSDPBackend(enum.Enum):
        CUDNN_ATTENTION = "cudnn"
        FLASH_ATTENTION = "flash"
        EFFICIENT_ATTENTION = "efficient"
        MATH = "math"

    @contextlib.contextmanager
    def fake_sdpa_kernel(backends: list[Any], *, set_priority: bool = False) -> Any:
        trace["sdpa_kernel_calls"].append(([b.name for b in backends], set_priority))
        yield

    class FakeFunctional:
        @staticmethod
        def linear(inp: FakeTensor, weight: FakeTensor, bias: FakeTensor | None = None) -> FakeTensor:
            trace["linear_input_dtypes"].append((inp.dtype, weight.dtype))
            out = inp.arr @ weight.arr.T
            if bias is not None:
                out = out + bias.arr
            return FakeTensor(out, dtype=inp.dtype, is_cuda=inp.is_cuda)

        @staticmethod
        def scaled_dot_product_attention(
            q: FakeTensor,
            k: FakeTensor,
            v: FakeTensor,
            attn_mask: FakeTensor | None = None,
            dropout_p: float = 0.0,
            is_causal: bool = False,
        ) -> FakeTensor:
            trace["sdpa_input_dtypes"].append((q.dtype, k.dtype, v.dtype, attn_mask.dtype if attn_mask is not None else None))
            return FakeTensor(v.arr.copy(), dtype=q.dtype, is_cuda=q.is_cuda)

    class FakeNN:
        functional = FakeFunctional()

    class FakePytorchAttention:
        def __call__(self, q: FakeTensor, k: FakeTensor, v: FakeTensor, heads: int, mask: FakeTensor | None = None) -> FakeTensor:
            b, _, dim_head = q.shape
            dim_head //= heads
            qh, kh, vh = (t.view(b, -1, heads, dim_head).transpose(1, 2) for t in (q, k, v))
            out = FakeTorch.nn.functional.scaled_dot_product_attention(qh, kh, vh, attn_mask=mask, dropout_p=0.0, is_causal=False)
            return out.transpose(1, 2).reshape(b, -1, heads * dim_head)

    fake_attention_module = type("FakeAttentionModule", (), {"PytorchAttention": FakePytorchAttention})()

    class FakeTorch:
        bfloat16 = "bfloat16"
        float16 = "float16"
        float32 = "float32"
        cuda = FakeCuda()
        nn = FakeNN()
        TensorCls = FakeTensor

        @staticmethod
        def device(spec: str) -> FakeDevice:
            return FakeDevice(spec)

        @staticmethod
        @contextlib.contextmanager
        def inference_mode() -> Any:
            prev = in_inference_mode[0]
            in_inference_mode[0] = True
            try:
                yield
            finally:
                in_inference_mode[0] = prev

    class FakeAllocatorTrimStrategy(enum.Enum):
        TRIM = "trim"

    class FakeOffloadMode(enum.Enum):
        NONE = "none"
        CPU = "cpu"
        DISK = "disk"

    class FakeDiffVAEMode(enum.Enum):
        CHUNKED_EAGER = "chunked_eager"

    AUTO_TILING = object()

    @dataclasses.dataclass(frozen=True)
    class FakePlacement:
        device: FakeDevice | None
        pin_memory: bool = False

        def __post_init__(self) -> None:
            if self.pin_memory and (self.device is None or self.device.type != "cpu"):
                raise ValueError("pin_memory requires a CPU placement")

    NO_RETENTION = FakePlacement(None)

    @dataclasses.dataclass(frozen=True)
    class FakeRetentionPolicy:
        clean: FakePlacement = NO_RETENTION
        active: FakePlacement = NO_RETENTION
        lora: FakePlacement = NO_RETENTION

        def placement(self, kind: str) -> FakePlacement:
            return self.active if kind == "active" else self.clean

    NO_RETENTION_POLICY = FakeRetentionPolicy()

    @dataclasses.dataclass(frozen=True)
    class FakeStateEntry:
        spec: str
        tensors: dict[str, Any]
        placement: FakePlacement

    class FakeModelRegistry:
        """Mirrors real `ltx_core.loader.registry.ModelRegistry` public API surface."""

        def __init__(
            self,
            *,
            cache_models: bool = True,
            cache_metadata: bool = True,
            placement_policy: FakeRetentionPolicy = NO_RETENTION_POLICY,
        ) -> None:
            self.cache_models = cache_models
            self.cache_metadata = cache_metadata
            self.placement_policy = placement_policy
            self._states: dict[str, FakeStateEntry] = {}
            self._shells: dict[str, object] = {}

        def get_state(self, key: str) -> FakeStateEntry | None:
            return self._states.get(key)

        def retain_state(self, spec: str, tensors: dict[str, Any], placement: FakePlacement) -> FakeStateEntry | None:
            if placement.device is None:
                return None
            entry = FakeStateEntry(spec=spec, tensors=dict(tensors), placement=placement)
            self._states[spec] = entry
            return entry

        def adopt_entry(self, entry: FakeStateEntry) -> FakeStateEntry:
            self._states[entry.spec] = entry
            return entry

        def pop_state(self, key: str) -> FakeStateEntry | None:
            return self._states.pop(key, None)

        def clear(self) -> None:
            trace["registry_clear_calls"] += 1
            self._states.clear()
            self._shells.clear()

        def get_shell(self, key: str) -> object | None:
            return self._shells.get(key)

        def add_shell(self, key: str, shell: object) -> object:
            self._shells[key] = shell
            return shell

    @dataclasses.dataclass(frozen=True)
    class FakeModelPaths:
        mode: str
        transformer_path: str | None
        text_encoder_path: str | None
        video_vae_path: str | None
        audio_vae_path: str | None
        duration_head_path: str | None = None

        @classmethod
        def from_split(
            cls,
            *,
            transformer_path: str | None = None,
            text_encoder_path: str | None = None,
            video_vae_path: str | None = None,
            audio_vae_path: str | None = None,
            duration_head_path: str | None = None,
        ) -> FakeModelPaths:
            for name, val in (
                ("transformer_path", transformer_path),
                ("text_encoder_path", text_encoder_path),
                ("video_vae_path", video_vae_path),
                ("audio_vae_path", audio_vae_path),
            ):
                if not isinstance(val, str):
                    raise TypeError(f"ModelPaths.from_split requires str {name}, got {type(val).__name__}")
            return cls("split", transformer_path, text_encoder_path, video_vae_path, audio_vae_path, duration_head_path)

    @dataclasses.dataclass(frozen=True)
    class FakeQuantizationPolicy:
        kind: str
        checkpoint_path: str

    class FakeQuantizationKind(str, enum.Enum):
        FP8_CAST = "fp8-cast"
        FP8_SCALED_MM = "fp8-scaled-mm"

        def to_policy(self, checkpoint_path: str | None = None) -> FakeQuantizationPolicy:
            if not isinstance(checkpoint_path, str):
                raise TypeError(f"QuantizationKind.to_policy requires str checkpoint_path, got {type(checkpoint_path).__name__}")
            return FakeQuantizationPolicy(self.value, checkpoint_path)

    @dataclasses.dataclass(frozen=True)
    class FakeImageConditioningInput:
        path: str
        frame_idx: int
        strength: float

        @classmethod
        def at(cls, path: str, frame_idx: int, strength: float, crf: int | None = None) -> FakeImageConditioningInput:
            if not isinstance(path, str):
                raise TypeError("ImageConditioningInput.at requires str path")
            return cls(path=path, frame_idx=frame_idx, strength=strength)

    @dataclasses.dataclass(frozen=True)
    class FakePlaybackSegment:
        video: dict[str, Any]
        audio: dict[str, Any] | None = None

    class FakeDistilledPipeline:
        def __init__(
            self,
            model_paths: FakeModelPaths,
            spatial_upsampler_path: str,
            loras: list[Any],
            device: FakeDevice | None = None,
            quantization: FakeQuantizationPolicy | None = None,
            registry: FakeModelRegistry | None = None,
            compilation_config: Any = None,
            offload_mode: FakeOffloadMode = FakeOffloadMode.NONE,
            alloc_trim_strategy: FakeAllocatorTrimStrategy = FakeAllocatorTrimStrategy.TRIM,
            prompt_enhancer_gemma_root: str | None = None,
            diffvae_optimization: FakeDiffVAEMode = FakeDiffVAEMode.CHUNKED_EAGER,
        ) -> None:
            if not isinstance(model_paths, FakeModelPaths):
                raise TypeError("model_paths must be ModelPaths")
            if not isinstance(spatial_upsampler_path, str):
                raise TypeError("spatial_upsampler_path must be str")
            if not isinstance(loras, list):
                raise TypeError("loras must be list")
            if quantization is not None and not isinstance(quantization, FakeQuantizationPolicy):
                raise TypeError("quantization must be QuantizationPolicy or None")
            if not isinstance(registry, FakeModelRegistry):
                raise TypeError("registry must be ModelRegistry")
            if not isinstance(offload_mode, FakeOffloadMode):
                raise TypeError("offload_mode must be OffloadMode")
            if not isinstance(alloc_trim_strategy, FakeAllocatorTrimStrategy):
                raise TypeError("alloc_trim_strategy must be AllocatorTrimStrategy")
            if not isinstance(diffvae_optimization, FakeDiffVAEMode):
                raise TypeError("diffvae_optimization must be DiffVAEMode")

            trace["pipeline_inits"] += 1
            trace["offload_modes"].append(offload_mode.value)
            trace["placement_policies"].append(registry.placement_policy)
            trace["model_paths_used"].append(model_paths)
            trace["quant_policies_used"].append(quantization)
            self.registry = registry
            self.offload_mode = offload_mode

        def stream_chunks(
            self,
            *,
            prompt: str,
            seed: int,
            height: int,
            width: int,
            frame_rate: float,
            images: list[FakeImageConditioningInput],
            num_frames: int,
            tiling_config: Any = AUTO_TILING,
            enhance_prompt: bool = False,
        ) -> tuple[Any, int, Any]:
            if tiling_config is not AUTO_TILING:
                raise ValueError("Expected official AUTO_TILING sentinel")
            if not images or not isinstance(images[0], FakeImageConditioningInput):
                raise TypeError("images must contain ImageConditioningInput")
            trace["stream_chunks_calls"] += 1
            trace["inference_mode_active_in_stream"].append(in_inference_mode[0])
            if fail_on_stream is not None:
                raise fail_on_stream

            # 模拟上游 StateLoader / StreamingBuilder 通过公开 ModelRegistry 方法加载并按策略留存 5 个单元
            units = ("text_encoder", "transformer_block_0", "transformer_block_1", "video_vae", "audio_vae")

            def _gen() -> Any:
                for unit in units:
                    shell = self.registry.get_shell(unit)
                    if shell is None:
                        self.registry.add_shell(unit, object())
                    hit = self.registry.get_state(unit)
                    if hit is None:
                        plc = self.registry.placement_policy.placement("active")
                        if plc.device is not None:
                            if self.offload_mode == FakeOffloadMode.CPU:
                                self.registry.adopt_entry(FakeStateEntry(spec=unit, tensors={"w": 1}, placement=plc))
                            else:
                                self.registry.retain_state(unit, {"w": 1}, plc)
                if yield_zero_segments:
                    return
                trace["inference_mode_active_in_segments"].append(in_inference_mode[0])
                time.sleep(0.005)
                yield FakePlaybackSegment(
                    video={"width": width, "height": height, "num_frames": num_frames, "fps": frame_rate},
                    audio={"sample_rate": 24000, "channels": 2},
                )

            return _gen(), num_frames, tiling_config

    def fake_encode_media_segments(
        segments: Any,
        *,
        fps: float,
        output_path: str | pathlib.Path,
        video_chunks_number: int | None,
    ) -> None:
        trace["encode_calls"] += 1
        trace["encode_video_chunks_numbers"].append(video_chunks_number)
        consumed = list(segments)
        if fail_on_encode is not None:
            raise fail_on_encode
        if not consumed:
            raise ValueError("segments are empty")
        seg0 = consumed[0]
        has_audio = seg0.audio is not None
        trace["encode_saw_audio"].append(has_audio)
        write_real_mp4(
            pathlib.Path(output_path),
            width=int(seg0.video["width"]),
            height=int(seg0.video["height"]),
            duration=0.4,
            fps=fps,
            with_audio=has_audio,
        )

    runtime = {
        "torch": FakeTorch,
        "SDPBackend": FakeSDPBackend,
        "sdpa_kernel": fake_sdpa_kernel,
        "attention_module": fake_attention_module,
        "AllocatorTrimStrategy": FakeAllocatorTrimStrategy,
        "NO_RETENTION_POLICY": NO_RETENTION_POLICY,
        "Placement": FakePlacement,
        "RetentionPolicy": FakeRetentionPolicy,
        "ModelRegistry": FakeModelRegistry,
        "AUTO_TILING": AUTO_TILING,
        "DiffVAEMode": FakeDiffVAEMode,
        "DistilledPipeline": FakeDistilledPipeline,
        "encode_media_segments": fake_encode_media_segments,
        "ModelPaths": FakeModelPaths,
        "QuantizationKind": FakeQuantizationKind,
        "ImageConditioningInput": FakeImageConditioningInput,
        "OffloadMode": FakeOffloadMode,
    }
    return runtime, trace


def make_all_pinned_versions() -> dict[str, str]:
    return {
        "torch": "2.7.1+cu126",
        "torchvision": "0.22.1+cu126",
        "torchaudio": "2.7.1+cu126",
        "numpy": "2.2.6",
        "ltx-core": WORKER.LTX2_CORE_PACKAGE_VERSION,
        "ltx-pipelines": WORKER.LTX2_PIPELINES_PACKAGE_VERSION,
        **WORKER.LTX25_PINNED_PIP_DEPS,
    }


# --- Acceptance Test Suite ---


class Ltx25RemoteWorkerAcceptanceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="vf-ltx25-e1-")
        self.root = pathlib.Path(self.tmp.name)
        self.first_frame = write_sample_png(self.root / "first_frame.png")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_01_pinned_versions_and_startup_metadata_verification(self) -> None:
        # 1) Default revision frozen to real 40-char verified SHA (not floating "main")
        self.assertEqual(WORKER.DEFAULT_MODEL_REVISION, WORKER.LTX25_VERIFIED_MODEL_REVISION)
        self.assertEqual(WORKER.DEFAULT_MODEL_REVISION, "69ecadd4932572caf956135d41cbcdbd697aa442")
        self.assertEqual(WORKER.LTX2_CODE_VERSION, "v1.6.3")
        self.assertEqual(WORKER.LTX2_CODE_COMMIT, "c3a7efb18256cba2d76cc32f5b47811d7c9ad642")
        self.assertEqual(WORKER.LTX25_PINNED_PIP_DEPS["transformers"], "5.14.1")
        self.assertEqual(WORKER.LTX25_PINNED_PIP_DEPS["huggingface-hub"], "1.33.0")
        self.assertEqual(WORKER.LTX25_PINNED_PIP_DEPS["openimageio"], "3.2.3.0")
        self.assertEqual(WORKER.normalize_model_revision(None), WORKER.LTX25_VERIFIED_MODEL_REVISION)
        self.assertEqual(WORKER.normalize_model_revision("main"), "main")

        # 2) Startup version verification catches transformers==5.15.0 (known upstream Gemma 4 breakage)
        installed = make_all_pinned_versions()
        installed["transformers"] = "5.15.0"
        repo_dir = self.root / "LTX-2"
        _, mismatches = WORKER.verify_installed_runtime_versions(
            repo_dir=repo_dir,
            version_getter=lambda name: installed[name] if name in installed else (_ for _ in ()).throw(importlib.metadata.PackageNotFoundError(name)),
            git_head_getter=lambda _p: WORKER.LTX2_CODE_COMMIT,
        )
        self.assertTrue(any("transformers" in m and "5.15.0" in m for m in mismatches))

        # 3) ensure_ltx_pipelines_installed runs pinned pip with torch constraint lock & verifies post-install
        commands_run: list[list[str]] = []
        git_state = {"head": None}

        def fake_runner(cmd: list[str], **_kw: Any) -> None:
            commands_run.append(cmd)
            if cmd[0] == "git":
                git_state["head"] = WORKER.LTX2_CODE_COMMIT
            elif "-m" in cmd and "pip" in cmd and "--constraint" in cmd:
                cpath = pathlib.Path(cmd[cmd.index("--constraint") + 1])
                ctext = cpath.read_text(encoding="utf-8")
                self.assertIn("torch==2.7.1+cu126", ctext)
                self.assertIn("torchvision==0.22.1+cu126", ctext)
                installed["transformers"] = "5.14.1"

        verified = WORKER.ensure_ltx_pipelines_installed(
            repo_dir=repo_dir,
            version_getter=lambda name: installed[name] if name in installed else (_ for _ in ()).throw(importlib.metadata.PackageNotFoundError(name)),
            git_head_getter=lambda _p: git_state["head"],
            command_runner=fake_runner,
        )
        self.assertEqual(verified["transformers"], "5.14.1")
        self.assertEqual(verified["ltx2_git_commit"], WORKER.LTX2_CODE_COMMIT)
        self.assertTrue(any("--no-deps" in c for c in commands_run))
        self.assertNotIn("-e", next(c for c in commands_run if "--no-deps" in c))

        # 4) If pip install still leaves mismatched version, fail fast (never claim pinned by bare import)
        installed["av"] = "16.0.0"
        with self.assertRaises(WORKER.RuntimeDependencyMismatchError):
            WORKER.ensure_ltx_pipelines_installed(
                repo_dir=repo_dir,
                version_getter=lambda name: installed[name],
                git_head_getter=lambda _p: WORKER.LTX2_CODE_COMMIT,
                command_runner=lambda _cmd, **_kw: None,
            )

        # 5) Preinstalled torch < 2.7 fails fast without running pip
        bad_torch = make_all_pinned_versions()
        bad_torch["torch"] = "2.6.0+cu124"
        pip_called = []
        with self.assertRaises(WORKER.RuntimeDependencyMismatchError):
            WORKER.ensure_ltx_pipelines_installed(
                repo_dir=repo_dir,
                version_getter=lambda name: bad_torch[name],
                git_head_getter=lambda _p: WORKER.LTX2_CODE_COMMIT,
                command_runner=lambda cmd, **_kw: pip_called.append(cmd),
            )
        self.assertEqual(pip_called, [])

    def test_02_official_v163_release_signatures_load_and_encode_both_audio_modes(self) -> None:
        cache_dir = self.root / "weights"
        _, digests = populate_valid_ltx25_cache(cache_dir, vae_variant="conv")
        rt, trace = make_fake_v163_runtime()

        hw = {"cuda_available": True, "gpu_name": "NVIDIA A100-SXM4-40GB", "vram_gb": 40.0, "sm_capability": "8.0", "host_ram_total_gib": 83.5, "host_ram_available_gib": 74.0}
        session = WORKER.Ltx25PipelineSession(
            warm_reuse=False,
            runtime_loader=lambda: rt,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=make_fixture_weight_verifier(digests),
            hardware_detector=lambda _t: hw,
        )

        # (a) Audio enabled + exact 16:9 crop (1280x704 -> 1280x720)
        job_dir_a = self.root / "job_audio"
        rc_a = WORKER.run_single_job(
            {
                "task_id": "shot_audio",
                "remote_job_dir": str(job_dir_a),
                "remote_first_frame": str(self.first_frame),
                "prompt": "Slow dolly forward in rain",
                "cache_dir": str(cache_dir),
                "gen_width": 1280,
                "gen_height": 704,
                "target_width": 1280,
                "target_height": 720,
                "exact_16_9_crop": True,
                "num_frames": 121,
                "fps": 24.0,
                "seed": 42,
                "mute_audio": False,
                "quantization": "fp8-cast",
                "offload": "auto",
            },
            session=session,
        )
        self.assertEqual(rc_a, 0)
        meta_a = json.loads((job_dir_a / "meta.json").read_text(encoding="utf-8"))
        status_a = json.loads((job_dir_a / "status.json").read_text(encoding="utf-8"))
        self.assertEqual(status_a["state"], "succeeded")
        self.assertEqual(meta_a["resolved_model_revision"], WORKER.LTX25_VERIFIED_MODEL_REVISION)
        self.assertEqual(meta_a["width"], 1280)
        self.assertEqual(meta_a["height"], 720)
        self.assertTrue(meta_a["media_facts"]["has_audio"])
        self.assertEqual(meta_a["media_facts"]["video_codec"], "h264")
        self.assertEqual(meta_a["inference_calls_this_shot"], 1)
        self.assertFalse(meta_a["cli_fallback_used"])
        self.assertEqual(trace["inference_mode_active_in_stream"], [True])
        self.assertEqual(trace["inference_mode_active_in_segments"], [True])
        self.assertEqual(trace["encode_video_chunks_numbers"], [None])
        self.assertEqual(trace["encode_saw_audio"], [True])
        self.assertEqual(trace["offload_modes"], ["none"])

        # (b) Muted audio + exact_16_9_crop=False -> audio stripped BEFORE encode_media_segments
        job_dir_b = self.root / "job_muted"
        rc_b = WORKER.run_single_job(
            {
                "task_id": "shot_muted",
                "remote_job_dir": str(job_dir_b),
                "remote_first_frame": str(self.first_frame),
                "prompt": "Silent pan across mountain ridge",
                "cache_dir": str(cache_dir),
                "gen_width": 1280,
                "gen_height": 704,
                "target_width": 1280,
                "target_height": 720,
                "exact_16_9_crop": False,
                "num_frames": 121,
                "fps": 24.0,
                "seed": 99,
                "mute_audio": True,
                "quantization": "fp8-cast",
                "offload": "auto",
            },
            session=session,
        )
        self.assertEqual(rc_b, 0)
        meta_b = json.loads((job_dir_b / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(meta_b["width"], 1280)
        self.assertEqual(meta_b["height"], 704)
        self.assertFalse(meta_b["media_facts"]["has_audio"])
        self.assertEqual(trace["encode_saw_audio"], [True, False])
        session.close()

    def test_03_three_shot_single_process_batch_daemon_warm_reuse(self) -> None:
        cache_dir = self.root / "weights_batch"
        _, digests = populate_valid_ltx25_cache(cache_dir, vae_variant="conv")
        rt, trace = make_fake_v163_runtime()
        hw = {"cuda_available": True, "gpu_name": "NVIDIA A100-SXM4-40GB", "vram_gb": 40.0, "sm_capability": "8.0", "host_ram_total_gib": 83.5, "host_ram_available_gib": 74.0}
        session = WORKER.Ltx25PipelineSession(
            warm_reuse=True,
            runtime_loader=lambda: rt,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=make_fixture_weight_verifier(digests),
            hardware_detector=lambda _t: hw,
        )

        daemon_dir = self.root / "daemon_3shot"
        inbox = daemon_dir / "inbox"
        inbox.mkdir(parents=True, exist_ok=True)
        daemon_cfg_path = daemon_dir / "daemon_config.json"
        daemon_cfg_path.write_text(
            json.dumps(
                {
                    "cache_dir": str(cache_dir),
                    "vae_variant": "conv",
                    "model_revision": WORKER.LTX25_VERIFIED_MODEL_REVISION,
                    "quantization": "fp8-cast",
                    "offload": "auto",
                    "idle_timeout_sec": 30.0,
                    "hf_token": "hf_secret_must_be_scrubbed",
                }
            ),
            encoding="utf-8",
        )

        job_dirs = [self.root / f"batch_shot_{i}" for i in (1, 2, 3)]
        for idx, jdir in enumerate(job_dirs, start=1):
            (inbox / f"{idx:04d}_shot_{idx}.json").write_text(
                json.dumps(
                    {
                        "task_id": f"shot_{idx}",
                        "remote_job_dir": str(jdir),
                        "remote_first_frame": str(self.first_frame),
                        "prompt": f"Batch shot {idx} cinematic camera movement",
                        "gen_width": 1280,
                        "gen_height": 704,
                        "target_width": 1280,
                        "target_height": 720,
                        "exact_16_9_crop": True,
                        "num_frames": 121,
                        "fps": 24.0,
                        "seed": 40 + idx,
                        "mute_audio": False,
                    }
                ),
                encoding="utf-8",
            )

        # 后台线程监控 3 镜落盘后写入 STOP，并在中途模拟 colab_ltx.py 重写带 hf_token 的 daemon_config.json
        def _controller() -> None:
            rewrote = False
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                if not rewrote and (job_dirs[0] / "status.json").is_file():
                    daemon_cfg_path.write_text(
                        json.dumps({"cache_dir": str(cache_dir), "hf_token": "hf_rewritten_mid_batch", "idle_timeout_sec": 30.0}),
                        encoding="utf-8",
                    )
                    rewrote = True
                if all((d / "status.json").is_file() and json.loads((d / "status.json").read_text())["state"] == "succeeded" for d in job_dirs):
                    (daemon_dir / "STOP").write_text("stop", encoding="utf-8")
                    return
                time.sleep(0.05)
            (daemon_dir / "STOP").write_text("timeout", encoding="utf-8")

        ctrl = threading.Thread(target=_controller, daemon=True)
        ctrl.start()
        rc = WORKER.run_batch_daemon(daemon_dir, session=session, poll_interval_sec=0.05)
        ctrl.join(timeout=5.0)
        session.close()

        self.assertEqual(rc, 0)
        # 严格单进程、1 次 pipeline 构建、3 次推理（每镜 1 次）
        self.assertEqual(trace["pipeline_inits"], 1)
        self.assertEqual(trace["stream_chunks_calls"], 3)
        self.assertEqual(trace["encode_calls"], 3)
        self.assertGreaterEqual(trace["registry_clear_calls"], 1)

        # 磁盘上 daemon_config.json 不得残留 hf_token
        scrubbed_cfg = json.loads(daemon_cfg_path.read_text(encoding="utf-8"))
        self.assertNotIn("hf_token", scrubbed_cfg)

        metas = [json.loads((d / "meta.json").read_text(encoding="utf-8")) for d in job_dirs]
        self.assertEqual(len({m["pid"] for m in metas}), 1)
        self.assertEqual([m["shot_index_in_process"] for m in metas], [1, 2, 3])
        self.assertEqual([m["inference_calls_this_shot"] for m in metas], [1, 1, 1])

        # Shot 1: cold load + active states retained into official RetentionPolicy
        self.assertGreater(metas[0]["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertEqual(metas[0]["retention_policy"], "cpu_pinned_active")
        self.assertFalse(metas[0]["memory_reuse_evidence"]["proved_memory_reuse"])
        self.assertEqual(metas[0]["memory_reuse_evidence"]["cross_shot_state_hits"], 0)
        self.assertEqual(metas[0]["memory_reuse_evidence"]["retained_entries_count"], 5)
        self.assertEqual(metas[0]["cache_source"], "ephemeral_warm")

        # Shot 2 & 3: verified warm memory reuse through public ModelRegistry hits
        for m in metas[1:]:
            self.assertEqual(m["stage_timings_ms"]["modelLoadMs"], 0)
            self.assertEqual(m["stage_timings_ms"]["weightFetchMs"], 0)
            self.assertEqual(m["stage_timings_ms"]["envSetupMs"], 0)
            self.assertTrue(m["memory_reuse_evidence"]["proved_memory_reuse"])
            self.assertEqual(m["memory_reuse_evidence"]["cross_shot_state_hits"], 5)
            self.assertEqual(m["memory_reuse_evidence"]["cross_shot_unique_units"], 5)
            self.assertEqual(m["cache_source"], "warm_memory")
            self.assertEqual(m["width"], 1280)
            self.assertEqual(m["height"], 720)

        dstate = json.loads((daemon_dir / "daemon_state.json").read_text(encoding="utf-8"))
        self.assertEqual(dstate["state"], "stopped")
        self.assertEqual(dstate["shots_completed"], 3)

    def test_04_honest_no_retention_policy_never_fabricates_warm_memory(self) -> None:
        # 1) Strategy selection: T4 standard RAM -> disk offload + NO_RETENTION; L4 53GB RAM -> cpu offload + NO_RETENTION
        t4_hw = {"vram_gb": 14.6, "host_ram_available_gib": 11.2}
        t4_strat = WORKER.resolve_runtime_strategy(requested_offload="auto", quantization="fp8-cast", hardware=t4_hw, warm_reuse=True)
        self.assertEqual(t4_strat["effective_offload"], "disk")
        self.assertEqual(t4_strat["retention_mode"], "none")

        l4_hw = {"cuda_available": True, "gpu_name": "NVIDIA L4", "vram_gb": 22.5, "sm_capability": "8.9", "host_ram_total_gib": 53.0, "host_ram_available_gib": 46.0}
        l4_strat = WORKER.resolve_runtime_strategy(requested_offload="auto", quantization="fp8-cast", hardware=l4_hw, warm_reuse=True)
        self.assertEqual(l4_strat["effective_offload"], "cpu")
        self.assertEqual(l4_strat["retention_mode"], "none")

        # 2) Execute 2 shots in one warm_reuse=True session under NO_RETENTION_POLICY -> Shot 2 MUST NOT claim warm_memory
        cache_dir = self.root / "weights_l4"
        _, digests = populate_valid_ltx25_cache(cache_dir)
        rt, trace = make_fake_v163_runtime()
        session = WORKER.Ltx25PipelineSession(
            warm_reuse=True,
            runtime_loader=lambda: rt,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=make_fixture_weight_verifier(digests),
            hardware_detector=lambda _t: l4_hw,
        )
        base_cfg = {
            "remote_first_frame": str(self.first_frame),
            "prompt": "Street neon reflections",
            "cache_dir": str(cache_dir),
            "gen_width": 1280,
            "gen_height": 704,
            "target_width": 1280,
            "target_height": 720,
            "exact_16_9_crop": False,
            "num_frames": 121,
            "fps": 24.0,
            "quantization": "fp8-cast",
            "offload": "auto",
        }
        m1 = session.execute_shot({**base_cfg, "remote_job_dir": str(self.root / "l4_1")})
        m2 = session.execute_shot({**base_cfg, "remote_job_dir": str(self.root / "l4_2")})
        session.close()

        self.assertEqual(trace["offload_modes"], ["cpu"])
        self.assertIs(trace["placement_policies"][0], rt["NO_RETENTION_POLICY"])
        self.assertEqual(m1["retention_policy"], "none")
        self.assertEqual(m2["retention_policy"], "none")
        self.assertFalse(m2["memory_reuse_evidence"]["proved_memory_reuse"])
        self.assertEqual(m2["memory_reuse_evidence"]["cross_shot_state_hits"], 0)
        self.assertEqual(m2["memory_reuse_evidence"]["retained_entries_count"], 0)
        self.assertNotEqual(m2["cache_source"], "warm_memory")
        self.assertEqual(m2["cache_source"], "ephemeral_warm")

    def test_only_transformer_retained_within_shot_and_next_shot_reports_local_hits(self) -> None:
        cache = self.root / "cold_then_reuse"
        paths, digests = populate_valid_ltx25_cache(cache, vae_variant="diff")
        rt, trace = make_fake_v163_runtime()

        def initially_cold(cdir, **kwargs):
            _, report = make_fixture_weight_verifier(digests)(cdir, **kwargs)
            return paths, {**report, "cache_source": "ephemeral_download", "downloaded_count": len(paths), "reused_count": 0}

        hw = {"cuda_available": True, "gpu_name": "NVIDIA L4", "vram_gb": 22.5, "sm_capability": "8.9",
              "host_ram_total_gib": 52.96, "host_ram_available_gib": 50.73}
        session = WORKER.Ltx25PipelineSession(
            warm_reuse=True, runtime_loader=lambda: rt, env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=initially_cold, hardware_detector=lambda _: hw,
        )
        cfg = {
            "remote_first_frame": str(self.first_frame), "prompt": "Steam rising from coffee", "cache_dir": str(cache),
            "gen_width": 1280, "gen_height": 704, "num_frames": 121, "fps": 24.0,
            "quantization": "none", "vae_variant": "diff", "offload": "auto", "exact_16_9_crop": False,
        }
        try:
            first = session.execute_shot({**cfg, "remote_job_dir": str(self.root / "cold")})
            second = session.execute_shot({**cfg, "remote_job_dir": str(self.root / "warm")})
            self.assertEqual(trace["registry_clear_calls"], 2)
        finally:
            session.close()
        self.assertEqual(trace["pipeline_inits"], 1)
        self.assertEqual(first["cache_source"], "ephemeral_download")
        self.assertEqual(first["weight_cache_report"]["downloaded_count"], len(paths))
        self.assertEqual(second["cache_source"], "ephemeral_warm")
        self.assertEqual(second["weight_cache_report"]["downloaded_count"], 0)
        self.assertEqual(second["weight_cache_report"]["reused_count"], len(paths))
        self.assertFalse(second["memory_reuse_evidence"]["proved_memory_reuse"])
        policy = trace["placement_policies"][0]
        self.assertIsInstance(policy, WORKER.ShotTransformerPolicy)
        for role, path in paths.items():
            clean = types.SimpleNamespace(load_mapping=types.SimpleNamespace(paths=(path.resolve(),)))
            spec = types.SimpleNamespace(clean=clean)
            self.assertEqual(policy.placement(spec).pin_memory, role == "transformer")
            self.assertIsNone(policy.placement(clean).device)

    def test_05_missing_required_assets_and_invalid_configs_fail_fast(self) -> None:
        # 1) Missing weight file with no HF token fails explicitly
        empty_cache = self.root / "empty_cache"
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            WORKER.verify_or_download_ltx25_weights(empty_cache, hf_token=None)

        # 2) Unmounted Drive cache path fails explicitly
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            WORKER.verify_or_download_ltx25_weights(pathlib.Path("/content/drive/MyDrive/ltx25-missing"), hf_token="hf_tok")

        # 3) Gemma 4 embedded asset checks (missing gemma_config, wrong model_type, missing tokenizer_json, missing hf_asset)
        g_no_cfg = write_valid_gemma4_safetensors(self.root / "g_no_cfg.safetensors", include_config=False)
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            WORKER.verify_gemma4_text_encoder_assets(g_no_cfg)

        g_wrong_type = write_valid_gemma4_safetensors(self.root / "g_gemma3.safetensors", model_type="gemma3")
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            WORKER.verify_gemma4_text_encoder_assets(g_wrong_type)

        g_no_tok = write_valid_gemma4_safetensors(self.root / "g_no_tok.safetensors", include_tokenizer_tensor=False)
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            WORKER.verify_gemma4_text_encoder_assets(g_no_tok)

        g_no_assets = write_valid_gemma4_safetensors(self.root / "g_no_assets.safetensors", include_embedded_assets=False)
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            WORKER.verify_gemma4_text_encoder_assets(g_no_assets)

        # 单文件 Gemma 将 HF 配置放在张量中，旧版也会用原始文件名作为元数据键。
        for as_tensor in (True, False):
            assets = WORKER.GEMMA4_EMBEDDED_ASSET_KEYS
            encoder = self.root / f"gemma_{as_tensor}.safetensors"
            write_safetensors(
                encoder,
                tensors={"tokenizer_json": 128, **({key: 128 for key in assets} if as_tensor else {})},
                metadata={
                    "gemma_config": json.dumps({"model_type": "gemma4_unified"}),
                    **({} if as_tensor else {key.removeprefix("hf_asset__"): "{}" for key in assets}),
                },
            )
            self.assertTrue(WORKER.verify_gemma4_text_encoder_assets(encoder)["tokenizer_embedded"])

        # 兼容本地已有的独立配置文件。
        g_sidecar = write_valid_gemma4_safetensors(
            self.root / "g_sidecar" / "te.safetensors", include_embedded_assets=False, write_sidecar_assets=True
        )
        ok_info = WORKER.verify_gemma4_text_encoder_assets(g_sidecar)
        self.assertEqual(ok_info["model_type"], "gemma4_unified")

        # 4) Missing first-frame image fails explicitly
        session = WORKER.Ltx25PipelineSession(warm_reuse=False)
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            session.execute_shot(
                {
                    "remote_job_dir": str(self.root / "bad_ff"),
                    "remote_first_frame": str(self.root / "does_not_exist.png"),
                    "prompt": "test",
                }
            )

        # 5) Incompatible flags rejected upfront
        for bad_cfg in (
            {"backend": "diffusers"},
            {"quantization": "fp8-scaled-mm"},
            {"enhance_prompt": True},
            {"vae_variant": "legacy"},
            {"offload": "invalid"},
        ):
            with self.assertRaises(ValueError):
                WORKER.validate_generation_request(bad_cfg)

    def test_cold_weights_overlap_and_hot_cache_downloads_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = pathlib.Path(tmp)
            meet = threading.Barrier(2, timeout=2)
            big = {WORKER.LTX25_BASE_FILES[key] for key in ("transformer", "text_encoder")}

            def download(*, filename, local_dir, **kwargs):
                if filename in big:
                    meet.wait()
                dest = local_dir / filename
                if "gemma4" in filename:
                    return write_valid_gemma4_safetensors(dest)
                return write_safetensors(dest, tensors={"weight": 512})

            paths, first = WORKER.verify_or_download_ltx25_weights(
                cache, vae_variant="diff", downloader=download, hf_token=None,
            )
            self.assertEqual(first["downloaded_count"], 5)
            hot, second = WORKER.verify_or_download_ltx25_weights(
                cache, vae_variant="diff", downloader=lambda **kw: self.fail("unexpected download"), hf_token=None,
            )
            self.assertEqual(hot, paths)
            self.assertEqual(second["reused_count"], 5)

    def test_06_cache_evidence_quarantine_manifest_rebuild_and_legacy_revision(self) -> None:
        cache_dir = self.root / "cache_recovery"
        rev_a = WORKER.LTX25_VERIFIED_MODEL_REVISION
        rev_b = "1" * 40
        rev_a_dir = WORKER.revision_cache_dir(cache_dir, rev_a)
        dl_log: list[tuple[str, str]] = []

        def fake_dl(*, repo_id: str, filename: str, revision: str, local_dir: pathlib.Path, token: str | None) -> pathlib.Path:
            dl_log.append((filename, revision))
            dest = pathlib.Path(local_dir) / filename
            pbyte = b"\x0a" if revision == rev_a else b"\x0b"
            if "gemma4" in filename:
                return write_valid_gemma4_safetensors(dest, payload_byte=pbyte, rev_tag=revision[:8])
            return write_safetensors(dest, tensors={"w": 512}, metadata={"format": "pt", "rev_tag": revision[:8]}, payload_byte=pbyte)

        # 1) Cold download into revision-isolated dir + stale staging cleanup
        (rev_a_dir / "diffusion_models").mkdir(parents=True, exist_ok=True)
        stale_part = rev_a_dir / "diffusion_models" / "partial.safetensors.part"
        stale_part.write_bytes(b"stale")
        paths1, rep1 = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_a, downloader=fake_dl)
        self.assertEqual(rep1["downloaded_count"], 5)
        self.assertEqual(rep1["reused_count"], 0)
        self.assertEqual(rep1["cache_source"], "ephemeral_download")
        self.assertEqual(rep1["revision_cache_dir"], str(rev_a_dir))
        self.assertTrue(all(str(p).startswith(str(rev_a_dir)) for p in paths1.values()))
        self.assertFalse(stale_part.exists())
        self.assertEqual(len(rep1["cleaned_staging_files"]), 1)

        # 2) Warm hit: 0 downloads AND 0 full-file SHA256 rescans
        dl_log.clear()
        _, rep_warm = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_a, downloader=fake_dl)
        self.assertEqual(rep_warm["downloaded_count"], 0)
        self.assertEqual(rep_warm["reused_count"], 5)
        self.assertEqual(rep_warm["full_sha256_scans"], 0)
        self.assertEqual(rep_warm["cache_source"], "ephemeral_warm")

        # 3) Corrupt manifest quarantined & rebuilt from trusted per-file .provenance with 0 downloads & 0 64GiB scans
        dl_log.clear()
        (rev_a_dir / WORKER.CACHE_MANIFEST_NAME).write_text("{corrupt json", encoding="utf-8")
        _, rep2 = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_a, downloader=fake_dl)
        self.assertTrue(rep2["manifest_rebuilt"])
        self.assertEqual(rep2["downloaded_count"], 0)
        self.assertEqual(rep2["reused_count"], 5)
        self.assertEqual(rep2["provenance_recovered_count"], 5)
        self.assertEqual(rep2["full_sha256_scans"], 0)
        self.assertEqual(rep2["cache_source"], "ephemeral_warm")

        # 4) Corrupt single file quarantined & atomically recovered
        dl_log.clear()
        bad_file = rev_a_dir / WORKER.required_ltx25_files("conv")["audio_vae"]
        bad_file.write_bytes(b"not a valid safetensors file at all")
        _, rep3 = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_a, downloader=fake_dl)
        self.assertEqual(rep3["downloaded_count"], 1)
        self.assertEqual(rep3["reused_count"], 4)
        self.assertEqual(len(rep3["quarantined_files"]), 1)

        # 5) Explicit legacy "main" revision resolves to SHA and works offline via legacy_revisions.json
        dl_log.clear()
        _, rep_main = WORKER.verify_or_download_ltx25_weights(
            cache_dir,
            model_revision="main",
            downloader=fake_dl,
            revision_resolver=lambda _repo, _rev, _tok: rev_a,
        )
        self.assertEqual(rep_main["requested_revision"], "main")
        self.assertEqual(rep_main["resolved_revision"], rev_a)
        self.assertEqual(rep_main["downloaded_count"], 0)
        self.assertEqual(rep_main["full_sha256_scans"], 0)

        _, rep_offline = WORKER.verify_or_download_ltx25_weights(
            cache_dir,
            model_revision="main",
            downloader=fake_dl,
            revision_resolver=lambda _repo, _rev, _tok: (_ for _ in ()).throw(ConnectionError("offline")),
        )
        self.assertEqual(rep_offline["resolved_revision"], rev_a)
        self.assertEqual(rep_offline["reused_count"], 5)
        self.assertEqual(rep_offline["full_sha256_scans"], 0)

        # 6) Different revision rev_b isolates in its own directory and never overwrites rev_a
        dl_log.clear()
        paths_b, rep_switch = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_b, downloader=fake_dl)
        self.assertEqual(rep_switch["downloaded_count"], 5)
        self.assertEqual(len(dl_log), 5)
        self.assertEqual(rep_switch["revision_cache_dir"], str(WORKER.revision_cache_dir(cache_dir, rev_b)))
        self.assertNotEqual(paths_b["transformer"], paths1["transformer"])

    def test_07_no_second_inference_or_cli_fallback_on_failure(self) -> None:
        cache_dir = self.root / "weights_fail"
        _, digests = populate_valid_ltx25_cache(cache_dir)
        verifier = make_fixture_weight_verifier(digests)
        hw = {"cuda_available": True, "gpu_name": "NVIDIA A100-SXM4-40GB", "vram_gb": 40.0, "sm_capability": "8.0", "host_ram_total_gib": 83.5, "host_ram_available_gib": 74.0}

        # Case A: stream_chunks failure -> explicit failure, strictly 1 call, zero CLI fallback
        rt_a, trace_a = make_fake_v163_runtime(fail_on_stream=RuntimeError("CUDA OOM simulated"))
        sess_a = WORKER.Ltx25PipelineSession(
            warm_reuse=False, runtime_loader=lambda: rt_a, env_installer=lambda: make_all_pinned_versions(), weight_verifier=verifier, hardware_detector=lambda _t: hw
        )
        jdir_a = self.root / "fail_stream"
        rc_a = WORKER.run_single_job(
            {
                "task_id": "fail_stream",
                "remote_job_dir": str(jdir_a),
                "remote_first_frame": str(self.first_frame),
                "prompt": "OOM trigger",
                "cache_dir": str(cache_dir),
            },
            session=sess_a,
        )
        sess_a.close()
        self.assertEqual(rc_a, 1)
        self.assertEqual(trace_a["stream_chunks_calls"], 1)
        self.assertEqual(trace_a["encode_calls"], 0)
        st_a = json.loads((jdir_a / "status.json").read_text(encoding="utf-8"))
        meta_a = json.loads((jdir_a / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(st_a["state"], "failed")
        self.assertIn("CUDA OOM simulated", st_a["error"])
        self.assertFalse(meta_a["cli_fallback_used"])
        self.assertFalse((jdir_a / "output.mp4").exists())

        # Case B: encode_media_segments failure -> fails fast after strictly 1 inference, no retry or CLI fallback
        rt_b, trace_b = make_fake_v163_runtime(fail_on_encode=RuntimeError("PyAV mux error"))
        sess_b = WORKER.Ltx25PipelineSession(
            warm_reuse=False, runtime_loader=lambda: rt_b, env_installer=lambda: make_all_pinned_versions(), weight_verifier=verifier, hardware_detector=lambda _t: hw
        )
        jdir_b = self.root / "fail_encode"
        rc_b = WORKER.run_single_job(
            {
                "task_id": "fail_encode",
                "remote_job_dir": str(jdir_b),
                "remote_first_frame": str(self.first_frame),
                "prompt": "Encode error trigger",
                "cache_dir": str(cache_dir),
            },
            session=sess_b,
        )
        sess_b.close()
        self.assertEqual(rc_b, 1)
        self.assertEqual(trace_b["stream_chunks_calls"], 1)
        self.assertEqual(trace_b["encode_calls"], 1)
        self.assertEqual(json.loads((jdir_b / "status.json").read_text(encoding="utf-8"))["state"], "failed")
        self.assertFalse((jdir_b / "output.mp4").exists())

        # Case C: empty stream raises explicitly
        rt_c, _ = make_fake_v163_runtime(yield_zero_segments=True)
        sess_c = WORKER.Ltx25PipelineSession(
            warm_reuse=False, runtime_loader=lambda: rt_c, env_installer=lambda: make_all_pinned_versions(), weight_verifier=verifier, hardware_detector=lambda _t: hw
        )
        jdir_c = self.root / "fail_empty"
        rc_c = WORKER.run_single_job(
            {
                "task_id": "fail_empty",
                "remote_job_dir": str(jdir_c),
                "remote_first_frame": str(self.first_frame),
                "prompt": "Empty stream trigger",
                "cache_dir": str(cache_dir),
            },
            session=sess_c,
        )
        sess_c.close()
        self.assertEqual(rc_c, 1)

    def test_08_mock_hook_compat_and_source_hygiene_invariants(self) -> None:
        # 1) mock_inference_mp4 batch warm-reuse compatibility + mute_audio stripping when exact_16_9_crop=False
        mock_mp4 = write_real_mp4(self.root / "mock_src.mp4", width=1280, height=704, duration=0.4, with_audio=True)
        sess = WORKER.Ltx25PipelineSession(warm_reuse=True)
        m1 = sess.execute_shot(
            {
                "remote_job_dir": str(self.root / "mock_1"),
                "remote_first_frame": str(self.first_frame),
                "mock_inference_mp4": str(mock_mp4),
                "exact_16_9_crop": True,
                "target_width": 1280,
                "target_height": 720,
                "mute_audio": False,
            }
        )
        m2 = sess.execute_shot(
            {
                "remote_job_dir": str(self.root / "mock_2"),
                "remote_first_frame": str(self.first_frame),
                "mock_inference_mp4": str(mock_mp4),
                "exact_16_9_crop": False,
                "mute_audio": True,
            }
        )
        self.assertGreater(m1["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertEqual(m2["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertEqual(m2["cache_source"], "warm_memory")
        self.assertTrue(m1["media_facts"]["has_audio"])
        self.assertFalse(m2["media_facts"]["has_audio"])

        # 2) Source-hygiene invariants: no private `_states`, no builder monkeypatches, no CLI fallback
        src = WORKER_PATH.read_text(encoding="utf-8")
        self.assertNotIn("._states", src)
        self.assertNotIn("SimpleBuilder.build", src)
        self.assertNotIn("StreamingBuilder.build", src)
        self.assertNotIn("ltx_pipelines.distilled --", src)

    def test_09_cross_revision_isolation_and_missing_corrupt_manifest_impersonation_guard(self) -> None:
        """Regression: same filename + structurally valid safetensors from another revision + missing/corrupt manifest."""
        cache_dir = self.root / "shared_drive_cache"
        rev_old = "a" * 40
        rev_new = "b" * 40
        req_files = WORKER.required_ltx25_files("conv")

        def make_rev_downloader(rev_payloads: dict[str, tuple[bytes, str]]) -> tuple[Any, list[tuple[str, str]]]:
            log_dl: list[tuple[str, str]] = []

            def _dl(*, repo_id: str, filename: str, revision: str, local_dir: pathlib.Path, token: str | None) -> pathlib.Path:
                log_dl.append((filename, revision))
                pbyte, tag = rev_payloads[revision]
                dest = pathlib.Path(local_dir) / filename
                if "gemma4" in filename:
                    return write_valid_gemma4_safetensors(dest, payload_byte=pbyte, rev_tag=tag)
                return write_safetensors(dest, tensors={"w": 512}, metadata={"format": "pt", "rev_tag": tag}, payload_byte=pbyte)

            return _dl, log_dl

        dl_fn, dl_log = make_rev_downloader({rev_old: (b"\xaa", "old_main"), rev_new: (b"\xbb", "pinned_new")})

        # --- Case 1: 旧平铺目录存有旧 main 的同名有效 safetensors（缺 manifest）-> 严禁冒认为 rev_new，必须下载到 rev_new 隔离目录 ---
        for role, rel in req_files.items():
            flat_p = cache_dir / rel
            if role == "text_encoder":
                write_valid_gemma4_safetensors(flat_p, payload_byte=b"\xaa", rev_tag="old_main")
            else:
                write_safetensors(flat_p, tensors={"w": 512}, metadata={"format": "pt", "rev_tag": "old_main"}, payload_byte=b"\xaa")

        paths_new, rep_new = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_new, downloader=dl_fn)
        self.assertEqual(rep_new["downloaded_count"], 5)
        self.assertEqual(rep_new["reused_count"], 0)
        # 落盘在隔离目录 revisions/<rev_new>，且真实内容是 rev_new (0xbb)，不是旧平铺文件 (0xaa)
        self.assertIn(f"revisions/{rev_new}", str(paths_new["transformer"]))
        self.assertIn(b"pinned_new", paths_new["transformer"].read_bytes())
        # 旧平铺文件未被静默篡改
        self.assertIn(b"old_main", (cache_dir / req_files["transformer"]).read_bytes())

        # --- Case 2: 同一 cache_dir 下并存 rev_old 与 rev_new -> 互不覆盖，热读零全量重扫 ---
        dl_log.clear()
        paths_old, rep_old = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_old, downloader=dl_fn)
        self.assertEqual(rep_old["downloaded_count"], 5)
        self.assertNotEqual(paths_old["transformer"], paths_new["transformer"])
        self.assertIn(b"old_main", paths_old["transformer"].read_bytes())
        self.assertIn(b"pinned_new", paths_new["transformer"].read_bytes())

        dl_log.clear()
        _, rep_new_warm = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_new, downloader=dl_fn)
        self.assertEqual(rep_new_warm["downloaded_count"], 0)
        self.assertEqual(rep_new_warm["reused_count"], 5)
        self.assertEqual(rep_new_warm["full_sha256_scans"], 0)

        # --- Case 3: 同名、结构有效、实为 rev_old 的文件被放入 revisions/<rev_new>/ 且缺 manifest 与 provenance -> 隔离并重下 ---
        rev_old_dir = WORKER.revision_cache_dir(cache_dir, rev_old)
        rev_new_dir = WORKER.revision_cache_dir(cache_dir, rev_new)
        (rev_new_dir / WORKER.CACHE_MANIFEST_NAME).unlink()
        shutil.rmtree(rev_new_dir / WORKER.PROVENANCE_DIR_NAME)
        for rel in req_files.values():
            shutil.copyfile(rev_old_dir / rel, rev_new_dir / rel)

        dl_log.clear()
        paths_fixed, rep_impersonate = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_new, downloader=dl_fn)
        self.assertEqual(rep_impersonate["downloaded_count"], 5)
        self.assertEqual(rep_impersonate["reused_count"], 0)
        self.assertEqual(len(rep_impersonate["quarantined_files"]), 5)
        self.assertIn(b"pinned_new", paths_fixed["transformer"].read_bytes())

        # --- Case 4: 损坏 manifest + 连带复制 rev_old 的 .provenance 与文件进 revisions/<rev_new>/ -> resolved_revision 不符仍拒认并重下 ---
        (rev_new_dir / WORKER.CACHE_MANIFEST_NAME).write_text("{corrupt", encoding="utf-8")
        shutil.rmtree(rev_new_dir / WORKER.PROVENANCE_DIR_NAME)
        shutil.copytree(rev_old_dir / WORKER.PROVENANCE_DIR_NAME, rev_new_dir / WORKER.PROVENANCE_DIR_NAME)
        for rel in req_files.values():
            shutil.copyfile(rev_old_dir / rel, rev_new_dir / rel)

        dl_log.clear()
        paths_fixed2, rep_forged = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_new, downloader=dl_fn)
        self.assertTrue(rep_forged["manifest_rebuilt"])
        self.assertEqual(rep_forged["downloaded_count"], 5)
        self.assertEqual(rep_forged["reused_count"], 0)
        self.assertIn(b"pinned_new", paths_fixed2["transformer"].read_bytes())

        # --- Case 5: 损坏 manifest，rev_new 自身 .provenance 完好但单文件被 rev_old 同名有效文件覆盖 -> 仅重下被篡改的 1 个，其余 4 个零重扫恢复 ---
        (rev_new_dir / WORKER.CACHE_MANIFEST_NAME).write_text("{corrupt", encoding="utf-8")
        shutil.copyfile(rev_old_dir / req_files["audio_vae"], rev_new_dir / req_files["audio_vae"])
        dl_log.clear()
        paths_partial, rep_partial = WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision=rev_new, downloader=dl_fn)
        self.assertEqual(rep_partial["downloaded_count"], 1)
        self.assertEqual(rep_partial["reused_count"], 4)
        self.assertEqual(rep_partial["provenance_recovered_count"], 4)
        self.assertEqual(rep_partial["full_sha256_scans"], 0)
        self.assertIn(b"pinned_new", paths_partial["audio_vae"].read_bytes())

        # --- Case 6: 中断下载恢复（前 3 文件已落盘且有 .provenance，manifest 尚未写入）-> 零全量重扫复用前 3、仅下后 2 ---
        interrupted_cache = self.root / "interrupted_cache"
        _, _ = WORKER.verify_or_download_ltx25_weights(interrupted_cache, model_revision=rev_new, downloader=dl_fn)
        int_rev_dir = WORKER.revision_cache_dir(interrupted_cache, rev_new)
        (int_rev_dir / WORKER.CACHE_MANIFEST_NAME).unlink()
        for drop_role in ("audio_vae", "spatial_upsampler"):
            (int_rev_dir / req_files[drop_role]).unlink()
            (int_rev_dir / WORKER.PROVENANCE_DIR_NAME / f"{drop_role}.json").unlink()
        dl_log.clear()
        _, rep_resume = WORKER.verify_or_download_ltx25_weights(interrupted_cache, model_revision=rev_new, downloader=dl_fn)
        self.assertEqual(rep_resume["reused_count"], 3)
        self.assertEqual(rep_resume["provenance_recovered_count"], 3)
        self.assertEqual(rep_resume["downloaded_count"], 2)
        self.assertEqual(rep_resume["full_sha256_scans"], 0)

        # --- Case 7: 旧平铺缓存若精确匹配目标 revision 的加密 SHA256 -> 一次性核验迁移，后续热读零全量重扫 ---
        mig_cache = self.root / "legacy_digest_migrate"
        expected_digests: dict[str, dict[str, Any]] = {}
        for role, rel in req_files.items():
            flat_p = mig_cache / rel
            if role == "text_encoder":
                write_valid_gemma4_safetensors(flat_p, payload_byte=b"\xbb", rev_tag="pinned_new")
            else:
                write_safetensors(flat_p, tensors={"w": 512}, metadata={"format": "pt", "rev_tag": "pinned_new"}, payload_byte=b"\xbb")
            expected_digests[rel] = {"size_bytes": flat_p.stat().st_size, "sha256": _sha256_bytes(flat_p)}

        dl_log.clear()
        _, rep_mig = WORKER.verify_or_download_ltx25_weights(
            mig_cache, model_revision=rev_new, downloader=dl_fn, expected_digests=expected_digests
        )
        self.assertEqual(rep_mig["downloaded_count"], 0)
        self.assertEqual(rep_mig["legacy_migrated_count"], 5)
        self.assertEqual(rep_mig["full_sha256_scans"], 5)

        _, rep_mig_warm = WORKER.verify_or_download_ltx25_weights(
            mig_cache, model_revision=rev_new, downloader=dl_fn, expected_digests=expected_digests
        )
        self.assertEqual(rep_mig_warm["downloaded_count"], 0)
        self.assertEqual(rep_mig_warm["reused_count"], 5)
        self.assertEqual(rep_mig_warm["full_sha256_scans"], 0)

    def test_10_cuda_unavailable_fails_fast_before_download_and_cpu_inference(self) -> None:
        """Regression: missing CUDA fails immediately in both single-shot and batch daemon without fetching weights or CPU inference."""
        spies = {"env_installer": 0, "weight_verifier": 0}

        def spy_env() -> dict[str, str]:
            spies["env_installer"] += 1
            return make_all_pinned_versions()

        def spy_weights(*_args: Any, **_kwargs: Any) -> Any:
            spies["weight_verifier"] += 1
            raise AssertionError("weight_verifier MUST NOT be called when CUDA is unavailable")

        no_cuda_hw = {
            "cuda_available": False,
            "gpu_name": "CPU",
            "vram_gb": 0.0,
            "sm_capability": None,
            "host_ram_total_gib": 32.0,
            "host_ram_available_gib": 24.0,
        }

        # 1) Real production default runtime_loader path (no custom runtime_loader): fails before env_installer / weights
        prod_session = WORKER.Ltx25PipelineSession(
            warm_reuse=False,
            env_installer=spy_env,
            weight_verifier=spy_weights,
            hardware_detector=lambda _t: no_cuda_hw,
        )
        jdir_prod = self.root / "no_cuda_prod_single"
        rc_prod = WORKER.run_single_job(
            {
                "task_id": "no_cuda_prod",
                "remote_job_dir": str(jdir_prod),
                "remote_first_frame": str(self.first_frame),
                "prompt": "Should fail fast before pip or 70GB download",
                "cache_dir": str(self.root / "never_created_cache"),
            },
            session=prod_session,
        )
        prod_session.close()
        self.assertEqual(rc_prod, 1)
        self.assertEqual(spies["env_installer"], 0)
        self.assertEqual(spies["weight_verifier"], 0)
        self.assertFalse((jdir_prod / "output.mp4").exists())
        st_prod = json.loads((jdir_prod / "status.json").read_text(encoding="utf-8"))
        meta_prod = json.loads((jdir_prod / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(st_prod["state"], "failed")
        self.assertIn("CudaUnavailableError", st_prod["error"])
        self.assertTrue(meta_prod["failed"])
        self.assertFalse(meta_prod["cli_fallback_used"])

        # 2) Explicit offline runtime seam with FakeTorch(cuda_available=False) in single-shot AND batch daemon first shot
        rt_cpu, trace_cpu = make_fake_v163_runtime(cuda_available=False)
        daemon_session = WORKER.Ltx25PipelineSession(
            warm_reuse=True,
            runtime_loader=lambda: rt_cpu,
            env_installer=spy_env,
            weight_verifier=spy_weights,
            hardware_detector=WORKER.detect_runtime_hardware,
        )
        daemon_dir = self.root / "daemon_no_cuda"
        inbox = daemon_dir / "inbox"
        inbox.mkdir(parents=True, exist_ok=True)
        (daemon_dir / "daemon_config.json").write_text(
            json.dumps({"cache_dir": str(self.root / "never_created_cache"), "idle_timeout_sec": 15.0}),
            encoding="utf-8",
        )
        jdir_daemon = self.root / "no_cuda_daemon_shot1"
        (inbox / "0001_shot1.json").write_text(
            json.dumps(
                {
                    "task_id": "no_cuda_daemon_1",
                    "remote_job_dir": str(jdir_daemon),
                    "remote_first_frame": str(self.first_frame),
                    "prompt": "Daemon first shot without CUDA",
                }
            ),
            encoding="utf-8",
        )

        def _stop_on_fail() -> None:
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                st_p = jdir_daemon / "status.json"
                if st_p.is_file() and json.loads(st_p.read_text(encoding="utf-8")).get("state") == "failed":
                    (daemon_dir / "STOP").write_text("stop", encoding="utf-8")
                    return
                time.sleep(0.05)
            (daemon_dir / "STOP").write_text("timeout", encoding="utf-8")

        ctrl = threading.Thread(target=_stop_on_fail, daemon=True)
        ctrl.start()
        rc_daemon = WORKER.run_batch_daemon(daemon_dir, session=daemon_session, poll_interval_sec=0.05)
        ctrl.join(timeout=5.0)
        daemon_session.close()

        self.assertEqual(rc_daemon, 0)
        self.assertEqual(spies["env_installer"], 0)
        self.assertEqual(spies["weight_verifier"], 0)
        self.assertEqual(trace_cpu["pipeline_inits"], 0)
        self.assertEqual(trace_cpu["stream_chunks_calls"], 0)
        self.assertEqual(trace_cpu["encode_calls"], 0)
        st_d = json.loads((jdir_daemon / "status.json").read_text(encoding="utf-8"))
        self.assertEqual(st_d["state"], "failed")
        self.assertIn("CudaUnavailableError", st_d["error"])
        dstate = json.loads((daemon_dir / "daemon_state.json").read_text(encoding="utf-8"))
        self.assertEqual(dstate["state"], "stopped")
        self.assertEqual(dstate["shots_completed"], 0)

    def test_11_pre_ampere_t4_narrow_shim_and_ampere_untouched(self) -> None:
        """Regression: SM < 8.0 (T4) installs baseline narrow shim + enforces conv/offload; A100/L4 stay untouched."""
        import numpy as np

        cache_dir = self.root / "weights_shim"
        _, digests = populate_valid_ltx25_cache(cache_dir, vae_variant="conv")
        verifier = make_fixture_weight_verifier(digests)

        # 1) Ampere A100 (8, 0) and Ada L4 (8, 9): MUST NOT install pre-Ampere shim at all
        for gpu_label, sm, vram, ram in (
            ("NVIDIA A100-SXM4-40GB", (8, 0), 40.0, 74.0),
            ("NVIDIA L4", (8, 9), 22.5, 46.0),
        ):
            rt, _ = make_fake_v163_runtime(sm_capability=sm)
            orig_linear = rt["torch"].nn.functional.linear
            orig_attn = rt["attention_module"].PytorchAttention.__call__
            hw = {
                "cuda_available": True,
                "gpu_name": gpu_label,
                "vram_gb": vram,
                "sm_capability": f"{sm[0]}.{sm[1]}",
                "host_ram_total_gib": ram + 8.0,
                "host_ram_available_gib": ram,
            }
            sess = WORKER.Ltx25PipelineSession(
                warm_reuse=False,
                runtime_loader=lambda _rt=rt: _rt,
                env_installer=lambda: make_all_pinned_versions(),
                weight_verifier=verifier,
                hardware_detector=lambda _t, _hw=hw: _hw,
            )
            meta = sess.execute_shot(
                {
                    "remote_job_dir": str(self.root / f"shot_{sm[0]}_{sm[1]}"),
                    "remote_first_frame": str(self.first_frame),
                    "prompt": "Ampere/Ada native path",
                    "cache_dir": str(cache_dir),
                    "exact_16_9_crop": False,
                }
            )
            sess.close()
            self.assertFalse(meta["pre_ampere_shim_enabled"])
            self.assertIs(rt["torch"].nn.functional.linear, orig_linear)
            self.assertIs(rt["attention_module"].PytorchAttention.__call__, orig_attn)
            self.assertFalse(getattr(rt["torch"].nn.functional.linear, "_ltx25_pre_ampere_patched", False))
            self.assertFalse(getattr(rt["attention_module"].PytorchAttention.__call__, "_ltx25_pre_ampere_patched", False))

        # 2) Turing T4 (7, 5): installs narrow scaled-FP16 linear + CUTLASS SDPA shim idempotently & uses disk/cpu offload
        rt_t4, trace_t4 = make_fake_v163_runtime(sm_capability=(7, 5))
        orig_t4_linear = rt_t4["torch"].nn.functional.linear
        orig_t4_attn = rt_t4["attention_module"].PytorchAttention.__call__
        t4_hw = {
            "cuda_available": True,
            "gpu_name": "Tesla T4",
            "vram_gb": 14.6,
            "sm_capability": "7.5",
            "host_ram_total_gib": 12.7,
            "host_ram_available_gib": 11.2,
        }
        sess_t4 = WORKER.Ltx25PipelineSession(
            warm_reuse=True,
            runtime_loader=lambda: rt_t4,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=verifier,
            hardware_detector=lambda _t: t4_hw,
        )
        meta_t4 = sess_t4.execute_shot(
            {
                "remote_job_dir": str(self.root / "shot_t4"),
                "remote_first_frame": str(self.first_frame),
                "prompt": "T4 compatibility run",
                "cache_dir": str(cache_dir),
                "vae_variant": "conv",
                "offload": "auto",
                "exact_16_9_crop": False,
            }
        )
        self.assertTrue(meta_t4["pre_ampere_shim_enabled"])
        self.assertEqual(meta_t4["effective_offload"], "disk")
        self.assertEqual(meta_t4["retention_policy"], "none")
        self.assertEqual(meta_t4["vae_variant"], "conv")
        self.assertIsNot(rt_t4["torch"].nn.functional.linear, orig_t4_linear)
        self.assertIsNot(rt_t4["attention_module"].PytorchAttention.__call__, orig_t4_attn)
        self.assertTrue(getattr(rt_t4["torch"].nn.functional.linear, "_ltx25_pre_ampere_patched", False))
        self.assertTrue(getattr(rt_t4["attention_module"].PytorchAttention.__call__, "_ltx25_pre_ampere_patched", False))

        # Idempotent second invocation does not double-wrap
        patched_linear = rt_t4["torch"].nn.functional.linear
        patched_attn = rt_t4["attention_module"].PytorchAttention.__call__
        self.assertTrue(
            WORKER.enable_pre_ampere_shim_if_needed(
                torch_mod=rt_t4["torch"],
                attn_module=rt_t4["attention_module"],
                sdpa_kernel_fn=rt_t4["sdpa_kernel"],
                sdp_backend_cls=rt_t4["SDPBackend"],
            )
        )
        self.assertIs(rt_t4["torch"].nn.functional.linear, patched_linear)
        self.assertIs(rt_t4["attention_module"].PytorchAttention.__call__, patched_attn)

        # Exercise patched F.linear and PytorchAttention.__call__ with large bf16 values to verify fp16 cast & CUTLASS SDPA
        TensorCls = rt_t4["torch"].TensorCls
        x = TensorCls(np.full((2, 4), 2048.0), dtype="bfloat16", is_cuda=True)
        w = TensorCls(np.full((3, 4), 2.0), dtype="bfloat16", is_cuda=True)
        b = TensorCls(np.ones((3,)), dtype="bfloat16", is_cuda=True)
        lin_out = rt_t4["torch"].nn.functional.linear(x, w, b)
        self.assertEqual(lin_out.dtype, "bfloat16")
        self.assertEqual(trace_t4["linear_input_dtypes"][-1], ("float16", "float16"))

        q = TensorCls(np.ones((1, 6, 8)), dtype="bfloat16", is_cuda=True)
        k = TensorCls(np.ones((1, 6, 8)), dtype="bfloat16", is_cuda=True)
        v = TensorCls(np.full((1, 6, 8), 4096.0), dtype="bfloat16", is_cuda=True)
        mask = TensorCls(np.zeros((6, 6)), dtype="bfloat16", is_cuda=True)
        attn_out = rt_t4["attention_module"].PytorchAttention()(q, k, v, 2, mask=mask)
        self.assertEqual(attn_out.dtype, "bfloat16")
        self.assertEqual(attn_out.shape, (1, 6, 8))
        self.assertEqual(trace_t4["sdpa_input_dtypes"][-1], ("float16", "float16", "float16", "float16"))
        self.assertEqual(trace_t4["sdpa_kernel_calls"][-1], (["EFFICIENT_ATTENTION", "MATH"], True))
        sess_t4.close()

        # 3) T4 rejects vae_variant="diff" and offload="none" BEFORE touching weight_verifier
        fetch_spy = []
        rt_guard, _ = make_fake_v163_runtime(sm_capability=(7, 5))
        sess_guard = WORKER.Ltx25PipelineSession(
            warm_reuse=False,
            runtime_loader=lambda: rt_guard,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=lambda *a, **kw: (fetch_spy.append((a, kw)), ({}, {}))[1],
            hardware_detector=lambda _t: t4_hw,
        )
        for bad_overrides in ({"vae_variant": "diff"}, {"offload": "none"}):
            with self.assertRaises(ValueError):
                sess_guard.execute_shot(
                    {
                        "remote_job_dir": str(self.root / "shot_t4_bad"),
                        "remote_first_frame": str(self.first_frame),
                        "prompt": "Unsupported T4 setting",
                        "cache_dir": str(cache_dir),
                        **bad_overrides,
                    }
                )
        self.assertEqual(fetch_spy, [])
        sess_guard.close()

    def test_12_legacy_main_narrow_offline_recovery_and_public_contracts(self) -> None:
        """Cached legacy 'main' only falls back on real offline/network errors; auth/404/protocol/RuntimeError propagate."""
        cache_dir = self.root / "cached_main_errors"
        rev_a = WORKER.LTX25_VERIFIED_MODEL_REVISION

        def fake_dl(*, repo_id: str, filename: str, revision: str, local_dir: pathlib.Path, token: str | None) -> pathlib.Path:
            dest = pathlib.Path(local_dir) / filename
            if "gemma4" in filename:
                return write_valid_gemma4_safetensors(dest, payload_byte=b"\x0a", rev_tag=revision[:8])
            return write_safetensors(dest, tensors={"w": 512}, metadata={"format": "pt", "rev_tag": revision[:8]}, payload_byte=b"\x0a")

        # Populate a verified cache for rev_a AND write legacy_revisions.json pointer for "main" -> rev_a
        _, rep_seed = WORKER.verify_or_download_ltx25_weights(
            cache_dir,
            model_revision="main",
            downloader=fake_dl,
            revision_resolver=lambda _repo, _rev, _tok: rev_a,
        )
        self.assertEqual(rep_seed["resolved_revision"], rev_a)
        self.assertEqual(rep_seed["downloaded_count"], 5)
        self.assertTrue((WORKER.revision_cache_dir(cache_dir, rev_a) / WORKER.CACHE_MANIFEST_NAME).is_file())
        self.assertTrue((cache_dir / WORKER.LEGACY_REVISIONS_INDEX_NAME).is_file())

        # 1) Outer verify_or_download_ltx25_weights tested directly via injected revision_resolver (no sys.modules needed)
        for offline_exc in (
            ConnectionError("network unreachable"),
            TimeoutError("connect timed out"),
            socket.gaierror(8, "nodename nor servname provided"),
        ):
            with self.subTest(injected_offline=type(offline_exc).__name__):
                _, rep_rec = WORKER.verify_or_download_ltx25_weights(
                    cache_dir,
                    model_revision="main",
                    downloader=fake_dl,
                    revision_resolver=lambda _r, _rev, _tok, e=offline_exc: (_ for _ in ()).throw(e),
                )
                self.assertEqual(rep_rec["resolved_revision"], rev_a)
                self.assertEqual(rep_rec["downloaded_count"], 0)
                self.assertEqual(rep_rec["reused_count"], 5)
                self.assertEqual(rep_rec["full_sha256_scans"], 0)

        # Injected offline error with NO cached manifest for "main" raises MissingRequiredAssetError
        empty_cache_injected = self.root / "empty_offline_injected"
        conn_err = ConnectionError("offline without cache")
        with self.assertRaises(WORKER.MissingRequiredAssetError) as ctx_inj_empty:
            WORKER.verify_or_download_ltx25_weights(
                empty_cache_injected,
                model_revision="main",
                downloader=fake_dl,
                revision_resolver=lambda _r, _rev, _tok: (_ for _ in ()).throw(conn_err),
            )
        self.assertIs(ctx_inj_empty.exception.__cause__, conn_err)

        # Injected non-network errors MUST NOT reuse existing cached manifest and MUST propagate untouched
        for non_net_exc in (
            PermissionError("EACCES on local credential store"),
            OSError("generic OS error must not match offline catch"),
            ValueError("invalid revision syntax"),
            RuntimeError("unexpected resolver bug"),
            WORKER.MissingRequiredAssetError("Could not resolve sha"),
        ):
            with self.subTest(injected_non_network=type(non_net_exc).__name__):
                with self.assertRaises(type(non_net_exc)) as ctx_inj_err:
                    WORKER.verify_or_download_ltx25_weights(
                        cache_dir,
                        model_revision="main",
                        downloader=fake_dl,
                        revision_resolver=lambda _r, _rev, _tok, e=non_net_exc: (_ for _ in ()).throw(e),
                    )
                self.assertIs(ctx_inj_err.exception, non_net_exc)

        # 2) Real HF boundary `_resolve_hf_revision` translates ONLY pinned offline/network exceptions to ConnectionError
        fake_httpx = types.ModuleType("httpx")

        class FakeHTTPError(Exception):
            pass

        class FakeRequestError(FakeHTTPError):
            pass

        class FakeTransportError(FakeRequestError):
            pass

        class FakeTimeoutException(FakeTransportError):
            pass

        class FakeReadTimeout(FakeTimeoutException):
            pass

        class FakeNetworkError(FakeTransportError):
            pass

        class FakeConnectError(FakeNetworkError):
            pass

        class FakeProtocolError(FakeTransportError):
            pass

        class FakeRemoteProtocolError(FakeProtocolError):
            pass

        class FakeLocalProtocolError(FakeProtocolError):
            pass

        class FakeProxyError(FakeTransportError):
            pass

        class FakeHTTPStatusError(FakeHTTPError):
            pass

        fake_httpx.HTTPError = FakeHTTPError  # type: ignore[attr-defined]
        fake_httpx.RequestError = FakeRequestError  # type: ignore[attr-defined]
        fake_httpx.TransportError = FakeTransportError  # type: ignore[attr-defined]
        fake_httpx.TimeoutException = FakeTimeoutException  # type: ignore[attr-defined]
        fake_httpx.ReadTimeout = FakeReadTimeout  # type: ignore[attr-defined]
        fake_httpx.NetworkError = FakeNetworkError  # type: ignore[attr-defined]
        fake_httpx.ConnectError = FakeConnectError  # type: ignore[attr-defined]
        fake_httpx.ProtocolError = FakeProtocolError  # type: ignore[attr-defined]
        fake_httpx.RemoteProtocolError = FakeRemoteProtocolError  # type: ignore[attr-defined]
        fake_httpx.LocalProtocolError = FakeLocalProtocolError  # type: ignore[attr-defined]
        fake_httpx.ProxyError = FakeProxyError  # type: ignore[attr-defined]
        fake_httpx.HTTPStatusError = FakeHTTPStatusError  # type: ignore[attr-defined]

        fake_hf_errors = types.ModuleType("huggingface_hub.errors")

        class FakeOfflineModeIsEnabled(ConnectionError):
            pass

        class FakeHfHubHTTPError(FakeHTTPError, OSError):
            pass

        class FakeRepositoryNotFoundError(FakeHfHubHTTPError):
            pass

        class FakeGatedRepoError(FakeRepositoryNotFoundError):
            pass

        class FakeDisabledRepoError(FakeHfHubHTTPError):
            pass

        class FakeRevisionNotFoundError(FakeHfHubHTTPError):
            pass

        class FakeLocalTokenNotFoundError(EnvironmentError):
            pass

        class FakeHFValidationError(ValueError):
            pass

        fake_hf_errors.OfflineModeIsEnabled = FakeOfflineModeIsEnabled  # type: ignore[attr-defined]
        fake_hf_errors.HfHubHTTPError = FakeHfHubHTTPError  # type: ignore[attr-defined]
        fake_hf_errors.RepositoryNotFoundError = FakeRepositoryNotFoundError  # type: ignore[attr-defined]
        fake_hf_errors.GatedRepoError = FakeGatedRepoError  # type: ignore[attr-defined]
        fake_hf_errors.DisabledRepoError = FakeDisabledRepoError  # type: ignore[attr-defined]
        fake_hf_errors.RevisionNotFoundError = FakeRevisionNotFoundError  # type: ignore[attr-defined]
        fake_hf_errors.LocalTokenNotFoundError = FakeLocalTokenNotFoundError  # type: ignore[attr-defined]
        fake_hf_errors.HFValidationError = FakeHFValidationError  # type: ignore[attr-defined]

        repo_info_outcome: list[Any] = [types.SimpleNamespace(sha=rev_a)]

        class FakeHfApi:
            def __init__(self, token: str | None = None) -> None:
                self.token = token

            def repo_info(self, *, repo_id: str, revision: str) -> Any:
                outcome = repo_info_outcome[0]
                if isinstance(outcome, BaseException):
                    raise outcome
                return outcome

        fake_hf_pkg = types.ModuleType("huggingface_hub")
        fake_hf_pkg.HfApi = FakeHfApi  # type: ignore[attr-defined]
        fake_hf_pkg.errors = fake_hf_errors  # type: ignore[attr-defined]

        saved_modules = {name: sys.modules.get(name) for name in ("httpx", "huggingface_hub", "huggingface_hub.errors")}
        sys.modules["httpx"] = fake_httpx
        sys.modules["huggingface_hub"] = fake_hf_pkg
        sys.modules["huggingface_hub.errors"] = fake_hf_errors
        try:
            # Boundary translation: HF offline & httpx network/timeout -> ConnectionError -> cached SHA recovered
            for exc in (
                FakeOfflineModeIsEnabled("HF_HUB_OFFLINE=1"),
                FakeConnectError("DNS lookup failed"),
                FakeReadTimeout("read timed out"),
            ):
                with self.subTest(hf_boundary_offline=type(exc).__name__):
                    repo_info_outcome[0] = exc
                    with self.assertRaises(ConnectionError) as ctx_trans:
                        WORKER._resolve_hf_revision(WORKER.LTX25_REPO_ID, "main", None)
                    self.assertIs(ctx_trans.exception.__cause__, exc)

                    _, rep_rec = WORKER.verify_or_download_ltx25_weights(
                        cache_dir,
                        model_revision="main",
                        downloader=fake_dl,
                    )
                    self.assertEqual(rep_rec["resolved_revision"], rev_a)
                    self.assertEqual(rep_rec["downloaded_count"], 0)
                    self.assertEqual(rep_rec["reused_count"], 5)
                    self.assertEqual(rep_rec["full_sha256_scans"], 0)

            # HF boundary offline failure with NO cached manifest raises MissingRequiredAssetError (chaining ConnectionError -> httpx error)
            empty_cache = self.root / "empty_offline_cache"
            connect_exc = FakeConnectError("offline no cache")
            repo_info_outcome[0] = connect_exc
            with self.assertRaises(WORKER.MissingRequiredAssetError) as ctx_empty:
                WORKER.verify_or_download_ltx25_weights(empty_cache, model_revision="main", downloader=fake_dl)
            self.assertIsInstance(ctx_empty.exception.__cause__, ConnectionError)
            self.assertIs(ctx_empty.exception.__cause__.__cause__, connect_exc)

            # Non-network HF/httpx errors MUST NOT be translated or fall back to cached manifest
            for exc in (
                FakeGatedRepoError("403 Forbidden: gated repository"),
                FakeRepositoryNotFoundError("401/404 Repository not found"),
                FakeRevisionNotFoundError("404 Revision 'main' not found"),
                FakeDisabledRepoError("403 Repository disabled"),
                FakeLocalTokenNotFoundError("Missing HF token"),
                FakeHTTPStatusError("500 Internal Server Error"),
                FakeRemoteProtocolError("peer closed connection without sending complete message body"),
                FakeLocalProtocolError("illegal HTTP header"),
                FakeProxyError("407 Proxy Authentication Required"),
                FakeHFValidationError("Invalid repo id"),
                RuntimeError("unexpected resolver bug"),
            ):
                with self.subTest(hf_boundary_non_network=type(exc).__name__):
                    repo_info_outcome[0] = exc
                    with self.assertRaises(type(exc)) as ctx_err:
                        WORKER.verify_or_download_ltx25_weights(
                            cache_dir,
                            model_revision="main",
                            downloader=fake_dl,
                        )
                    self.assertIs(ctx_err.exception, exc)

            # 3) Direct public contract on HfApi.repo_info().sha (no getattr masking missing .sha)
            repo_info_outcome[0] = types.SimpleNamespace(sha=rev_a.upper())
            self.assertEqual(WORKER._resolve_hf_revision(WORKER.LTX25_REPO_ID, "main", None), rev_a)

            # ModelInfo.sha == None -> MissingRequiredAssetError propagates (never falls back to cached SHA)
            repo_info_outcome[0] = types.SimpleNamespace(sha=None)
            with self.assertRaises(WORKER.MissingRequiredAssetError):
                WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision="main", downloader=fake_dl)

            # Object missing .sha attribute entirely -> AttributeError propagates directly
            repo_info_outcome[0] = object()
            with self.assertRaises(AttributeError):
                WORKER.verify_or_download_ltx25_weights(cache_dir, model_revision="main", downloader=fake_dl)
        finally:
            for name, orig in saved_modules.items():
                if orig is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = orig

        # 4) Direct public contract on PlaybackSegment.audio & dataclasses.replace (no getattr / fallback ctor)
        @dataclasses.dataclass(frozen=True)
        class ContractSegment:
            video: str
            audio: str | None = None

        stats_ok: dict[str, Any] = {"gen_ms": 0.0, "segments_yielded": 0}
        muted_out = list(
            WORKER._timed_segment_stream(
                [ContractSegment(video="v0", audio="a0"), ContractSegment(video="v1", audio=None)],
                mute_audio=True,
                stats=stats_ok,
            )
        )
        self.assertEqual(muted_out, [ContractSegment(video="v0", audio=None), ContractSegment(video="v1", audio=None)])

        # Missing .audio attribute raises AttributeError directly (not silently treated as None)
        with self.assertRaises(AttributeError):
            list(
                WORKER._timed_segment_stream(
                    [types.SimpleNamespace(video="v0")],
                    mute_audio=True,
                    stats={"gen_ms": 0.0, "segments_yielded": 0},
                )
            )

        # Non-dataclass with non-None audio raises TypeError from dataclasses.replace directly
        with self.assertRaises(TypeError):
            list(
                WORKER._timed_segment_stream(
                    [types.SimpleNamespace(video="v0", audio="a0")],
                    mute_audio=True,
                    stats={"gen_ms": 0.0, "segments_yielded": 0},
                )
            )

        # 5) Source-hygiene invariants: no sys.modules scan, no getattr on repo_info/seg, broad catches only at job/daemon boundaries
        src = WORKER_PATH.read_text(encoding="utf-8")
        self.assertNotIn("sys.modules", src)
        self.assertNotIn('getattr(HfApi', src)
        self.assertNotIn('getattr(seg, "audio"', src)
        self.assertEqual(src.count("except Exception as exc:"), 2)
        fn_start = src.index("def verify_or_download_ltx25_weights(")
        fn_end = src.index("def verify_or_download_ltx25_weights(") + src[fn_start:].index("\n\ndef ")
        self.assertNotIn("except Exception", src[fn_start:fn_end])

    def test_13_cli_entrypoint_job_config_env_and_batch_daemon(self) -> None:
        """Exercise real subprocess CLI entrypoints: --job-config, LTX_JOB_CONFIG_FILE, LTX_JOB_CONFIG_JSON, --batch-daemon."""
        mock_mp4 = write_real_mp4(self.root / "cli_mock.mp4", width=1280, height=704, duration=0.4, with_audio=True)

        def clean_env(**extra: str) -> dict[str, str]:
            env = {k: v for k, v in os.environ.items() if k not in ("LTX_JOB_CONFIG_FILE", "LTX_JOB_CONFIG_JSON", "HF_TOKEN")}
            env.update(extra)
            return env

        # 1) Real subprocess: `--job-config <path>` (exact colab_ltx.py single-shot invocation) + secret scrub + precedence over env
        job_cli = self.root / "cli_job_config"
        cfg_cli_path = job_cli / "job_config.json"
        job_cli.mkdir(parents=True, exist_ok=True)
        cfg_cli_path.write_text(
            json.dumps(
                {
                    "task_id": "cli_single_ok",
                    "remote_job_dir": str(job_cli),
                    "remote_first_frame": str(self.first_frame),
                    "prompt": "CLI --job-config single shot",
                    "mock_inference_mp4": str(mock_mp4),
                    "exact_16_9_crop": True,
                    "target_width": 1280,
                    "target_height": 720,
                    "mute_audio": False,
                    "hf_token": "hf_cli_secret_must_be_scrubbed",
                }
            ),
            encoding="utf-8",
        )
        # Also pass a bogus LTX_JOB_CONFIG_FILE in env to prove `--job-config` takes precedence per baseline
        proc_cli = subprocess.run(
            [sys.executable, str(WORKER_PATH), "--job-config", str(cfg_cli_path)],
            env=clean_env(LTX_JOB_CONFIG_FILE=str(self.root / "ignored_env_cfg.json")),
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc_cli.returncode, 0, f"stderr={proc_cli.stderr}\nstdout={proc_cli.stdout}")
        status_cli = json.loads((job_cli / "status.json").read_text(encoding="utf-8"))
        meta_cli = json.loads((job_cli / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(status_cli["state"], "succeeded")
        self.assertTrue((job_cli / "output.mp4").is_file())
        self.assertEqual(meta_cli["width"], 1280)
        self.assertEqual(meta_cli["height"], 720)
        # Shared security cleanup path: hf_token scrubbed from on-disk job_config.json
        scrubbed_cli = json.loads(cfg_cli_path.read_text(encoding="utf-8"))
        self.assertNotIn("hf_token", scrubbed_cli)
        self.assertNotIn("hf_cli_secret_must_be_scrubbed", cfg_cli_path.read_text(encoding="utf-8"))

        # 2) Real subprocess: `--job-config` failure path (no mock, no CUDA) transitions status.json from running -> failed
        job_fail = self.root / "cli_job_fail"
        cfg_fail_path = job_fail / "job_config.json"
        job_fail.mkdir(parents=True, exist_ok=True)
        # Pre-seed status.json="running" just like colab_ltx.py spawn_single.py does
        (job_fail / "status.json").write_text(json.dumps({"state": "running", "pid": 1}), encoding="utf-8")
        cfg_fail_path.write_text(
            json.dumps(
                {
                    "task_id": "cli_single_fail",
                    "remote_job_dir": str(job_fail),
                    "remote_first_frame": str(self.first_frame),
                    "prompt": "Fail cleanly without staying running",
                    "cache_dir": str(self.root / "unused_cache"),
                    "hf_token": "hf_fail_secret_must_be_scrubbed",
                }
            ),
            encoding="utf-8",
        )
        proc_fail = subprocess.run(
            [sys.executable, str(WORKER_PATH), "--job-config", str(cfg_fail_path)],
            env=clean_env(CUDA_VISIBLE_DEVICES=""),
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc_fail.returncode, 1)
        status_fail = json.loads((job_fail / "status.json").read_text(encoding="utf-8"))
        self.assertEqual(status_fail["state"], "failed")
        self.assertIn("CudaUnavailableError", status_fail["error"])
        self.assertNotIn("hf_fail_secret_must_be_scrubbed", cfg_fail_path.read_text(encoding="utf-8"))

        # 3) Real subprocess: `LTX_JOB_CONFIG_FILE` env entrypoint shares load + scrub path
        job_env_file = self.root / "cli_env_file"
        cfg_env_path = job_env_file / "job_config.json"
        job_env_file.mkdir(parents=True, exist_ok=True)
        cfg_env_path.write_text(
            json.dumps(
                {
                    "task_id": "env_file_ok",
                    "remote_job_dir": str(job_env_file),
                    "remote_first_frame": str(self.first_frame),
                    "prompt": "Env file single shot",
                    "mock_inference_mp4": str(mock_mp4),
                    "exact_16_9_crop": False,
                    "mute_audio": True,
                    "hf_token": "hf_env_file_secret",
                }
            ),
            encoding="utf-8",
        )
        proc_env_file = subprocess.run(
            [sys.executable, str(WORKER_PATH)],
            env=clean_env(LTX_JOB_CONFIG_FILE=str(cfg_env_path)),
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc_env_file.returncode, 0, f"stderr={proc_env_file.stderr}\nstdout={proc_env_file.stdout}")
        self.assertEqual(json.loads((job_env_file / "status.json").read_text(encoding="utf-8"))["state"], "succeeded")
        self.assertFalse(json.loads((job_env_file / "meta.json").read_text(encoding="utf-8"))["media_facts"]["has_audio"])
        self.assertNotIn("hf_env_file_secret", cfg_env_path.read_text(encoding="utf-8"))

        # 4) Real subprocess: `LTX_JOB_CONFIG_JSON` env entrypoint
        job_env_json = self.root / "cli_env_json"
        proc_env_json = subprocess.run(
            [sys.executable, str(WORKER_PATH)],
            env=clean_env(
                LTX_JOB_CONFIG_JSON=json.dumps(
                    {
                        "task_id": "env_json_ok",
                        "remote_job_dir": str(job_env_json),
                        "remote_first_frame": str(self.first_frame),
                        "prompt": "Env JSON single shot",
                        "mock_inference_mp4": str(mock_mp4),
                        "exact_16_9_crop": False,
                    }
                )
            ),
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc_env_json.returncode, 0, f"stderr={proc_env_json.stderr}\nstdout={proc_env_json.stdout}")
        self.assertEqual(json.loads((job_env_json / "status.json").read_text(encoding="utf-8"))["state"], "succeeded")

        # 5) Real subprocess: `--batch-daemon <dir>` CLI entrypoint
        ddir = self.root / "cli_daemon"
        inbox = ddir / "inbox"
        d_shot_dir = self.root / "cli_daemon_shot_1"
        inbox.mkdir(parents=True, exist_ok=True)
        (ddir / "daemon_config.json").write_text(
            json.dumps(
                {
                    "idle_timeout_sec": 20.0,
                    "mock_inference_mp4": str(mock_mp4),
                    "hf_token": "hf_daemon_secret_scrub",
                }
            ),
            encoding="utf-8",
        )
        (inbox / "0001_cli.json").write_text(
            json.dumps(
                {
                    "task_id": "cli_daemon_shot_1",
                    "remote_job_dir": str(d_shot_dir),
                    "remote_first_frame": str(self.first_frame),
                    "prompt": "CLI daemon shot",
                    "exact_16_9_crop": False,
                }
            ),
            encoding="utf-8",
        )
        dproc = subprocess.Popen(
            [sys.executable, str(WORKER_PATH), "--batch-daemon", str(ddir)],
            env=clean_env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                st_p = d_shot_dir / "status.json"
                if st_p.is_file() and json.loads(st_p.read_text(encoding="utf-8")).get("state") in ("succeeded", "failed"):
                    break
                time.sleep(0.1)
            (ddir / "STOP").write_text("stop", encoding="utf-8")
            d_out, d_err = dproc.communicate(timeout=15)
        finally:
            if dproc.poll() is None:
                dproc.kill()
                dproc.communicate(timeout=5)
        self.assertEqual(dproc.returncode, 0, f"stderr={d_err}\nstdout={d_out}")
        self.assertEqual(json.loads((d_shot_dir / "status.json").read_text(encoding="utf-8"))["state"], "succeeded")
        self.assertTrue((ddir / "processed" / "0001_cli.json").is_file())
        self.assertNotIn("hf_daemon_secret_scrub", (ddir / "daemon_config.json").read_text(encoding="utf-8"))
        self.assertEqual(json.loads((ddir / "daemon_state.json").read_text(encoding="utf-8"))["state"], "stopped")

        # 6) Missing all CLI/env config sources fails explicitly with actionable error
        proc_missing = subprocess.run(
            [sys.executable, str(WORKER_PATH)],
            env=clean_env(),
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertNotEqual(proc_missing.returncode, 0)
        self.assertIn("--job-config", proc_missing.stderr)

    def test_14_drive_cache_source_cold_partial_and_full_hit(self) -> None:
        """Zero-cost acceptance: Drive empty/partial => drive_download; full same-rev reuse => drive_cache; daemon warm_memory & non-Drive unchanged."""
        drive_root = self.root / "sim_content" / "drive"
        drive_cache = drive_root / "MyDrive" / "video-factory-cache" / "ltx-2.5"
        proc_mounts = self.root / "fake_proc_mounts"
        rev_a = WORKER.LTX25_VERIFIED_MODEL_REVISION
        rev_b = "2" * 40
        dl_calls: list[tuple[str, str]] = []

        def fake_dl(*, repo_id: str, filename: str, revision: str, local_dir: pathlib.Path, token: str | None) -> pathlib.Path:
            dl_calls.append((filename, revision))
            dest = pathlib.Path(local_dir) / filename
            pbyte = b"\x0a" if revision == rev_a else b"\x0b"
            if "gemma4" in filename:
                return write_valid_gemma4_safetensors(dest, payload_byte=pbyte, rev_tag=revision[:8])
            return write_safetensors(dest, tensors={"w": 512}, metadata={"format": "pt", "rev_tag": revision[:8]}, payload_byte=pbyte)

        def drive_verifier(cache_dir: pathlib.Path, *, vae_variant: str = "conv", model_revision: str = rev_a, hf_token: str | None = None):
            return WORKER.verify_or_download_ltx25_weights(
                cache_dir,
                vae_variant=vae_variant,
                model_revision=model_revision,
                hf_token=hf_token,
                downloader=fake_dl,
                expected_digests={},
                drive_mount_root=drive_root,
                proc_mounts_path=proc_mounts,
            )

        # 0) Unmounted Drive fails fast (missing MyDrive, then MyDrive exists but absent from proc_mounts)
        proc_mounts.write_text("tmpfs /tmp tmpfs rw 0 0\n", encoding="utf-8")
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            drive_verifier(drive_cache, model_revision=rev_a)
        (drive_root / "MyDrive").mkdir(parents=True, exist_ok=True)
        with self.assertRaises(WORKER.MissingRequiredAssetError):
            drive_verifier(drive_cache, model_revision=rev_a)

        # Mount simulated Drive (works identically on macOS and Linux ECS)
        proc_mounts.write_text(f"tmpfs /tmp tmpfs rw 0 0\ndrive {drive_root} fuse.drive rw 0 0\n", encoding="utf-8")
        hw_a100 = {
            "cuda_available": True,
            "gpu_name": "NVIDIA A100-SXM4-40GB",
            "vram_gb": 40.0,
            "sm_capability": "8.0",
            "host_ram_total_gib": 83.5,
            "host_ram_available_gib": 74.0,
        }

        def run_drive_single_shot(tag: str, *, revision: str = rev_a) -> dict[str, Any]:
            rt, _ = make_fake_v163_runtime()
            sess = WORKER.Ltx25PipelineSession(
                warm_reuse=False,
                runtime_loader=lambda: rt,
                env_installer=lambda: make_all_pinned_versions(),
                weight_verifier=drive_verifier,
                hardware_detector=lambda _t: hw_a100,
            )
            jdir = self.root / f"drive_job_{tag}"
            rc = WORKER.run_single_job(
                {
                    "task_id": f"drive_{tag}",
                    "remote_job_dir": str(jdir),
                    "remote_first_frame": str(self.first_frame),
                    "prompt": f"Drive cache test {tag}",
                    "cache_dir": str(drive_cache),
                    "model_revision": revision,
                    "exact_16_9_crop": False,
                },
                session=sess,
            )
            sess.close()
            self.assertEqual(rc, 0)
            return json.loads((jdir / "meta.json").read_text(encoding="utf-8"))

        # 1) Empty Drive (cold fill): downloaded_count=5, reused_count=0 => MUST report drive_download (never drive_cache)
        dl_calls.clear()
        meta_cold = run_drive_single_shot("cold")
        wrep_cold = meta_cold["weight_cache_report"]
        self.assertTrue(wrep_cold["is_drive_cache"])
        self.assertEqual(wrep_cold["required_count"], 5)
        self.assertEqual(wrep_cold["downloaded_count"], 5)
        self.assertEqual(wrep_cold["reused_count"], 0)
        self.assertEqual(wrep_cold["cache_source"], "drive_download")
        self.assertEqual(meta_cold["cache_source"], "drive_download")
        self.assertEqual(len(dl_calls), 5)

        # 2a) Partial Drive (1 missing file re-downloaded): downloaded_count=1, reused_count=4 => drive_download
        dl_calls.clear()
        rev_a_dir = WORKER.revision_cache_dir(drive_cache, rev_a)
        req_files = WORKER.required_ltx25_files("conv")
        (rev_a_dir / req_files["audio_vae"]).unlink()
        _, rep_partial_missing = drive_verifier(drive_cache, model_revision=rev_a)
        self.assertTrue(rep_partial_missing["is_drive_cache"])
        self.assertEqual(rep_partial_missing["downloaded_count"], 1)
        self.assertEqual(rep_partial_missing["reused_count"], 4)
        self.assertEqual(rep_partial_missing["cache_source"], "drive_download")
        self.assertEqual(len(dl_calls), 1)

        # 2b) Partial Drive (1 corrupt file quarantined & re-downloaded via full single-shot): => drive_download
        dl_calls.clear()
        (rev_a_dir / req_files["video_vae"]).write_bytes(b"corrupted_drive_weight")
        meta_partial_corrupt = run_drive_single_shot("partial_corrupt")
        wrep_partial = meta_partial_corrupt["weight_cache_report"]
        self.assertTrue(wrep_partial["is_drive_cache"])
        self.assertEqual(wrep_partial["downloaded_count"], 1)
        self.assertEqual(wrep_partial["reused_count"], 4)
        self.assertEqual(len(wrep_partial["quarantined_files"]), 1)
        self.assertEqual(wrep_partial["cache_source"], "drive_download")
        self.assertEqual(meta_partial_corrupt["cache_source"], "drive_download")

        # 3) Same-revision full Drive persistent hit: downloaded_count=0, reused_count=5 => drive_cache
        dl_calls.clear()
        meta_warm = run_drive_single_shot("full_hit")
        wrep_warm = meta_warm["weight_cache_report"]
        self.assertTrue(wrep_warm["is_drive_cache"])
        self.assertEqual(wrep_warm["required_count"], 5)
        self.assertEqual(wrep_warm["downloaded_count"], 0)
        self.assertEqual(wrep_warm["reused_count"], 5)
        self.assertEqual(wrep_warm["full_sha256_scans"], 0)
        self.assertEqual(wrep_warm["cache_source"], "drive_cache")
        self.assertEqual(meta_warm["cache_source"], "drive_cache")
        self.assertEqual(dl_calls, [])

        # 4) Different revision on Drive downloads into isolated dir => drive_download; switching back => drive_cache
        dl_calls.clear()
        _, rep_rev_b = drive_verifier(drive_cache, model_revision=rev_b)
        self.assertEqual(rep_rev_b["downloaded_count"], 5)
        self.assertEqual(rep_rev_b["reused_count"], 0)
        self.assertEqual(rep_rev_b["cache_source"], "drive_download")

        dl_calls.clear()
        _, rep_back_a = drive_verifier(drive_cache, model_revision=rev_a)
        self.assertEqual(rep_back_a["downloaded_count"], 0)
        self.assertEqual(rep_back_a["reused_count"], 5)
        self.assertEqual(rep_back_a["cache_source"], "drive_cache")

        # 5) Batch daemon on fresh empty Drive: Shot 1 => drive_download; Shot 2 with RetentionPolicy => warm_memory
        empty_drive_2 = drive_root / "MyDrive" / "video-factory-cache" / "ltx-2.5-daemon"
        rt_d, _ = make_fake_v163_runtime()
        sess_d = WORKER.Ltx25PipelineSession(
            warm_reuse=True,
            runtime_loader=lambda: rt_d,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=drive_verifier,
            hardware_detector=lambda _t: hw_a100,
        )
        m_d1 = sess_d.execute_shot(
            {
                "remote_job_dir": str(self.root / "drive_daemon_1"),
                "remote_first_frame": str(self.first_frame),
                "prompt": "Daemon shot 1 cold drive",
                "cache_dir": str(empty_drive_2),
                "model_revision": rev_a,
                "exact_16_9_crop": False,
            }
        )
        m_d2 = sess_d.execute_shot(
            {
                "remote_job_dir": str(self.root / "drive_daemon_2"),
                "remote_first_frame": str(self.first_frame),
                "prompt": "Daemon shot 2 warm memory",
                "cache_dir": str(empty_drive_2),
                "model_revision": rev_a,
                "exact_16_9_crop": False,
            }
        )
        sess_d.close()
        self.assertEqual(m_d1["cache_source"], "drive_download")
        self.assertEqual(m_d1["weight_cache_report"]["downloaded_count"], 5)
        self.assertTrue(m_d2["memory_reuse_evidence"]["proved_memory_reuse"])
        self.assertEqual(m_d2["cache_source"], "warm_memory")

        # 6) Non-Drive (ephemeral) unchanged: cold/partial => ephemeral_download; full hit => ephemeral_warm
        eph_cache = self.root / "ephemeral_local_cache"
        _, eph_cold = drive_verifier(eph_cache, model_revision=rev_a)
        self.assertFalse(eph_cold["is_drive_cache"])
        self.assertEqual(eph_cold["cache_source"], "ephemeral_download")
        (WORKER.revision_cache_dir(eph_cache, rev_a) / req_files["audio_vae"]).unlink()
        _, eph_partial = drive_verifier(eph_cache, model_revision=rev_a)
        self.assertEqual(eph_partial["cache_source"], "ephemeral_download")
        _, eph_warm = drive_verifier(eph_cache, model_revision=rev_a)
        self.assertEqual(eph_warm["cache_source"], "ephemeral_warm")

    def test_15_batch_daemon_corrupt_queue_and_bad_config_resilience(self) -> None:
        """P0 batch daemon: attributable bad shots write terminal status & preserve 2/3-shot warm reuse; unattributable corrupt queue/config fails batch explicitly with non-zero exit."""
        mock_mp4 = write_real_mp4(self.root / "p0_mock.mp4", width=1280, height=704, duration=0.4, with_audio=True)

        def clean_env() -> dict[str, str]:
            return {k: v for k, v in os.environ.items() if k not in ("LTX_JOB_CONFIG_FILE", "LTX_JOB_CONFIG_JSON", "HF_TOKEN")}

        # --- 1) In-process mixed batch with v1.6.3 runtime: bad shot 1 (valid remote_job_dir, bad model_revision type & missing frame)
        #        does NOT kill daemon; shots 2 & 3 succeed in same process with proved warm_memory reuse ---
        cache_dir = self.root / "p0_weights"
        _, digests = populate_valid_ltx25_cache(cache_dir, vae_variant="conv")
        rt, trace = make_fake_v163_runtime()
        hw_a100 = {
            "cuda_available": True,
            "gpu_name": "NVIDIA A100-SXM4-40GB",
            "vram_gb": 40.0,
            "sm_capability": "8.0",
            "host_ram_total_gib": 83.5,
            "host_ram_available_gib": 74.0,
        }
        ddir_mixed = self.root / "p0_daemon_mixed"
        inbox_mixed = ddir_mixed / "inbox"
        inbox_mixed.mkdir(parents=True, exist_ok=True)
        (ddir_mixed / "daemon_config.json").write_text(
            json.dumps({"cache_dir": str(cache_dir), "idle_timeout_sec": 30.0, "exact_16_9_crop": False}),
            encoding="utf-8",
        )
        j_bad = self.root / "p0_mixed_bad_1"
        j_ok2 = self.root / "p0_mixed_ok_2"
        j_ok3 = self.root / "p0_mixed_ok_3"
        # Bad shot 1: valid remote_job_dir, invalid model_revision type (int) + missing remote_first_frame
        (inbox_mixed / "0001_bad.json").write_text(
            json.dumps({"task_id": "bad_1", "remote_job_dir": str(j_bad), "model_revision": 12345}),
            encoding="utf-8",
        )
        for idx, jdir in ((2, j_ok2), (3, j_ok3)):
            (inbox_mixed / f"000{idx}_ok.json").write_text(
                json.dumps(
                    {
                        "task_id": f"ok_{idx}",
                        "remote_job_dir": str(jdir),
                        "remote_first_frame": str(self.first_frame),
                        "prompt": f"Healthy shot {idx}",
                        "seed": 100 + idx,
                        "quantization": "fp8-cast",
                        "offload": "auto",
                    }
                ),
                encoding="utf-8",
            )
        sess_mixed = WORKER.Ltx25PipelineSession(
            warm_reuse=True,
            runtime_loader=lambda: rt,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=make_fixture_weight_verifier(digests),
            hardware_detector=lambda _t: hw_a100,
        )
        def _ctrl_mixed() -> None:
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                if (j_ok3 / "status.json").is_file() and json.loads((j_ok3 / "status.json").read_text(encoding="utf-8")).get("state") in ("succeeded", "failed"):
                    (ddir_mixed / "STOP").write_text("stop", encoding="utf-8")
                    return
                time.sleep(0.05)
            (ddir_mixed / "STOP").write_text("timeout", encoding="utf-8")

        ctrl_mixed = threading.Thread(target=_ctrl_mixed, daemon=True)
        ctrl_mixed.start()
        rc_mixed = WORKER.run_batch_daemon(ddir_mixed, session=sess_mixed, poll_interval_sec=0.05)
        ctrl_mixed.join(timeout=15.0)
        sess_mixed.close()

        self.assertEqual(rc_mixed, 0)
        st_bad = json.loads((j_bad / "status.json").read_text(encoding="utf-8"))
        meta_bad = json.loads((j_bad / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(st_bad["state"], "failed")
        self.assertTrue(meta_bad["failed"])
        meta_ok2 = json.loads((j_ok2 / "meta.json").read_text(encoding="utf-8"))
        meta_ok3 = json.loads((j_ok3 / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(json.loads((j_ok2 / "status.json").read_text(encoding="utf-8"))["state"], "succeeded")
        self.assertEqual(json.loads((j_ok3 / "status.json").read_text(encoding="utf-8"))["state"], "succeeded")
        self.assertEqual(trace["pipeline_inits"], 1)
        self.assertGreater(meta_ok2["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertEqual(meta_ok3["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertTrue(meta_ok3["memory_reuse_evidence"]["proved_memory_reuse"])
        self.assertEqual(meta_ok3["cache_source"], "warm_memory")
        dstate_mixed = json.loads((ddir_mixed / "daemon_state.json").read_text(encoding="utf-8"))
        self.assertEqual(dstate_mixed["state"], "stopped")
        self.assertEqual(dstate_mixed["exit_code"], 0)
        self.assertEqual(dstate_mixed["shots_completed"], 2)
        self.assertEqual(dstate_mixed["shots_failed"], 1)

        # --- 2) Real worker subprocess: attributable bad shot + healthy shots 2/3 warm reuse + ignore staging .tmp/.dot files ---
        ddir_sub_ok = self.root / "p0_sub_mixed"
        inbox_sub_ok = ddir_sub_ok / "inbox"
        inbox_sub_ok.mkdir(parents=True, exist_ok=True)
        (ddir_sub_ok / "daemon_config.json").write_text(
            json.dumps({"idle_timeout_sec": 30.0, "mock_inference_mp4": str(mock_mp4), "exact_16_9_crop": False}),
            encoding="utf-8",
        )
        # Staging files from atomic enqueue must be completely ignored
        (inbox_sub_ok / ".0000_hidden.json").write_text("{incomplete", encoding="utf-8")
        (inbox_sub_ok / "0000_partial.json.tmp").write_text("{incomplete", encoding="utf-8")
        sub_bad = self.root / "p0_sub_bad_1"
        sub_ok2 = self.root / "p0_sub_ok_2"
        sub_ok3 = self.root / "p0_sub_ok_3"
        # Attributable bad shot: invalid hf_token type + valid remote_job_dir
        (inbox_sub_ok / "0001_bad_tok.json").write_text(
            json.dumps({"task_id": "sub_bad_1", "remote_job_dir": str(sub_bad), "hf_token": 999}),
            encoding="utf-8",
        )
        for idx, jdir in ((2, sub_ok2), (3, sub_ok3)):
            (inbox_sub_ok / f"000{idx}_ok.json").write_text(
                json.dumps({"task_id": f"sub_ok_{idx}", "remote_job_dir": str(jdir), "remote_first_frame": str(self.first_frame)}),
                encoding="utf-8",
            )
        p_sub_ok = subprocess.Popen(
            [sys.executable, str(WORKER_PATH), "--batch-daemon", str(ddir_sub_ok)],
            env=clean_env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                if (sub_ok3 / "status.json").is_file() and json.loads((sub_ok3 / "status.json").read_text(encoding="utf-8")).get("state") in ("succeeded", "failed"):
                    break
                time.sleep(0.1)
            (ddir_sub_ok / "STOP").write_text("stop", encoding="utf-8")
            out_ok, err_ok = p_sub_ok.communicate(timeout=15)
        finally:
            if p_sub_ok.poll() is None:
                p_sub_ok.kill()
                p_sub_ok.communicate(timeout=5)
        self.assertEqual(p_sub_ok.returncode, 0, f"stderr={err_ok}\nstdout={out_ok}")
        self.assertEqual(json.loads((sub_bad / "status.json").read_text(encoding="utf-8"))["state"], "failed")
        self.assertIn("hf_token", json.loads((sub_bad / "status.json").read_text(encoding="utf-8"))["error"])
        m_sub2 = json.loads((sub_ok2 / "meta.json").read_text(encoding="utf-8"))
        m_sub3 = json.loads((sub_ok3 / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(m_sub2["pid"], m_sub3["pid"])
        self.assertEqual(m_sub3["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertEqual(m_sub3["cache_source"], "warm_memory")
        self.assertTrue((inbox_sub_ok / ".0000_hidden.json").is_file())
        self.assertTrue((inbox_sub_ok / "0000_partial.json.tmp").is_file())

        # --- 3) Real worker subprocess: corrupt JSON in inbox fails batch explicitly (exit 1), marks queued shot failed, no infinite running ---
        for case_name, bad_payload, expected_err_substr in (
            ("corrupt_json", "{truncated json", "Corrupt inbox JSON"),
            ("non_dict_json", '["not", "an", "object"]', "must be a JSON object"),
            ("missing_remote_job_dir", json.dumps({"task_id": "orphan", "hf_token": "hf_secret_orphan"}), "remote_job_dir"),
        ):
            with self.subTest(corrupt_queue_case=case_name):
                ddir_c = self.root / f"p0_sub_{case_name}"
                inbox_c = ddir_c / "inbox"
                inbox_c.mkdir(parents=True, exist_ok=True)
                (ddir_c / "daemon_config.json").write_text(
                    json.dumps({"idle_timeout_sec": 30.0, "mock_inference_mp4": str(mock_mp4)}),
                    encoding="utf-8",
                )
                queued_sibling = self.root / f"p0_sibling_{case_name}"
                (inbox_c / "0001_bad.json").write_text(bad_payload, encoding="utf-8")
                (inbox_c / "0002_sibling.json").write_text(
                    json.dumps({"task_id": f"sib_{case_name}", "remote_job_dir": str(queued_sibling), "remote_first_frame": str(self.first_frame)}),
                    encoding="utf-8",
                )
                proc_c = subprocess.run(
                    [sys.executable, str(WORKER_PATH), "--batch-daemon", str(ddir_c)],
                    env=clean_env(),
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                self.assertEqual(proc_c.returncode, 1, f"expected exit 1, got {proc_c.returncode}: {proc_c.stderr}")
                self.assertIn("BatchQueueCorruptionError", proc_c.stderr)
                self.assertIn(expected_err_substr, proc_c.stderr)
                # Corrupt item preserved as .corrupt (and any hf_token scrubbed)
                corrupt_archived = ddir_c / "processed" / "0001_bad.json.corrupt"
                self.assertTrue(corrupt_archived.is_file())
                self.assertNotIn("hf_secret_orphan", corrupt_archived.read_text(encoding="utf-8"))
                # Queued sibling shot received explicit terminal failed status.json & meta.json (no lost shot / infinite running)
                sib_st = json.loads((queued_sibling / "status.json").read_text(encoding="utf-8"))
                sib_meta = json.loads((queued_sibling / "meta.json").read_text(encoding="utf-8"))
                self.assertEqual(sib_st["state"], "failed")
                self.assertIn("Batch daemon aborted", sib_st["error"])
                self.assertTrue(sib_meta["failed"])
                self.assertTrue((ddir_c / "processed" / "0002_sibling.json").is_file())
                # Batch daemon_state.json explicitly reports failed (never overwritten by "stopped")
                dst = json.loads((ddir_c / "daemon_state.json").read_text(encoding="utf-8"))
                self.assertEqual(dst["state"], "failed")
                self.assertEqual(dst["exit_code"], 1)
                self.assertEqual(dst["failed_queue_file"], "0001_bad.json")
                self.assertIn(expected_err_substr, dst["error"])

        # --- 4) Real worker subprocess: corrupt daemon_config.json & invalid idle_timeout_sec fail batch explicitly & fail queued shot ---
        for cfg_case, cfg_payload in (
            ("corrupt_daemon_cfg", "{bad daemon json"),
            ("non_dict_daemon_cfg", '["not-a-dict"]'),
            ("bad_idle_timeout", json.dumps({"idle_timeout_sec": "not-a-number"})),
            ("zero_idle_timeout", json.dumps({"idle_timeout_sec": 0})),
        ):
            with self.subTest(bad_daemon_cfg=cfg_case):
                ddir_b = self.root / f"p0_sub_{cfg_case}"
                inbox_b = ddir_b / "inbox"
                inbox_b.mkdir(parents=True, exist_ok=True)
                (ddir_b / "daemon_config.json").write_text(cfg_payload, encoding="utf-8")
                q_shot = self.root / f"p0_qshot_{cfg_case}"
                (inbox_b / "0001_waiting.json").write_text(
                    json.dumps({"task_id": f"wait_{cfg_case}", "remote_job_dir": str(q_shot), "remote_first_frame": str(self.first_frame)}),
                    encoding="utf-8",
                )
                proc_b = subprocess.run(
                    [sys.executable, str(WORKER_PATH), "--batch-daemon", str(ddir_b)],
                    env=clean_env(),
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                self.assertEqual(proc_b.returncode, 1, f"expected exit 1 for {cfg_case}, stderr={proc_b.stderr}")
                self.assertEqual(json.loads((q_shot / "status.json").read_text(encoding="utf-8"))["state"], "failed")
                self.assertTrue(json.loads((q_shot / "meta.json").read_text(encoding="utf-8"))["failed"])
                dst_b = json.loads((ddir_b / "daemon_state.json").read_text(encoding="utf-8"))
                self.assertEqual(dst_b["state"], "failed")
                self.assertEqual(dst_b["exit_code"], 1)
                self.assertTrue(bool(dst_b.get("error")))

    def test_16_conv_to_diff_drive_cache_and_diff_bf16_runtime_isolation(self) -> None:
        """Verify conv->diff same-revision Drive cache (4 shared + 1 diff VAE), GiB VRAM unit, 84 GiB BF16 threshold, and quality isolation."""
        drive_root = self.root / "sim_drive_diff"
        (drive_root / "MyDrive").mkdir(parents=True, exist_ok=True)
        drive_cache = drive_root / "MyDrive" / "video-factory-cache" / "ltx-2.5"
        proc_mounts = self.root / "proc_mounts_diff"
        proc_mounts.write_text(f"drive {drive_root} fuse.drive rw 0 0\n", encoding="utf-8")
        rev = WORKER.LTX25_VERIFIED_MODEL_REVISION
        dl_calls: list[tuple[str, str]] = []

        def fake_dl(*, repo_id: str, filename: str, revision: str, local_dir: pathlib.Path, token: str | None) -> pathlib.Path:
            dl_calls.append((filename, revision))
            dest = pathlib.Path(local_dir) / filename
            if "gemma4" in filename:
                return write_valid_gemma4_safetensors(dest, payload_byte=b"\x11", rev_tag=revision[:8])
            pbyte = b"\x22" if filename.endswith("ltx-2.5-video-vae-bf16.safetensors") else b"\x11"
            return write_safetensors(dest, tensors={"w": 512}, metadata={"format": "pt", "file": filename}, payload_byte=pbyte)

        def drive_verifier(cache_dir: pathlib.Path, *, vae_variant: str = "conv", model_revision: str = rev, hf_token: str | None = None):
            return WORKER.verify_or_download_ltx25_weights(
                cache_dir,
                vae_variant=vae_variant,
                model_revision=model_revision,
                hf_token=hf_token,
                downloader=fake_dl,
                expected_digests={},
                drive_mount_root=drive_root,
                proc_mounts_path=proc_mounts,
            )

        # 1) 同 revision Drive 缓存：conv 冷填充 -> conv 全命中 -> conv 切 diff 仅下 1 个 DiffVAE -> diff 全命中 -> 切回 conv 全命中
        dl_calls.clear()
        _, rep_conv_cold = drive_verifier(drive_cache, vae_variant="conv", model_revision=rev)
        self.assertEqual((rep_conv_cold["reused_count"], rep_conv_cold["downloaded_count"], rep_conv_cold["cache_source"]), (0, 5, "drive_download"))

        dl_calls.clear()
        _, rep_conv_warm = drive_verifier(drive_cache, vae_variant="conv", model_revision=rev)
        self.assertEqual((rep_conv_warm["reused_count"], rep_conv_warm["downloaded_count"], rep_conv_warm["cache_source"]), (5, 0, "drive_cache"))
        self.assertEqual(rep_conv_warm["full_sha256_scans"], 0)

        dl_calls.clear()
        paths_diff, rep_conv_to_diff = drive_verifier(drive_cache, vae_variant="diff", model_revision=rev)
        self.assertEqual((rep_conv_to_diff["reused_count"], rep_conv_to_diff["downloaded_count"], rep_conv_to_diff["cache_source"]), (4, 1, "drive_download"))
        self.assertEqual(rep_conv_to_diff["full_sha256_scans"], 0)
        self.assertEqual(dl_calls, [("vae/ltx-2.5-video-vae-bf16.safetensors", rev)])
        self.assertTrue(str(paths_diff["video_vae"]).endswith("vae/ltx-2.5-video-vae-bf16.safetensors"))

        dl_calls.clear()
        _, rep_diff_warm = drive_verifier(drive_cache, vae_variant="diff", model_revision=rev)
        self.assertEqual((rep_diff_warm["reused_count"], rep_diff_warm["downloaded_count"], rep_diff_warm["cache_source"]), (5, 0, "drive_cache"))
        self.assertEqual(rep_diff_warm["full_sha256_scans"], 0)
        self.assertEqual(dl_calls, [])

        dl_calls.clear()
        _, rep_back_conv = drive_verifier(drive_cache, vae_variant="conv", model_revision=rev)
        self.assertEqual((rep_back_conv["reused_count"], rep_back_conv["downloaded_count"], rep_back_conv["cache_source"]), (5, 0, "drive_cache"))
        self.assertEqual(rep_back_conv["full_sha256_scans"], 0)
        self.assertEqual(dl_calls, [])

        # 2) detect_runtime_hardware 的 vram_gb 实为二进制 GiB（total_memory / 1024**3）
        for total_bytes, expected_gib, name, major, minor in (
            (42_505_273_344, 39.59, "NVIDIA A100-SXM4-40GB", 8, 0),
            (85_198_094_336, 79.35, "NVIDIA H100 80GB HBM3", 9, 0),
        ):
            fake_torch = types.SimpleNamespace(
                cuda=types.SimpleNamespace(
                    is_available=lambda: True,
                    get_device_properties=lambda _idx, n=name, tb=total_bytes, mj=major, mn=minor: types.SimpleNamespace(
                        name=n, total_memory=tb, major=mj, minor=mn
                    ),
                )
            )
            observed_hw = WORKER.detect_runtime_hardware(fake_torch)
            self.assertEqual(observed_hw["vram_gb"], expected_gib)
            self.assertEqual(observed_hw["sm_capability"], f"{major}.{minor}")

        # 3) BF16 内存驻留门槛保持 84.0 GiB，不凭估算下调
        self.assertEqual(WORKER.RETENTION_RAM_THRESHOLD_GIB["none"], 84.0)
        a100_40_strat = WORKER.resolve_runtime_strategy(
            requested_offload="auto",
            quantization="none",
            hardware={"vram_gb": 39.59, "host_ram_available_gib": 78.0},
            warm_reuse=True,
        )
        self.assertEqual(a100_40_strat["effective_offload"], "cpu")
        self.assertEqual(a100_40_strat["retention_mode"], "none")
        h100_strat = WORKER.resolve_runtime_strategy(
            requested_offload="auto",
            quantization="none",
            hardware={"vram_gb": 79.25, "host_ram_available_gib": 150.0},
            warm_reuse=True,
        )
        self.assertEqual(h100_strat["effective_offload"], "none")
        self.assertEqual(h100_strat["retention_mode"], "cpu_pinned_active")

        # 4) 同进程 daemon 切换 conv/fp8-cast -> diff/none 绝不复用旧管线或谎报 warm_memory；连续 diff/none 才真复用
        rt, trace = make_fake_v163_runtime(sm_capability=(9, 0))
        hw_h100 = {
            "cuda_available": True,
            "gpu_name": "NVIDIA H100 80GB HBM3",
            "vram_gb": 79.25,
            "sm_capability": "9.0",
            "host_ram_total_gib": 167.0,
            "host_ram_available_gib": 150.0,
        }
        sess = WORKER.Ltx25PipelineSession(
            warm_reuse=True,
            runtime_loader=lambda: rt,
            env_installer=lambda: make_all_pinned_versions(),
            weight_verifier=drive_verifier,
            hardware_detector=lambda _t: hw_h100,
        )
        base_shot = {
            "remote_first_frame": str(self.first_frame),
            "prompt": "DiffVAE BF16 fidelity check",
            "cache_dir": str(drive_cache),
            "model_revision": rev,
            "exact_16_9_crop": False,
            "offload": "auto",
        }
        m_conv = sess.execute_shot({**base_shot, "remote_job_dir": str(self.root / "q_conv"), "vae_variant": "conv", "quantization": "fp8-cast"})
        m_diff1 = sess.execute_shot({**base_shot, "remote_job_dir": str(self.root / "q_diff1"), "vae_variant": "diff", "quantization": "none"})
        m_diff2 = sess.execute_shot({**base_shot, "remote_job_dir": str(self.root / "q_diff2"), "vae_variant": "diff", "quantization": "none"})
        sess.close()

        self.assertEqual(trace["pipeline_inits"], 2)
        self.assertEqual((m_conv["vae_variant"], m_conv["quantization"]), ("conv", "fp8-cast"))
        self.assertEqual((m_diff1["vae_variant"], m_diff1["quantization"]), ("diff", "none"))
        self.assertEqual((m_diff1["vram_gb"], m_diff1["host_ram_total_gib"]), (79.25, 167.0))
        self.assertFalse(m_diff1["memory_reuse_evidence"]["proved_memory_reuse"])
        self.assertEqual(m_diff1["cache_source"], "drive_cache")
        self.assertTrue(trace["model_paths_used"][1].video_vae_path.endswith("vae/ltx-2.5-video-vae-bf16.safetensors"))
        self.assertIsNone(trace["quant_policies_used"][1])
        self.assertTrue(m_diff2["memory_reuse_evidence"]["proved_memory_reuse"])
        self.assertEqual(m_diff2["cache_source"], "warm_memory")
        self.assertEqual(m_diff2["stage_timings_ms"]["modelLoadMs"], 0)

        # 5) mock_inference_mp4 同进程切换质量参数也不得谎报 warm_memory，且保持 mock 语义不伪造实测硬件/质量
        mock_mp4 = write_real_mp4(self.root / "mock_iso.mp4", width=1280, height=704, duration=0.4, with_audio=False)
        msess = WORKER.Ltx25PipelineSession(warm_reuse=True)
        mm1 = msess.execute_shot({"remote_job_dir": str(self.root / "mm1"), "remote_first_frame": str(self.first_frame),
                                  "mock_inference_mp4": str(mock_mp4), "exact_16_9_crop": False, "vae_variant": "conv", "quantization": "fp8-cast"})
        mm2 = msess.execute_shot({"remote_job_dir": str(self.root / "mm2"), "remote_first_frame": str(self.first_frame),
                                  "mock_inference_mp4": str(mock_mp4), "exact_16_9_crop": False, "vae_variant": "diff", "quantization": "none"})
        mm3 = msess.execute_shot({"remote_job_dir": str(self.root / "mm3"), "remote_first_frame": str(self.first_frame),
                                  "mock_inference_mp4": str(mock_mp4), "exact_16_9_crop": False, "vae_variant": "diff", "quantization": "none"})
        msess.close()
        self.assertGreater(mm1["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertGreater(mm2["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertNotEqual(mm2["cache_source"], "warm_memory")
        self.assertEqual(mm3["stage_timings_ms"]["modelLoadMs"], 0)
        self.assertEqual(mm3["cache_source"], "warm_memory")
        self.assertTrue(mm2["mock_mode"])
        self.assertEqual(mm2["vram_gb"], 0.0)
        for omitted in ("vae_variant", "quantization", "host_ram_total_gib"):
            self.assertNotIn(omitted, mm2)

        # mock 与校验路径对空串/假值/非法质量字段必须显式失败，严禁 truthy `or` 回退吞掉无效值
        bad_session = WORKER.Ltx25PipelineSession(warm_reuse=True)
        for bad_quality in (
            {"vae_variant": ""},
            {"vae_variant": False},
            {"vae_variant": "legacy"},
            {"quantization": ""},
            {"quantization": 0},
            {"quantization": "fp8-scaled-mm"},
            {"quantization": "fp4"},
            {"offload": ""},
            {"offload": False},
            {"offload": "invalid"},
        ):
            with self.subTest(bad_mock_quality=bad_quality):
                with self.assertRaises(ValueError):
                    WORKER.validate_generation_request(bad_quality)
                with self.assertRaises(ValueError):
                    bad_session.execute_shot(
                        {
                            "remote_job_dir": str(self.root / "mm_bad"),
                            "remote_first_frame": str(self.first_frame),
                            "mock_inference_mp4": str(mock_mp4),
                            "exact_16_9_crop": False,
                            **bad_quality,
                        }
                    )
        bad_session.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
