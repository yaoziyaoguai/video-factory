#!/usr/bin/env python3
"""Colab GPU remote worker for Lightricks LTX-2.5 Distilled (upstream LTX-2 v1.6.3).

Modes invoked by `colab_ltx.py`:
- Single-shot: reads `--job-config <path>`, `LTX_JOB_CONFIG_FILE`, or `LTX_JOB_CONFIG_JSON`, verifies pinned deps &
  Drive/local weights, runs one official `DistilledPipeline` + `encode_media_segments` pass.
- Batch daemon (`--batch-daemon <dir>`): single-process reuse of one `DistilledPipeline` +
  official `ModelRegistry` retention (`RetentionPolicy` when RAM suffices, else `NO_RETENTION_POLICY`).
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import dataclasses
import gc
import hashlib
import importlib
import importlib.metadata
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable

# --- Pinned upstream releases (verified against Lightricks/LTX-2 v1.6.3 & HF LTX-2.5) ---

WORKER_VERSION = "2.0.0"

LTX2_REPO_URL = "https://github.com/Lightricks/LTX-2.git"
LTX2_CODE_VERSION = "v1.6.3"
LTX2_CODE_COMMIT = "c3a7efb18256cba2d76cc32f5b47811d7c9ad642"
LTX2_CORE_PACKAGE_VERSION = "1.6.3"
LTX2_PIPELINES_PACKAGE_VERSION = "1.6.3"

LTX25_REPO_ID = "Lightricks/LTX-2.5"
LTX25_VERIFIED_MODEL_REVISION = "69ecadd4932572caf956135d41cbcdbd697aa442"
# 新建任务默认冻结至已验证 40 位 SHA；显式传入旧 revision（如 "main"）仍兼容解析。
DEFAULT_MODEL_REVISION = LTX25_VERIFIED_MODEL_REVISION

MIN_TORCH_VERSION = (2, 7)
MIN_NUMPY_VERSION = (2, 0)
MAX_NUMPY_EXCLUSIVE = (2, 7)  # scipy==1.17.1 约束 numpy<2.7,>=1.26.4

# 上游 LTX-2 v1.6.3 未提交 uv.lock，此处固定全部直接运行时依赖（兼容 Linux x86_64 Python 3.11/3.12+）。
LTX25_PINNED_PIP_DEPS: dict[str, str] = {
    "transformers": "5.14.1",      # ltx-core 要求 <5.15，5.14.1 为上游验证可用版本
    "huggingface-hub": "1.33.0",   # transformers==5.14.1 约束 >=1.5.0,<2.0
    "tokenizers": "0.22.2",        # transformers==5.14.1 约束 >=0.22.0,<=0.23.0
    "safetensors": "0.8.0",        # transformers==5.14.1 约束 >=0.8.0
    "accelerate": "1.16.0",
    "einops": "0.8.2",
    "colour-science": "0.4.7",
    "scipy": "1.17.1",             # >=1.14，兼容 Python 3.11/3.12 manylinux x86_64
    "av": "18.1.1",                # cp311-abi3 manylinux x86_64
    "tqdm": "4.70.1",
    "pillow": "13.0.0",
    "openimageio": "3.2.3.0",      # media_io.decode / exr 顶层无条件导入
    "cloudpickle": "3.1.3",        # ltx-pipelines 约束 >=3.1
    "typing-extensions": "4.16.0",
}

LTX25_BASE_FILES: dict[str, str] = {
    "transformer": "diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors",
    "text_encoder": "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors",
    "audio_vae": "vae/ltx-2.5-audio-vae-bf16.safetensors",
    "spatial_upsampler": "latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors",
}
LTX25_VIDEO_VAE_BY_VARIANT: dict[str, str] = {
    "conv": "vae/ltx-2.5-video-vae-conv-bf16.safetensors",
    "diff": "vae/ltx-2.5-video-vae-bf16.safetensors",
}
GEMMA4_EMBEDDED_ASSET_KEYS: tuple[str, ...] = (
    "hf_asset__tokenizer_config.json",
    "hf_asset__processor_config.json",
)
GEMMA4_ALLOWED_MODEL_TYPES: frozenset[str] = frozenset({"gemma4", "gemma4_unified"})

CACHE_MANIFEST_SCHEMA_VERSION = 3
CACHE_MANIFEST_NAME = "cache_manifest.json"
LEGACY_REVISIONS_INDEX_NAME = "legacy_revisions.json"
PROVENANCE_DIR_NAME = ".provenance"
SHA40_RE = re.compile(r"^[0-9a-fA-F]{40}$")
STAGING_SUFFIXES = (".part", ".incomplete", ".tmp")

# Lightricks/LTX-2.5 已验证固定修订的官方 HF LFS 字节数与 SHA256；仅在缺清单/旧平铺缓存一次性核验时扫描，正常热读不重扫 64 GiB。
LTX25_VERIFIED_FILE_DIGESTS: dict[str, dict[str, dict[str, Any]]] = {
    LTX25_VERIFIED_MODEL_REVISION: {
        "diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors": {
            "size_bytes": 42018190584,
            "sha256": "31eb3cad89b9e54e99dd3baf286f70825ac4f6c660a70d9184d895be76d7bff4",
        },
        "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors": {
            "size_bytes": 26263858182,
            "sha256": "ef7243612fdae7a75cb4d5cee9433e81380675fb6c213bd98ae74a9cd16561d1",
        },
        "vae/ltx-2.5-video-vae-conv-bf16.safetensors": {
            "size_bytes": 1452269922,
            "sha256": "685b06ee3d9b2039647698fc4ea33175112462fc374e2777312c907897dfce8d",
        },
        "vae/ltx-2.5-video-vae-bf16.safetensors": {
            "size_bytes": 1472223346,
            "sha256": "847e14ca7f3355debca0cea4eaa24ac0fbcdf0061da054ac89ca638a869ddba3",
        },
        "vae/ltx-2.5-audio-vae-bf16.safetensors": {
            "size_bytes": 364866540,
            "sha256": "c52733d37f6a7fb7949c3dc0fb468c6cb2169e4d836983a73babb9f0d54837a5",
        },
        "latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors": {
            "size_bytes": 995778752,
            "sha256": "eb5a71fe4068ee87ccdb1c3aa635e547ca76bd2d30ae20ae889f2c325c0677e8",
        },
    }
}

# 活跃权重驻留 pinned CPU RAM 的保守可用内存门槛：fp8-cast ~47.6 GiB、BF16 ~66.2 GiB，预留推理缓冲。
RETENTION_RAM_THRESHOLD_GIB: dict[str, float] = {"fp8-cast": 64.0, "none": 84.0}
ALLOWED_CACHE_SOURCES: frozenset[str] = frozenset(
    {"ephemeral_download", "ephemeral_warm", "drive_download", "drive_cache", "warm_memory", "sample_replay"}
)
DRIVE_MOUNT_ROOT = pathlib.Path("/content/drive")


class SafetensorsIntegrityError(RuntimeError):
    """Raised when a `.safetensors` file fails binary framing or tensor offset checks."""


class MissingRequiredAssetError(RuntimeError):
    """Raised when a mandatory weight, embedded Gemma 4 asset, Drive mount, or frame is missing."""


class RuntimeDependencyMismatchError(RuntimeError):
    """Raised when installed packages or LTX-2 checkout do not match pinned versions."""


class CudaUnavailableError(RuntimeError):
    """Raised when CUDA GPU is unavailable; worker refuses weight download and CPU fallback."""


class BatchQueueCorruptionError(RuntimeError):
    """Raised when an inbox item cannot be attributed to a valid remote_job_dir."""


def log(msg: str) -> None:
    sys.stderr.write(f"[ltx25-worker] {msg}\n")
    sys.stderr.flush()


def utc_now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def atomic_write_json(path: pathlib.Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f"{path.suffix}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def scrub_secret_field_on_disk(config_path: pathlib.Path, field: str = "hf_token") -> None:
    """Remove sensitive token field from on-disk JSON immediately after loading into memory."""
    if not config_path.is_file():
        return
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except ValueError:
        return
    if not isinstance(data, dict) or field not in data:
        return
    data.pop(field, None)
    atomic_write_json(config_path, data)
    try:
        os.chmod(config_path, 0o600)
    except OSError:
        pass


def required_ltx25_files(vae_variant: str = "conv") -> dict[str, str]:
    if vae_variant not in LTX25_VIDEO_VAE_BY_VARIANT:
        raise ValueError(f"Unsupported vae_variant={vae_variant!r}; expected {sorted(LTX25_VIDEO_VAE_BY_VARIANT)}")
    return {**LTX25_BASE_FILES, "video_vae": LTX25_VIDEO_VAE_BY_VARIANT[vae_variant]}


def is_drive_cache_path(cache_dir: pathlib.Path, *, drive_mount_root: pathlib.Path = DRIVE_MOUNT_ROOT) -> bool:
    root_str = str(drive_mount_root).rstrip("/")
    return str(cache_dir).startswith(f"{root_str}/")


def normalize_model_revision(raw_revision: str | None) -> str:
    rev = (raw_revision or "").strip()
    return rev if rev else DEFAULT_MODEL_REVISION


def _parse_version_tuple(version_str: str) -> tuple[int, ...]:
    core = version_str.split("+", 1)[0]
    nums: list[int] = []
    for part in core.split("."):
        m = re.match(r"^(\d+)", part)
        if not m:
            break
        nums.append(int(m.group(1)))
    return tuple(nums)


def _git_head_commit(repo_dir: pathlib.Path) -> str | None:
    if not (repo_dir / ".git").exists():
        return None
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "HEAD"], capture_output=True, text=True, check=False
    )
    return proc.stdout.strip() if proc.returncode == 0 else None


# --- Runtime dependency & upstream checkout verification ---


def verify_installed_runtime_versions(
    *,
    repo_dir: pathlib.Path | None = None,
    version_getter: Callable[[str], str] = importlib.metadata.version,
    git_head_getter: Callable[[pathlib.Path], str | None] = _git_head_commit,
) -> tuple[dict[str, str], list[str]]:
    """Verify actual installed package versions via `importlib.metadata` and LTX-2 git SHA."""
    observed: dict[str, str] = {}
    mismatches: list[str] = []

    def _read(dist: str) -> str | None:
        try:
            ver = version_getter(dist)
            observed[dist] = ver
            return ver
        except importlib.metadata.PackageNotFoundError:
            return None

    torch_ver = _read("torch")
    if torch_ver is None:
        mismatches.append("torch: missing (required >=2.7)")
    elif _parse_version_tuple(torch_ver) < MIN_TORCH_VERSION:
        mismatches.append(f"torch: installed {torch_ver} < {MIN_TORCH_VERSION[0]}.{MIN_TORCH_VERSION[1]}")
    for req in ("torchvision", "torchaudio"):
        if _read(req) is None:
            mismatches.append(f"{req}: missing (required by LTX-2 v1.6.3 / Gemma 4)")
    numpy_ver = _read("numpy")
    if numpy_ver is None:
        mismatches.append("numpy: missing (required >=2.0,<2.7)")
    else:
        np_t = _parse_version_tuple(numpy_ver)
        if np_t < MIN_NUMPY_VERSION or np_t >= MAX_NUMPY_EXCLUSIVE:
            mismatches.append(f"numpy: installed {numpy_ver} outside >=2.0,<2.7")

    for pkg, expected in (
        ("ltx-core", LTX2_CORE_PACKAGE_VERSION),
        ("ltx-pipelines", LTX2_PIPELINES_PACKAGE_VERSION),
        *LTX25_PINNED_PIP_DEPS.items(),
    ):
        got = _read(pkg)
        if got != expected:
            mismatches.append(f"{pkg}: installed {got!r} != pinned {expected!r}")

    if repo_dir is not None:
        head = git_head_getter(repo_dir)
        observed["ltx2_git_commit"] = head or "missing"
        if head != LTX2_CODE_COMMIT:
            mismatches.append(f"LTX-2 git HEAD: {head!r} != pinned {LTX2_CODE_COMMIT!r}")

    return observed, mismatches


def _run_checked(cmd: list[str], *, cwd: pathlib.Path | None = None) -> None:
    log(f"$ {' '.join(cmd)}")
    subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=True)


def ensure_ltx_pipelines_installed(
    repo_dir: pathlib.Path = pathlib.Path("/content/LTX-2"),
    *,
    version_getter: Callable[[str], str] = importlib.metadata.version,
    git_head_getter: Callable[[pathlib.Path], str | None] = _git_head_commit,
    command_runner: Callable[..., Any] = _run_checked,
) -> dict[str, str]:
    """Ensure exact LTX-2 v1.6.3 commit + pinned pip deps are installed and verified."""
    observed, mismatches = verify_installed_runtime_versions(
        repo_dir=repo_dir, version_getter=version_getter, git_head_getter=git_head_getter
    )
    if not mismatches:
        return observed

    preinstalled_errors = [m for m in mismatches if m.startswith(("torch:", "torchvision:", "torchaudio:"))]
    if preinstalled_errors:
        raise RuntimeDependencyMismatchError(
            "Preinstalled CUDA PyTorch stack does not satisfy LTX-2 v1.6.3: " + "; ".join(preinstalled_errors)
        )

    log(f"Aligning pinned LTX-2 {LTX2_CODE_VERSION} environment ({len(mismatches)} mismatch(es))...")
    if git_head_getter(repo_dir) != LTX2_CODE_COMMIT:
        if not (repo_dir / ".git").exists():
            if repo_dir.exists():
                shutil.rmtree(repo_dir)
            command_runner(["git", "clone", "--depth", "1", "--branch", LTX2_CODE_VERSION, LTX2_REPO_URL, str(repo_dir)])
        if git_head_getter(repo_dir) != LTX2_CODE_COMMIT:
            command_runner(["git", "-C", str(repo_dir), "fetch", "--depth", "1", "origin", LTX2_CODE_COMMIT])
            command_runner(["git", "-C", str(repo_dir), "checkout", "--force", LTX2_CODE_COMMIT])

    # 锁定 Colab 预装 CUDA torch 栈，防止 pip 安装依赖时覆盖 GPU wheel
    pinned_specs = [f"{dist}=={ver}" for dist, ver in LTX25_PINNED_PIP_DEPS.items()]
    if any(m.startswith("numpy:") for m in mismatches):
        pinned_specs.append("numpy>=2.0,<2.7")
    with tempfile.NamedTemporaryFile("w", prefix="ltx25-torch-lock-", suffix=".txt", delete=False) as cfile:
        for base_pkg in ("torch", "torchvision", "torchaudio"):
            if base_pkg in observed:
                cfile.write(f"{base_pkg}=={observed[base_pkg]}\n")
        constraint_path = pathlib.Path(cfile.name)
    try:
        command_runner(
            [sys.executable, "-m", "pip", "install", "-q", "--upgrade", "--constraint", str(constraint_path), *pinned_specs]
        )
    finally:
        constraint_path.unlink(missing_ok=True)

    command_runner(
        [
            sys.executable, "-m", "pip", "install", "-q", "--no-deps",
            # 当前 worker 立即导入，editable 安装写入的 .pth 要到下次启动才生效。
            str(repo_dir / "packages" / "ltx-core"),
            str(repo_dir / "packages" / "ltx-pipelines"),
        ]
    )

    importlib.invalidate_caches()
    observed_after, remaining = verify_installed_runtime_versions(
        repo_dir=repo_dir, version_getter=version_getter, git_head_getter=git_head_getter
    )
    if remaining:
        raise RuntimeDependencyMismatchError(
            "Pinned runtime dependency verification failed after install: " + "; ".join(remaining)
        )
    return observed_after


# --- Safetensors & Drive cache validation, versioning, quarantine, and recovery ---


def _read_safetensors_header(path: pathlib.Path, *, min_bytes: int = 16) -> tuple[dict[str, Any], int, int, bytes]:
    if not path.is_file():
        raise SafetensorsIntegrityError(f"Weight file missing: {path}")
    file_size = path.stat().st_size
    if file_size < max(16, min_bytes):
        raise SafetensorsIntegrityError(f"Weight file too small ({file_size} B < {max(16, min_bytes)} B): {path}")
    with path.open("rb") as fh:
        prefix = fh.read(8)
        if len(prefix) != 8:
            raise SafetensorsIntegrityError(f"Truncated safetensors header prefix: {path}")
        (header_len,) = struct.unpack("<Q", prefix)
        if header_len == 0 or header_len > 128 * 1024 * 1024 or 8 + header_len > file_size:
            raise SafetensorsIntegrityError(f"Invalid safetensors header length ({header_len} B / file {file_size} B): {path}")
        header_bytes = fh.read(header_len)
        if len(header_bytes) != header_len:
            raise SafetensorsIntegrityError(f"Incomplete safetensors header read: {path}")
    try:
        header = json.loads(header_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise SafetensorsIntegrityError(f"Corrupt safetensors JSON header in {path}: {exc}") from exc
    if not isinstance(header, dict):
        raise SafetensorsIntegrityError(f"Safetensors header root is not a JSON object: {path}")
    return header, file_size, header_len, header_bytes


def verify_safetensors_integrity(path: pathlib.Path, *, min_bytes: int = 16) -> dict[str, Any]:
    """Validate safetensors framing, JSON header, and exact tensor byte offsets."""
    header, file_size, header_len, header_bytes = _read_safetensors_header(path, min_bytes=min_bytes)
    data_bytes = file_size - (8 + header_len)
    tensor_count = 0
    max_end = 0
    for name, entry in header.items():
        if name == "__metadata__":
            if not isinstance(entry, dict):
                raise SafetensorsIntegrityError(f"Invalid __metadata__ in {path}")
            continue
        if not isinstance(entry, dict):
            raise SafetensorsIntegrityError(f"Malformed tensor entry {name!r} in {path}")
        offsets = entry.get("data_offsets")
        if (
            not isinstance(offsets, list)
            or len(offsets) != 2
            or not all(isinstance(v, int) for v in offsets)
            or offsets[0] < 0
            or offsets[1] < offsets[0]
        ):
            raise SafetensorsIntegrityError(f"Invalid data_offsets {offsets!r} for {name!r} in {path}")
        if offsets[1] > data_bytes:
            raise SafetensorsIntegrityError(
                f"Truncated payload for {name!r}: end {offsets[1]} > data size {data_bytes} ({path})"
            )
        max_end = max(max_end, offsets[1])
        tensor_count += 1
    if tensor_count == 0:
        raise SafetensorsIntegrityError(f"Safetensors file contains zero tensors: {path}")
    return {
        "size_bytes": file_size,
        "header_bytes": header_len,
        "tensor_count": tensor_count,
        "payload_max_end": max_end,
        "header_sha256": hashlib.sha256(header_bytes).hexdigest(),
    }


def verify_gemma4_text_encoder_assets(text_encoder_path: pathlib.Path) -> dict[str, Any]:
    """Verify embedded Gemma 4 config/tokenizer/HF assets required by LTX-2 v1.6.3 `GemmaAssets.load`."""
    try:
        header, _, _, _ = _read_safetensors_header(text_encoder_path)
    except SafetensorsIntegrityError as exc:
        raise MissingRequiredAssetError(f"Gemma 4 text encoder unreadable: {exc}") from exc

    metadata = header.get("__metadata__")
    if not isinstance(metadata, dict):
        raise MissingRequiredAssetError(f"Gemma 4 text encoder missing __metadata__: {text_encoder_path}")
    raw_cfg = metadata.get("gemma_config")
    if not isinstance(raw_cfg, str) or not raw_cfg.strip():
        raise MissingRequiredAssetError(f"Gemma 4 text encoder missing __metadata__.gemma_config: {text_encoder_path}")
    try:
        cfg = json.loads(raw_cfg)
    except ValueError as exc:
        raise MissingRequiredAssetError(f"Invalid gemma_config JSON in {text_encoder_path}: {exc}") from exc
    model_type = cfg.get("model_type") if isinstance(cfg, dict) else None
    if model_type not in GEMMA4_ALLOWED_MODEL_TYPES:
        raise MissingRequiredAssetError(
            f"Unsupported Gemma model_type={model_type!r} in {text_encoder_path}; expected {sorted(GEMMA4_ALLOWED_MODEL_TYPES)}"
        )
    if "tokenizer_json" not in header:
        raise MissingRequiredAssetError(f"Gemma 4 text encoder missing 'tokenizer_json' tensor: {text_encoder_path}")

    missing = [
        f"{k} (or sidecar {k.removeprefix('hf_asset__')})"
        for k in GEMMA4_EMBEDDED_ASSET_KEYS
        if not isinstance(header.get(k), dict)
        and k.removeprefix("hf_asset__") not in metadata
        and k not in metadata
        and not (text_encoder_path.parent / k.removeprefix("hf_asset__")).is_file()
    ]
    if missing:
        raise MissingRequiredAssetError(f"Gemma 4 missing required HF assets in {text_encoder_path}: {', '.join(missing)}")
    return {"model_type": model_type, "tokenizer_embedded": True}


def _assert_drive_mounted_if_needed(
    cache_dir: pathlib.Path,
    *,
    drive_mount_root: pathlib.Path = DRIVE_MOUNT_ROOT,
    proc_mounts_path: pathlib.Path = pathlib.Path("/proc/mounts"),
) -> None:
    if not is_drive_cache_path(cache_dir, drive_mount_root=drive_mount_root):
        return
    mydrive = drive_mount_root / "MyDrive"
    if not mydrive.is_dir():
        raise MissingRequiredAssetError(f"Drive cache requested ({cache_dir}) but {mydrive} is not mounted.")
    if proc_mounts_path.is_file() and str(drive_mount_root) not in proc_mounts_path.read_text(encoding="utf-8", errors="ignore"):
        raise MissingRequiredAssetError(f"Drive cache requested ({cache_dir}) but {drive_mount_root} is not mounted.")


def _quarantine_file(cache_dir: pathlib.Path, bad_path: pathlib.Path, reason: str) -> pathlib.Path:
    qdir = cache_dir / ".quarantine"
    qdir.mkdir(parents=True, exist_ok=True)
    ts = int(time.time())
    dest = qdir / f"{bad_path.name}.corrupt.{ts}"
    idx = 1
    while dest.exists():
        dest = qdir / f"{bad_path.name}.corrupt.{ts}.{idx}"
        idx += 1
    log(f"Quarantining {bad_path} -> {dest} ({reason})")
    os.replace(bad_path, dest)
    return dest


def _cleanup_staging_artifacts(cache_dir: pathlib.Path) -> list[str]:
    cleaned: list[str] = []
    if not cache_dir.is_dir():
        return cleaned
    staging_dir = cache_dir / ".staging"
    if staging_dir.is_dir():
        shutil.rmtree(staging_dir, ignore_errors=True)
        cleaned.append(".staging")
    for item in cache_dir.rglob("*"):
        if item.is_file() and ".quarantine" not in item.parts and (item.name.endswith(STAGING_SUFFIXES) or ".tmp." in item.name):
            item.unlink(missing_ok=True)
            cleaned.append(str(item.relative_to(cache_dir)))
    return cleaned


def _resolve_hf_revision(repo_id: str, revision: str, token: str | None) -> str:
    if SHA40_RE.match(revision):
        return revision.lower()
    import httpx
    from huggingface_hub import HfApi
    from huggingface_hub.errors import OfflineModeIsEnabled

    try:
        info = HfApi(token=token or None).repo_info(repo_id=repo_id, revision=revision)
    except (OfflineModeIsEnabled, httpx.NetworkError, httpx.TimeoutException) as exc:
        raise ConnectionError(f"Offline/network failure resolving {repo_id}@{revision}: {exc}") from exc
    sha = info.sha
    if not isinstance(sha, str) or not SHA40_RE.match(sha):
        raise MissingRequiredAssetError(f"Could not resolve {repo_id}@{revision} to a 40-char SHA (got {sha!r}).")
    return sha.lower()


def _download_hf_file(
    *, repo_id: str, filename: str, revision: str, local_dir: pathlib.Path, token: str | None
) -> pathlib.Path:
    from huggingface_hub import hf_hub_download

    target = local_dir / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = local_dir / ".staging"
    staging.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="dl_", dir=staging) as stage_dir:
        staged = pathlib.Path(
            hf_hub_download(repo_id=repo_id, filename=filename, revision=revision, local_dir=str(stage_dir), token=token or None)
        )
        verify_safetensors_integrity(staged)
        os.replace(staged, target)
        return target


def revision_cache_dir(cache_dir: pathlib.Path, resolved_revision: str) -> pathlib.Path:
    """Return the immutable revision-isolated subdirectory `<cache_dir>/revisions/<sha40>`."""
    return cache_dir / "revisions" / resolved_revision.lower()


def _sha256_file_streaming(path: pathlib.Path, chunk_size: int = 8 * 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            buf = fh.read(chunk_size)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


def _provenance_path(rev_dir: pathlib.Path, role: str) -> pathlib.Path:
    return rev_dir / PROVENANCE_DIR_NAME / f"{role}.json"


def _write_file_provenance(
    rev_dir: pathlib.Path,
    *,
    role: str,
    rel_path: str,
    resolved_revision: str,
    info: dict[str, Any],
    mtime_sec: int,
    source: str,
    content_sha256: str | None = None,
) -> None:
    payload: dict[str, Any] = {
        "schema_version": CACHE_MANIFEST_SCHEMA_VERSION,
        "repo_id": LTX25_REPO_ID,
        "resolved_revision": resolved_revision,
        "rel_path": rel_path,
        "size_bytes": info["size_bytes"],
        "header_sha256": info["header_sha256"],
        "mtime_sec": mtime_sec,
        "source": source,
        "recorded_at": utc_now_iso(),
    }
    if content_sha256:
        payload["content_sha256"] = content_sha256
    atomic_write_json(_provenance_path(rev_dir, role), payload)


def _load_trusted_provenance(
    rev_dir: pathlib.Path, *, role: str, rel_path: str, resolved_revision: str
) -> dict[str, Any] | None:
    ppath = _provenance_path(rev_dir, role)
    if not ppath.is_file():
        return None
    try:
        data = json.loads(ppath.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return None
    if not isinstance(data, dict):
        return None
    if (
        data.get("schema_version") != CACHE_MANIFEST_SCHEMA_VERSION
        or data.get("repo_id") != LTX25_REPO_ID
        or data.get("resolved_revision") != resolved_revision
        or data.get("rel_path") != rel_path
        or not isinstance(data.get("size_bytes"), int)
        or not isinstance(data.get("header_sha256"), str)
        or not isinstance(data.get("mtime_sec"), int)
    ):
        return None
    return data


def _read_legacy_revision_pointer(cache_dir: pathlib.Path, requested_revision: str) -> str | None:
    idx_path = cache_dir / LEGACY_REVISIONS_INDEX_NAME
    if not idx_path.is_file():
        return None
    try:
        data = json.loads(idx_path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return None
    if not isinstance(data, dict):
        return None
    sha = str(data.get(requested_revision) or "")
    return sha.lower() if SHA40_RE.match(sha) else None


def _write_legacy_revision_pointer(cache_dir: pathlib.Path, requested_revision: str, resolved_revision: str) -> None:
    idx_path = cache_dir / LEGACY_REVISIONS_INDEX_NAME
    data: dict[str, Any] = {}
    if idx_path.is_file():
        try:
            loaded = json.loads(idx_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except (ValueError, OSError):
            data = {}
    data[requested_revision] = resolved_revision
    atomic_write_json(idx_path, data)


def verify_or_download_ltx25_weights(
    cache_dir: pathlib.Path,
    *,
    vae_variant: str = "conv",
    model_revision: str = DEFAULT_MODEL_REVISION,
    hf_token: str | None = None,
    downloader: Callable[..., pathlib.Path] | None = None,
    revision_resolver: Callable[[str, str, str | None], str] | None = None,
    expected_digests: dict[str, dict[str, Any]] | None = None,
    drive_mount_root: pathlib.Path = DRIVE_MOUNT_ROOT,
    proc_mounts_path: pathlib.Path = pathlib.Path("/proc/mounts"),
) -> tuple[dict[str, pathlib.Path], dict[str, Any]]:
    """Validate revision-isolated Drive/local cache with strict provenance; never adopt ambiguous files."""
    _assert_drive_mounted_if_needed(cache_dir, drive_mount_root=drive_mount_root, proc_mounts_path=proc_mounts_path)
    cache_dir.mkdir(parents=True, exist_ok=True)

    requested_revision = normalize_model_revision(model_revision)
    req_files = required_ltx25_files(vae_variant)

    resolver = revision_resolver or _resolve_hf_revision
    if SHA40_RE.match(requested_revision):
        resolved_revision = requested_revision.lower()
    else:
        # 显式旧 revision（如 "main"）：优先在线解析 40 位 SHA；仅在明确断网/离线传输异常且存在可信缓存清单时复用。
        try:
            resolved_revision = resolver(LTX25_REPO_ID, requested_revision, hf_token)
        except (ConnectionError, TimeoutError, socket.gaierror) as exc:
            cached_sha = _read_legacy_revision_pointer(cache_dir, requested_revision)
            if cached_sha and (revision_cache_dir(cache_dir, cached_sha) / CACHE_MANIFEST_NAME).is_file():
                resolved_revision = cached_sha
            else:
                raise MissingRequiredAssetError(
                    f"Offline/network failure resolving model_revision={requested_revision!r} for {LTX25_REPO_ID} "
                    f"with no verified cached manifest: {exc}"
                ) from exc

    rev_dir = revision_cache_dir(cache_dir, resolved_revision)
    rev_dir.mkdir(parents=True, exist_ok=True)
    cleaned_staging = _cleanup_staging_artifacts(rev_dir)

    manifest_path = rev_dir / CACHE_MANIFEST_NAME
    manifest: dict[str, Any] = {}
    manifest_valid = False
    manifest_rebuilt = False

    if manifest_path.is_file():
        try:
            parsed = json.loads(manifest_path.read_text(encoding="utf-8"))
            if not isinstance(parsed, dict):
                raise ValueError("manifest root must be JSON object")
            if (
                parsed.get("schema_version") == CACHE_MANIFEST_SCHEMA_VERSION
                and parsed.get("repo_id") == LTX25_REPO_ID
                and parsed.get("resolved_revision") == resolved_revision
                and isinstance(parsed.get("files"), dict)
            ):
                manifest = parsed
                manifest_valid = True
            else:
                _quarantine_file(rev_dir, manifest_path, "manifest revision/schema mismatch")
                manifest_rebuilt = True
        except (ValueError, OSError) as exc:
            _quarantine_file(rev_dir, manifest_path, f"corrupt manifest: {exc}")
            manifest_rebuilt = True

    manifest_files: dict[str, Any] = manifest.get("files", {}) if manifest_valid else {}
    # 可信摘要映射：调用方显式传入优先，否则对内置已验证 SHA 使用官方 HF LFS 摘要
    digest_map = expected_digests if expected_digests is not None else LTX25_VERIFIED_FILE_DIGESTS.get(resolved_revision, {})
    enforce_download_digest = expected_digests is not None or downloader is None
    dl_fn = downloader or _download_hf_file

    resolved_paths: dict[str, pathlib.Path] = {}
    reused_count = 0
    downloaded_count = 0
    provenance_recovered_count = 0
    digest_verified_count = 0
    legacy_migrated_count = 0
    full_sha256_scans = 0
    quarantined: list[str] = []
    new_manifest_files: dict[str, dict[str, Any]] = {}
    missing: list[tuple[str, str]] = []

    for role, rel_path in req_files.items():
        dest = rev_dir / rel_path
        expected = digest_map.get(rel_path) if isinstance(digest_map, dict) else None
        verified_info: dict[str, Any] | None = None
        verified_mtime_sec = 0
        verified_sha256: str | None = None
        verified_source = ""

        # 1) 热路径：有效 revision 清单命中 -> 仅做 <5ms safetensors 头校验 + size/header_sha256 核对（零 64 GiB 扫描）
        if manifest_valid and dest.is_file():
            entry = manifest_files.get(rel_path)
            if isinstance(entry, dict) and isinstance(entry.get("size_bytes"), int) and isinstance(entry.get("header_sha256"), str):
                try:
                    info = verify_safetensors_integrity(dest)
                    size_ok = info["size_bytes"] == entry["size_bytes"]
                    hdr_ok = info["header_sha256"] == entry["header_sha256"]
                    exp_ok = not (enforce_download_digest and expected and info["size_bytes"] != expected.get("size_bytes"))
                    if size_ok and hdr_ok and exp_ok:
                        verified_info = info
                        verified_mtime_sec = int(dest.stat().st_mtime)
                        verified_sha256 = entry.get("content_sha256")
                        verified_source = "manifest_warm"
                except SafetensorsIntegrityError as exc:
                    qpath = _quarantine_file(rev_dir, dest, str(exc))
                    quarantined.append(str(qpath.relative_to(cache_dir)))
                    _provenance_path(rev_dir, role).unlink(missing_ok=True)

        # 2) 缺/损清单或中断恢复：必须命中可信每文件 .provenance 或精确加密 SHA256，有歧义即隔离重下
        if verified_info is None and dest.is_file():
            prov = _load_trusted_provenance(rev_dir, role=role, rel_path=rel_path, resolved_revision=resolved_revision)
            if prov is not None:
                try:
                    info = verify_safetensors_integrity(dest)
                    mtime_sec = int(dest.stat().st_mtime)
                    if (
                        info["size_bytes"] == prov["size_bytes"]
                        and info["header_sha256"] == prov["header_sha256"]
                        and mtime_sec == prov["mtime_sec"]
                        and not (enforce_download_digest and expected and info["size_bytes"] != expected.get("size_bytes"))
                    ):
                        verified_info = info
                        verified_mtime_sec = mtime_sec
                        verified_sha256 = prov.get("content_sha256")
                        verified_source = "provenance_recovered"
                        provenance_recovered_count += 1
                except SafetensorsIntegrityError:
                    pass

            if verified_info is None and expected and isinstance(expected.get("sha256"), str):
                try:
                    if dest.stat().st_size == expected.get("size_bytes"):
                        info = verify_safetensors_integrity(dest)
                        full_sha256_scans += 1
                        actual_sha = _sha256_file_streaming(dest)
                        if actual_sha == expected["sha256"].lower():
                            verified_info = info
                            verified_mtime_sec = int(dest.stat().st_mtime)
                            verified_sha256 = actual_sha
                            verified_source = "digest_verified"
                            digest_verified_count += 1
                            _write_file_provenance(
                                rev_dir,
                                role=role,
                                rel_path=rel_path,
                                resolved_revision=resolved_revision,
                                info=info,
                                mtime_sec=verified_mtime_sec,
                                source=verified_source,
                                content_sha256=actual_sha,
                            )
                except SafetensorsIntegrityError:
                    pass

            if verified_info is None:
                qpath = _quarantine_file(
                    rev_dir, dest, f"ambiguous provenance for revision {resolved_revision[:12]}"
                )
                quarantined.append(str(qpath.relative_to(cache_dir)))
                _provenance_path(rev_dir, role).unlink(missing_ok=True)

        # 3) 旧平铺缓存一次性加密摘要迁移：仅当字节数与 SHA256 与目标 revision 严格一致时迁入，否则保持不动并重下
        if verified_info is None and not dest.is_file() and expected and isinstance(expected.get("sha256"), str):
            legacy_src = cache_dir / rel_path
            if legacy_src.is_file() and legacy_src.stat().st_size == expected.get("size_bytes"):
                try:
                    info = verify_safetensors_integrity(legacy_src)
                    full_sha256_scans += 1
                    actual_sha = _sha256_file_streaming(legacy_src)
                    if actual_sha == expected["sha256"].lower():
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        os.replace(legacy_src, dest)
                        verified_info = info
                        verified_mtime_sec = int(dest.stat().st_mtime)
                        verified_sha256 = actual_sha
                        verified_source = "legacy_digest_migrated"
                        legacy_migrated_count += 1
                        _write_file_provenance(
                            rev_dir,
                            role=role,
                            rel_path=rel_path,
                            resolved_revision=resolved_revision,
                            info=info,
                            mtime_sec=verified_mtime_sec,
                            source=verified_source,
                            content_sha256=actual_sha,
                        )
                except SafetensorsIntegrityError:
                    pass

        if verified_info is not None:
            reused_count += 1
            new_manifest_files[rel_path] = {
                **verified_info,
                "mtime_sec": verified_mtime_sec,
                "source": verified_source,
                **({"content_sha256": verified_sha256} if verified_sha256 else {}),
            }
            resolved_paths[role] = dest
            continue

        # 4) 无可信缓存：原子下载至当前 revision 隔离目录并立写单文件可信元数据
        if downloader is None and not hf_token:
            raise MissingRequiredAssetError(
                f"Required weight missing/unverified ({rel_path} @ {resolved_revision}) and HF_TOKEN is not set."
            )
        missing.append((role, rel_path))

    def fetch(item: tuple[str, str]) -> tuple[pathlib.Path, dict[str, Any]]:
        role, rel_path = item
        expected = digest_map.get(rel_path) if isinstance(digest_map, dict) else None
        downloaded = pathlib.Path(
            dl_fn(
                repo_id=LTX25_REPO_ID,
                filename=rel_path,
                revision=resolved_revision,
                local_dir=rev_dir,
                token=hf_token,
            )
        )
        info = verify_safetensors_integrity(downloaded)
        dl_sha256: str | None = None
        if enforce_download_digest and expected:
            if expected.get("size_bytes") is not None and info["size_bytes"] != expected["size_bytes"]:
                _quarantine_file(rev_dir, downloaded, "downloaded size mismatch vs pinned revision")
                raise SafetensorsIntegrityError(
                    f"Downloaded {rel_path} size {info['size_bytes']} != expected {expected['size_bytes']}"
                )
            if expected_digests is not None and isinstance(expected.get("sha256"), str):
                dl_sha256 = _sha256_file_streaming(downloaded)
                if dl_sha256 != expected["sha256"].lower():
                    _quarantine_file(rev_dir, downloaded, "downloaded sha256 mismatch vs pinned revision")
                    raise SafetensorsIntegrityError(
                        f"Downloaded {rel_path} sha256 {dl_sha256} != expected {expected['sha256']}"
                    )

        mtime_sec = int(downloaded.stat().st_mtime)
        _write_file_provenance(
            rev_dir,
            role=role,
            rel_path=rel_path,
            resolved_revision=resolved_revision,
            info=info,
            mtime_sec=mtime_sec,
            source="hf_download",
            content_sha256=dl_sha256,
        )
        return downloaded, {
            **info,
            "mtime_sec": mtime_sec,
            "source": "hf_download",
            **({"content_sha256": dl_sha256} if dl_sha256 else {}),
        }

    # 两个大权重同时拉取。每份独立校验、隔离暂存，全部成功后才发布整份清单。
    if missing:
        with ThreadPoolExecutor(max_workers=2) as pool:
            for (role, rel_path), (downloaded, record) in zip(missing, pool.map(fetch, missing)):
                new_manifest_files[rel_path] = record
                resolved_paths[role] = downloaded
                downloaded_count += 1
                full_sha256_scans += int("content_sha256" in record)

    merged_manifest_files = {**manifest_files, **new_manifest_files} if manifest_valid else new_manifest_files
    atomic_write_json(
        manifest_path,
        {
            "schema_version": CACHE_MANIFEST_SCHEMA_VERSION,
            "repo_id": LTX25_REPO_ID,
            "requested_revision": requested_revision,
            "resolved_revision": resolved_revision,
            "vae_variant": vae_variant,
            "updated_at": utc_now_iso(),
            "files": merged_manifest_files,
        },
    )
    if requested_revision != resolved_revision:
        _write_legacy_revision_pointer(cache_dir, requested_revision, resolved_revision)

    is_drive = is_drive_cache_path(cache_dir, drive_mount_root=drive_mount_root)
    all_reused = downloaded_count == 0 and reused_count == len(req_files)
    if is_drive:
        # 仅当全部所需权重均从持久 Drive 缓存复用且零下载时标 drive_cache；任一冷拉/重下均标 drive_download。
        cache_source = "drive_cache" if all_reused else "drive_download"
    else:
        cache_source = "ephemeral_warm" if all_reused else "ephemeral_download"

    report = {
        "cache_dir": str(cache_dir),
        "revision_cache_dir": str(rev_dir),
        "is_drive_cache": is_drive,
        "cache_source": cache_source,
        "requested_revision": requested_revision,
        "resolved_revision": resolved_revision,
        "manifest_rebuilt": manifest_rebuilt,
        "required_count": len(req_files),
        "reused_count": reused_count,
        "downloaded_count": downloaded_count,
        "provenance_recovered_count": provenance_recovered_count,
        "digest_verified_count": digest_verified_count,
        "legacy_migrated_count": legacy_migrated_count,
        "full_sha256_scans": full_sha256_scans,
        "quarantined_files": quarantined,
        "cleaned_staging_files": cleaned_staging,
        "total_bytes": sum(int(v["size_bytes"]) for v in new_manifest_files.values()),
    }
    return resolved_paths, report


# --- Hardware probe, official offload/retention selection, and public-API hit counter ---


def detect_host_ram_gib() -> tuple[float, float]:
    meminfo = pathlib.Path("/proc/meminfo")
    if meminfo.is_file():
        total_kb = avail_kb = 0
        for line in meminfo.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("MemTotal:"):
                total_kb = int(line.split()[1])
            elif line.startswith("MemAvailable:"):
                avail_kb = int(line.split()[1])
        if total_kb > 0:
            return round(total_kb / (1024.0**2), 2), round(avail_kb / (1024.0**2), 2)
    try:
        total = round((os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")) / (1024.0**3), 2)
        return total, round(total * 0.75, 2)
    except (ValueError, OSError, AttributeError):
        return 0.0, 0.0


def detect_runtime_hardware(torch_mod: Any | None = None) -> dict[str, Any]:
    total_ram, avail_ram = detect_host_ram_gib()
    hw: dict[str, Any] = {
        "cuda_available": False,
        "gpu_name": "CPU",
        "vram_gb": 0.0,
        "sm_capability": None,
        "host_ram_total_gib": total_ram,
        "host_ram_available_gib": avail_ram,
    }
    if torch_mod is None:
        try:
            import torch as torch_mod  # type: ignore[no-redef]
        except ImportError:
            return hw
    if torch_mod.cuda.is_available():
        props = torch_mod.cuda.get_device_properties(0)
        hw.update(
            {
                "cuda_available": True,
                "gpu_name": str(props.name),
                # 保留历史字段名 vram_gb，实际按 1024**3 换算为二进制 GiB（对应上层 usage.colab.vramGiB）。
                "vram_gb": round(float(props.total_memory) / (1024.0**3), 2),
                "sm_capability": f"{props.major}.{props.minor}",
            }
        )
    return hw


def require_cuda_hardware(
    torch_mod: Any | None = None,
    *,
    hardware_detector: Callable[[Any], dict[str, Any]] = detect_runtime_hardware,
) -> dict[str, Any]:
    """Fail fast when no CUDA GPU is available so we never download ~70 GiB or fall back to CPU."""
    if torch_mod is not None and not torch_mod.cuda.is_available():
        raise CudaUnavailableError(
            "CUDA GPU is required for Colab LTX-2.5 generation (torch.cuda.is_available() is False); "
            "refusing weight download and CPU fallback."
        )
    hw = hardware_detector(torch_mod)
    if not hw.get("cuda_available"):
        raise CudaUnavailableError(
            "CUDA GPU is required for Colab LTX-2.5 generation (no active CUDA device detected); "
            "refusing weight download and CPU fallback."
        )
    return hw


def _parse_quality_settings(cfg: dict[str, Any]) -> tuple[str, str, str]:
    """显式解析并校验质量字段：仅 `None`/缺省采用历史默认值，空串/非法类型/非法枚举立即失败。"""
    raw_vae = cfg.get("vae_variant")
    if raw_vae is None:
        vae_variant = "conv"
    elif isinstance(raw_vae, str) and raw_vae in LTX25_VIDEO_VAE_BY_VARIANT:
        vae_variant = raw_vae
    else:
        raise ValueError(f"Unsupported vae_variant={raw_vae!r}; expected 'conv' or 'diff'.")

    raw_quant = cfg.get("quantization")
    if raw_quant is None:
        quantization = "fp8-cast"
    elif raw_quant == "fp8-scaled-mm":
        raise ValueError(
            "quantization='fp8-scaled-mm' requires pre-quantized F8_E4M3 weights with .weight_scale tensors; "
            "Lightricks/LTX-2.5 BF16 checkpoints require 'fp8-cast' or 'none'."
        )
    elif isinstance(raw_quant, str) and raw_quant in ("fp8-cast", "none"):
        quantization = raw_quant
    else:
        raise ValueError(f"Unsupported quantization={raw_quant!r}; expected 'fp8-cast' or 'none'.")

    raw_offload = cfg.get("offload")
    if raw_offload is None:
        offload = "auto"
    elif isinstance(raw_offload, str) and raw_offload in ("auto", "none", "cpu", "disk"):
        offload = raw_offload
    else:
        raise ValueError(f"Unsupported offload={raw_offload!r}; expected auto/none/cpu/disk.")

    return vae_variant, quantization, offload


def validate_generation_request(cfg: dict[str, Any]) -> None:
    backend = str(cfg.get("backend") or "ltx-pipelines")
    if backend != "ltx-pipelines":
        raise ValueError(f"Unsupported backend={backend!r}; only official LTX-2 {LTX2_CODE_VERSION} 'ltx-pipelines' is supported.")
    _parse_quality_settings(cfg)
    if bool(cfg.get("enhance_prompt")) and not cfg.get("prompt_enhancer_gemma_root"):
        raise ValueError("enhance_prompt=True on LTX-2.5 (Gemma 4) requires prompt_enhancer_gemma_root in LTX-2 v1.6.3.")


def resolve_runtime_strategy(
    *, requested_offload: str, quantization: str, hardware: dict[str, Any], warm_reuse: bool
) -> dict[str, Any]:
    """Select official `OffloadMode` and official `RetentionPolicy` from observed VRAM & host RAM."""
    vram_gb = float(hardware.get("vram_gb") or 0.0)
    avail_ram = float(hardware.get("host_ram_available_gib") or 0.0)

    if requested_offload in ("none", "cpu", "disk"):
        effective_offload, offload_reason = requested_offload, "explicit_config"
    elif vram_gb >= (38.0 if quantization == "fp8-cast" else 52.0):
        effective_offload, offload_reason = "none", f"vram_{vram_gb:.1f}gb_fits_single_model"
    elif avail_ram >= 36.0:
        effective_offload, offload_reason = "cpu", f"vram_{vram_gb:.1f}gb_uses_official_cpu_streaming"
    else:
        effective_offload, offload_reason = "disk", f"low_ram_{avail_ram:.1f}gib_uses_official_disk_streaming"

    ram_needed = RETENTION_RAM_THRESHOLD_GIB[quantization]
    if warm_reuse and effective_offload != "disk" and avail_ram >= ram_needed:
        retention_mode, retention_reason = "cpu_pinned_active", f"avail_ram_{avail_ram:.1f}gib>=threshold_{ram_needed:.0f}gib"
    else:
        retention_mode = "none"
        if not warm_reuse:
            retention_reason = "single_shot_mode"
        elif effective_offload == "disk":
            retention_reason = "disk_offload_disables_ram_retention"
        else:
            retention_reason = f"avail_ram_{avail_ram:.1f}gib<threshold_{ram_needed:.0f}gib"

    return {
        "effective_offload": effective_offload,
        "offload_reason": offload_reason,
        "retention_mode": retention_mode,
        "retention_reason": retention_reason,
    }


class ShotTransformerPolicy:
    """只保留本镜两阶段复用的主权重，给文本编码器和解码器留出内存。"""

    def __init__(self, transformer: pathlib.Path, placement: Any, discard: Any) -> None:
        self.transformer = transformer.resolve()
        self.active = placement
        self.discard = discard

    def placement(self, spec: Any) -> Any:
        clean = getattr(spec, "clean", None)
        if clean is not None and clean.load_mapping.paths == (self.transformer,):
            return self.active
        return self.discard.placement(spec)


def make_counting_registry(registry_cls: type[Any], placement_policy: Any) -> Any:
    """Tiny `ModelRegistry` subclass recording reuse evidence solely via public methods."""

    class CountingModelRegistry(registry_cls):  # type: ignore[valid-type,misc]
        def __init__(self) -> None:
            super().__init__(cache_models=True, cache_metadata=True, placement_policy=placement_policy)
            self._shot_index = 0
            # 仅通过公开 retain_state / adopt_entry / pop_state / clear 追踪状态诞生镜次，不读取私有 _states
            self._entry_born_shot: dict[int, int] = {}
            self._cross_hits = self._within_hits = self._misses = self._shell_hits = self._retained_now = 0
            self._cross_hit_keys: set[Any] = set()

        def begin_shot(self) -> int:
            self._shot_index += 1
            self._cross_hits = self._within_hits = self._misses = self._shell_hits = self._retained_now = 0
            self._cross_hit_keys = set()
            return self._shot_index

        def get_state(self, key: Any) -> Any:
            entry = super().get_state(key)
            if entry is None:
                self._misses += 1
            else:
                born = self._entry_born_shot.get(id(entry), 0)
                if 0 < born < self._shot_index:
                    self._cross_hits += 1
                    self._cross_hit_keys.add(key)
                else:
                    self._within_hits += 1
            return entry

        def retain_state(self, spec: Any, tensors: Any, placement: Any) -> Any:
            entry = super().retain_state(spec, tensors, placement)
            if entry is not None and id(entry) not in self._entry_born_shot:
                self._entry_born_shot[id(entry)] = self._shot_index
                self._retained_now += 1
            return entry

        def adopt_entry(self, entry: Any) -> Any:
            retained = super().adopt_entry(entry)
            if retained is not None and id(retained) not in self._entry_born_shot:
                self._entry_born_shot[id(retained)] = self._shot_index
                self._retained_now += 1
            return retained

        def pop_state(self, key: Any) -> Any:
            removed = super().pop_state(key)
            if removed is not None:
                self._entry_born_shot.pop(id(removed), None)
            return removed

        def clear(self) -> None:
            self._entry_born_shot.clear()
            super().clear()

        def get_shell(self, key: Any) -> Any:
            shell = super().get_shell(key)
            if shell is not None:
                self._shell_hits += 1
            return shell

        def shot_evidence(self) -> dict[str, Any]:
            return {
                "shot_index": self._shot_index,
                "cross_shot_state_hits": self._cross_hits,
                "cross_shot_unique_units": len(self._cross_hit_keys),
                "within_shot_state_hits": self._within_hits,
                "state_misses": self._misses,
                "shell_hits": self._shell_hits,
                "states_retained_this_shot": self._retained_now,
                "retained_entries_count": len(self._entry_born_shot),
                "proved_memory_reuse": self._shot_index > 1 and self._cross_hits > 0,
            }

    return CountingModelRegistry()


def enable_pre_ampere_shim_if_needed(
    *,
    torch_mod: Any | None = None,
    attn_module: Any | None = None,
    sdpa_kernel_fn: Any | None = None,
    sdp_backend_cls: Any | None = None,
) -> bool:
    """Restore narrow baseline pre-Ampere (SM < 8.0, e.g. T4) scaled-FP16 linear + CUTLASS SDPA shim.

    Strict capability gate: Ampere+ GPUs (L4 SM 8.9, A100 SM 8.0, H100 SM 9.0) return False untouched.
    """
    if torch_mod is None:
        import torch as torch_mod  # type: ignore[no-redef]
    if not (torch_mod.cuda.is_available() and torch_mod.cuda.get_device_capability(0) < (8, 0)):
        return False

    F = torch_mod.nn.functional
    if not getattr(F.linear, "_ltx25_pre_ampere_patched", False):
        log("Pre-Ampere GPU detected (SM < 8.0); enabling scaled-FP16 Tensor Core linear + CUTLASS SDPA shim")
        _orig_linear = F.linear

        def _scaled_fp16_linear(inp: Any, weight: Any, bias: Any = None) -> Any:
            if inp.is_cuda and inp.dtype == torch_mod.bfloat16 and weight.dtype == torch_mod.bfloat16:
                x_s = (inp.detach().abs().amax() / 1024.0).clamp(min=1.0)
                w_s = (weight.detach().abs().amax() / 1024.0).clamp(min=1.0)
                out = _orig_linear((inp / x_s).to(torch_mod.float16), (weight / w_s).to(torch_mod.float16), None)
                res = out.to(torch_mod.bfloat16) * (x_s * w_s).to(torch_mod.bfloat16)
                return res + bias if bias is not None else res
            return _orig_linear(inp, weight, bias)

        _scaled_fp16_linear._ltx25_pre_ampere_patched = True  # type: ignore[attr-defined]
        F.linear = _scaled_fp16_linear

    if attn_module is None:
        from ltx_core.model.transformer import attention as attn_module  # type: ignore[no-redef]
    if sdpa_kernel_fn is None or sdp_backend_cls is None:
        from torch.nn.attention import SDPBackend as _SDPBackend, sdpa_kernel as _sdpa_kernel

        sdpa_kernel_fn = sdpa_kernel_fn or _sdpa_kernel
        sdp_backend_cls = sdp_backend_cls or _SDPBackend

    if not getattr(attn_module.PytorchAttention.__call__, "_ltx25_pre_ampere_patched", False):
        _orig_attn_call = attn_module.PytorchAttention.__call__

        def _fp16_cutlass_sdpa(self: Any, q: Any, k: Any, v: Any, heads: int, mask: Any = None) -> Any:
            if q.is_cuda and q.dtype == torch_mod.bfloat16:
                b, _, dim_head = q.shape
                dim_head //= heads
                qh, kh, vh = (t.view(b, -1, heads, dim_head).transpose(1, 2) for t in (q, k, v))
                if mask is not None:
                    if mask.ndim == 2:
                        mask = mask.unsqueeze(0)
                    if mask.ndim == 3:
                        mask = mask.unsqueeze(1)
                    if mask.is_floating_point():
                        mask = mask.clamp(-65504.0, 65504.0).to(torch_mod.float16)
                v_s = (vh.detach().abs().amax(dim=(-2, -1), keepdim=True) / 1024.0).clamp(min=1.0)
                qh16 = qh.clamp(-65504.0, 65504.0).to(torch_mod.float16)
                kh16 = kh.clamp(-65504.0, 65504.0).to(torch_mod.float16)
                vh16 = (vh / v_s).to(torch_mod.float16)
                with sdpa_kernel_fn([sdp_backend_cls.EFFICIENT_ATTENTION, sdp_backend_cls.MATH], set_priority=True):
                    out16 = F.scaled_dot_product_attention(
                        qh16, kh16, vh16, attn_mask=mask, dropout_p=0.0, is_causal=False
                    )
                return (out16.to(q.dtype) * v_s.to(q.dtype)).transpose(1, 2).reshape(b, -1, heads * dim_head)
            return _orig_attn_call(self, q, k, v, heads, mask=mask)

        _fp16_cutlass_sdpa._ltx25_pre_ampere_patched = True  # type: ignore[attr-defined]
        attn_module.PytorchAttention.__call__ = _fp16_cutlass_sdpa

    return True


def _load_upstream_runtime() -> dict[str, Any]:
    """Import official Lightricks/LTX-2 v1.6.3 public runtime APIs explicitly."""
    import torch
    from torch.nn.attention import SDPBackend, sdpa_kernel
    from ltx_core.allocator_trim_strategy import AllocatorTrimStrategy
    from ltx_core.loader.placement import NO_RETENTION_POLICY, Placement, RetentionPolicy
    from ltx_core.loader.registry import ModelRegistry
    from ltx_core.model.transformer import attention as attention_module
    from ltx_core.model.video_vae import AUTO_TILING
    from ltx_core.model.video_vae.transformer import DiffVAEMode
    from ltx_pipelines.distilled import DistilledPipeline
    from ltx_pipelines.utils.media_io.encode import encode_media_segments
    from ltx_pipelines.utils.model_paths import ModelPaths
    from ltx_pipelines.utils.quantization_factory import QuantizationKind
    from ltx_pipelines.utils.types import ImageConditioningInput, OffloadMode

    return {
        "torch": torch,
        "SDPBackend": SDPBackend,
        "sdpa_kernel": sdpa_kernel,
        "attention_module": attention_module,
        "AllocatorTrimStrategy": AllocatorTrimStrategy,
        "NO_RETENTION_POLICY": NO_RETENTION_POLICY,
        "Placement": Placement,
        "RetentionPolicy": RetentionPolicy,
        "ModelRegistry": ModelRegistry,
        "AUTO_TILING": AUTO_TILING,
        "DiffVAEMode": DiffVAEMode,
        "DistilledPipeline": DistilledPipeline,
        "encode_media_segments": encode_media_segments,
        "ModelPaths": ModelPaths,
        "QuantizationKind": QuantizationKind,
        "ImageConditioningInput": ImageConditioningInput,
        "OffloadMode": OffloadMode,
    }


def _timed_segment_stream(
    segments: Any,
    *,
    mute_audio: bool,
    stats: dict[str, Any],
    on_first_segment: Callable[[], None] | None = None,
) -> Any:
    """Separate upstream segment generation time from PyAV encoding and drop audio when muted."""
    iterator = iter(segments)
    while True:
        t0 = time.monotonic()
        try:
            seg = next(iterator)
        except StopIteration:
            break
        stats["gen_ms"] += (time.monotonic() - t0) * 1000.0
        if stats["segments_yielded"] == 0 and on_first_segment is not None:
            on_first_segment()
        stats["segments_yielded"] += 1
        if mute_audio and seg.audio is not None:
            yield dataclasses.replace(seg, audio=None)
        else:
            yield seg


# --- Media finalization & verification ---


def finalize_dimensions(
    raw_mp4: pathlib.Path,
    final_mp4: pathlib.Path,
    *,
    target_w: int,
    target_h: int,
    exact_crop: bool,
    mute_audio: bool,
    strip_audio_via_ffmpeg: bool = False,
) -> int:
    """Atomically finalize MP4 (exact 16:9 crop/scale or copy) and return elapsed ms."""
    t0 = time.monotonic()
    final_mp4.parent.mkdir(parents=True, exist_ok=True)
    part_mp4 = final_mp4.with_suffix(".part.mp4")

    if exact_crop:
        vf = f"scale={target_w}:{target_h}:force_original_aspect_ratio=increase,crop={target_w}:{target_h}"
        cmd = [
            "ffmpeg", "-y", "-v", "error", "-i", str(raw_mp4),
            "-vf", vf, "-c:v", "libx264", "-preset", "fast", "-crf", "18",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            *(["-an"] if mute_audio else ["-c:a", "copy"]),
            str(part_mp4),
        ]
        subprocess.run(cmd, check=True)
    elif mute_audio and strip_audio_via_ffmpeg:
        cmd = [
            "ffmpeg", "-y", "-v", "error", "-i", str(raw_mp4),
            "-c:v", "copy", "-an", "-movflags", "+faststart", str(part_mp4),
        ]
        subprocess.run(cmd, check=True)
    else:
        shutil.copyfile(raw_mp4, part_mp4)

    os.replace(part_mp4, final_mp4)
    return int(round((time.monotonic() - t0) * 1000.0))


def verify_mp4_output(
    mp4_path: pathlib.Path,
    *,
    expected_mute_audio: bool,
    expected_width: int | None = None,
    expected_height: int | None = None,
) -> dict[str, Any]:
    """Verify ISO BMFF `ftyp` header and ffprobe video/audio stream invariants."""
    if not mp4_path.is_file():
        raise RuntimeError(f"Output MP4 missing: {mp4_path}")
    size_bytes = mp4_path.stat().st_size
    if size_bytes < 1024:
        raise RuntimeError(f"Output MP4 unexpectedly small ({size_bytes} B): {mp4_path}")
    with mp4_path.open("rb") as fh:
        if b"ftyp" not in fh.read(32):
            raise RuntimeError(f"Output file is not a valid MP4 (missing ftyp): {mp4_path}")

    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(mp4_path)],
        capture_output=True, text=True, check=True,
    )
    probe = json.loads(proc.stdout)
    streams = probe.get("streams") or []
    vstreams = [s for s in streams if s.get("codec_type") == "video"]
    astreams = [s for s in streams if s.get("codec_type") == "audio"]
    if not vstreams:
        raise RuntimeError(f"Output MP4 contains no video stream: {mp4_path}")
    v0 = vstreams[0]
    width, height = int(v0.get("width") or 0), int(v0.get("height") or 0)
    fmt_dur = float((probe.get("format") or {}).get("duration") or v0.get("duration") or 0.0)
    if width <= 0 or height <= 0 or fmt_dur <= 0.0:
        raise RuntimeError(f"Invalid MP4 stream metadata ({width}x{height}, duration={fmt_dur}s): {mp4_path}")
    if expected_width is not None and width != expected_width:
        raise RuntimeError(f"Output MP4 width {width} != expected {expected_width}: {mp4_path}")
    if expected_height is not None and height != expected_height:
        raise RuntimeError(f"Output MP4 height {height} != expected {expected_height}: {mp4_path}")
    if expected_mute_audio and astreams:
        raise RuntimeError(f"mute_audio=True requested but output MP4 contains audio stream: {mp4_path}")

    return {
        "size_bytes": size_bytes,
        "width": width,
        "height": height,
        "duration_sec": round(fmt_dur, 3),
        "video_codec": str(v0.get("codec_name") or ""),
        "audio_codec": str(astreams[0].get("codec_name") or "") if astreams else None,
        "has_audio": bool(astreams),
    }


# --- Official LTX-2.5 Pipeline Session ---


class Ltx25PipelineSession:
    """Holds one official `DistilledPipeline` + `CountingModelRegistry` across shots in one process."""

    def __init__(
        self,
        *,
        warm_reuse: bool,
        runtime_loader: Callable[[], dict[str, Any]] = _load_upstream_runtime,
        env_installer: Callable[..., dict[str, str]] = ensure_ltx_pipelines_installed,
        weight_verifier: Callable[..., tuple[dict[str, pathlib.Path], dict[str, Any]]] = verify_or_download_ltx25_weights,
        hardware_detector: Callable[[Any], dict[str, Any]] = detect_runtime_hardware,
    ) -> None:
        self.warm_reuse = warm_reuse
        self._runtime_loader = runtime_loader
        self._env_installer = env_installer
        self._weight_verifier = weight_verifier
        self._hardware_detector = hardware_detector

        self._env_ready = False
        self._dependency_versions: dict[str, str] = {}
        self._rt: dict[str, Any] | None = None
        self._hardware: dict[str, Any] | None = None
        self._bound_key: tuple[str, str, str, str, str, str] | None = None
        self._weight_report: dict[str, Any] | None = None
        self._strategy: dict[str, Any] | None = None
        self._registry: Any = None
        self._pipeline: Any = None
        self._pre_ampere_shim_enabled = False
        self._mock_loaded = False
        self._mock_bound_key: tuple[str, str, str, str, str] | None = None
        self._shots_executed = 0

    @property
    def strategy(self) -> dict[str, Any] | None:
        return self._strategy

    def close(self) -> None:
        if self._registry is not None:
            self._registry.clear()
        self._pipeline = self._registry = self._bound_key = None
        self._mock_loaded = False
        self._mock_bound_key = None
        gc.collect()
        if self._rt is not None and self._rt["torch"].cuda.is_available():
            self._rt["torch"].cuda.empty_cache()

    def _prepare_env(self) -> int:
        if self._env_ready:
            return 0
        t0 = time.monotonic()
        # 单镜与 daemon 首镜共用入口：在安装依赖、拉取 ~70 GiB 权重与建管道前最早核验真实 CUDA，禁止 CPU 降级
        if self._runtime_loader is _load_upstream_runtime:
            require_cuda_hardware(None, hardware_detector=self._hardware_detector)
            for tool_name in ("ffmpeg", "ffprobe"):
                if not shutil.which(tool_name):
                    raise RuntimeDependencyMismatchError(f"Required system binary missing from PATH: {tool_name}")
            os.environ.setdefault("HF_XET_HIGH_PERFORMANCE", "1")
            self._dependency_versions = self._env_installer()
            rt = self._runtime_loader()
            hw = require_cuda_hardware(rt["torch"], hardware_detector=self._hardware_detector)
        else:
            # 显式离线测试 seam：先加载注入 runtime 并在任何下载/推理前完成同一 CUDA 门禁
            rt = self._runtime_loader()
            hw = require_cuda_hardware(rt["torch"], hardware_detector=self._hardware_detector)
            for tool_name in ("ffmpeg", "ffprobe"):
                if not shutil.which(tool_name):
                    raise RuntimeDependencyMismatchError(f"Required system binary missing from PATH: {tool_name}")
            self._dependency_versions = self._env_installer()
        self._rt = rt
        self._hardware = hw
        self._env_ready = True
        return int(round((time.monotonic() - t0) * 1000.0))

    def _prepare_weights_and_pipeline(
        self,
        *,
        cache_dir: pathlib.Path,
        vae_variant: str,
        model_revision: str,
        quantization: str,
        requested_offload: str,
        prompt_enhancer_gemma_root: str | None,
        hf_token: str | None,
    ) -> tuple[int, int]:
        assert self._rt is not None and self._hardware is not None
        rt = self._rt
        torch_mod = rt["torch"]
        if not torch_mod.cuda.is_available():
            raise CudaUnavailableError(
                "CUDA GPU is unavailable before pipeline construction; refusing CPU fallback."
            )
        strategy = resolve_runtime_strategy(
            requested_offload=requested_offload,
            quantization=quantization,
            hardware=self._hardware,
            warm_reuse=self.warm_reuse,
        )
        is_pre_ampere = torch_mod.cuda.get_device_capability(0) < (8, 0)
        if is_pre_ampere:
            if vae_variant != "conv":
                raise ValueError(
                    f"vae_variant={vae_variant!r} is unsupported on pre-Ampere GPUs (SM < 8.0, e.g. T4); "
                    "use vae_variant='conv' or an Ampere+ GPU (L4/A100)."
                )
            if strategy["effective_offload"] == "none":
                raise ValueError(
                    "offload='none' cannot fit LTX-2.5 on pre-Ampere GPUs (SM < 8.0, e.g. 15 GiB T4); "
                    "use offload='auto'/'cpu'/'disk'."
                )
        req_rev = normalize_model_revision(model_revision)
        target_key = (
            str(cache_dir), vae_variant, req_rev, quantization,
            strategy["effective_offload"], str(prompt_enhancer_gemma_root or ""),
        )
        if self._pipeline is not None and self._bound_key == target_key:
            # 复用已核实的同一组文件，后续镜头不能重复报告首镜下载与校验次数。
            assert self._weight_report is not None
            report = self._weight_report
            self._weight_report = {
                **report,
                "cache_source": "drive_cache" if report["is_drive_cache"] else "ephemeral_warm",
                "reused_count": report["required_count"],
                "downloaded_count": 0,
                "manifest_rebuilt": False,
                "provenance_recovered_count": 0,
                "digest_verified_count": 0,
                "legacy_migrated_count": 0,
                "full_sha256_scans": 0,
                "quarantined_files": [],
                "cleaned_staging_files": [],
            }
            return 0, 0
        if self._pipeline is not None:
            self.close()

        t_w0 = time.monotonic()
        weight_paths, weight_report = self._weight_verifier(
            cache_dir, vae_variant=vae_variant, model_revision=req_rev, hf_token=hf_token
        )
        verify_gemma4_text_encoder_assets(weight_paths["text_encoder"])
        weight_fetch_ms = int(round((time.monotonic() - t_w0) * 1000.0))

        self._pre_ampere_shim_enabled = enable_pre_ampere_shim_if_needed(
            torch_mod=torch_mod,
            attn_module=rt.get("attention_module"),
            sdpa_kernel_fn=rt.get("sdpa_kernel"),
            sdp_backend_cls=rt.get("SDPBackend"),
        )
        device = torch_mod.device("cuda")
        placement_policy = (
            rt["RetentionPolicy"](active=rt["Placement"](torch_mod.device("cpu"), pin_memory=True))
            if strategy["retention_mode"] == "cpu_pinned_active"
            else rt["NO_RETENTION_POLICY"]
        )
        # 主权重约 39 GiB。CPU 分层模式本就分配这些缓冲，留到第二阶段可避免整份重读。
        # 仅在有余量时启用，镜头结束就释放，不跨镜同时挤占 Gemma 所需内存。
        transformer = weight_paths["transformer"]
        available = float(self._hardware.get("host_ram_available_gib") or 0)
        if (
            strategy["retention_mode"] == "none"
            and strategy["effective_offload"] == "cpu"
            and quantization == "none"
            and available >= 46
            and transformer.stat().st_size / 2**30 + 7 <= available
        ):
            strategy["retention_mode"] = "shot_transformer"
            strategy["retention_reason"] = "cpu_streaming_two_stages"
            placement_policy = ShotTransformerPolicy(
                transformer,
                rt["Placement"](torch_mod.device("cpu"), pin_memory=True),
                rt["NO_RETENTION_POLICY"],
            )
        offload_map = {"none": rt["OffloadMode"].NONE, "cpu": rt["OffloadMode"].CPU, "disk": rt["OffloadMode"].DISK}

        t_l0 = time.monotonic()
        registry = make_counting_registry(rt["ModelRegistry"], placement_policy)
        model_paths = rt["ModelPaths"].from_split(
            transformer_path=str(weight_paths["transformer"]),
            text_encoder_path=str(weight_paths["text_encoder"]),
            video_vae_path=str(weight_paths["video_vae"]),
            audio_vae_path=str(weight_paths["audio_vae"]),
        )
        quant_policy = (
            None
            if quantization == "none"
            else rt["QuantizationKind"](quantization).to_policy(checkpoint_path=str(weight_paths["transformer"]))
        )
        pipeline = rt["DistilledPipeline"](
            model_paths=model_paths,
            spatial_upsampler_path=str(weight_paths["spatial_upsampler"]),
            loras=[],
            device=device,
            quantization=quant_policy,
            registry=registry,
            offload_mode=offload_map[strategy["effective_offload"]],
            alloc_trim_strategy=rt["AllocatorTrimStrategy"].TRIM,
            prompt_enhancer_gemma_root=prompt_enhancer_gemma_root,
            diffvae_optimization=rt["DiffVAEMode"].CHUNKED_EAGER,
        )
        model_load_ms = max(1, int(round((time.monotonic() - t_l0) * 1000.0)))

        self._bound_key = target_key
        self._weight_report = weight_report
        self._strategy = strategy
        self._registry = registry
        self._pipeline = pipeline
        return weight_fetch_ms, model_load_ms

    def _run_mock_shot(
        self, cfg: dict[str, Any], *, job_dir: pathlib.Path, final_mp4: pathlib.Path, stage_cb: Callable[[str], None]
    ) -> dict[str, Any]:
        """Test-only mock MP4 hook preserved for `apps/studio/test/agent-colab-ltx-video.test.ts`."""
        t_start = time.monotonic()
        mock_src = pathlib.Path(str(cfg["mock_inference_mp4"]))
        if not mock_src.is_file():
            raise MissingRequiredAssetError(f"mock_inference_mp4 not found: {mock_src}")
        first_frame = pathlib.Path(str(cfg["remote_first_frame"]))
        if not first_frame.is_file():
            raise MissingRequiredAssetError(f"remote_first_frame not found: {first_frame}")

        req_rev = normalize_model_revision(cfg.get("model_revision"))
        cache_dir = pathlib.Path(str(cfg.get("cache_dir") or "/content/models/ltx-2.5"))
        vae_variant, quantization, requested_offload = _parse_quality_settings(cfg)
        mock_key = (str(cache_dir), vae_variant, req_rev, quantization, requested_offload)

        self._shots_executed += 1
        was_warm = self.warm_reuse and self._mock_loaded and self._mock_bound_key == mock_key
        stage_cb("loading_pipeline")
        if not was_warm:
            t_l0 = time.monotonic()
            time.sleep(0.01)
            model_load_ms = max(1, int(round((time.monotonic() - t_l0) * 1000.0)))
            self._mock_loaded = True
            self._mock_bound_key = mock_key
        else:
            model_load_ms = 0

        stage_cb("inferring")
        t_i0 = time.monotonic()
        mock_sleep = float(cfg.get("mock_infer_sleep_sec") or 0.0)
        if mock_sleep > 0:
            time.sleep(mock_sleep)
        raw_mp4 = job_dir / "raw_mock.mp4"
        shutil.copyfile(mock_src, raw_mp4)
        inference_ms = max(1, int(round((time.monotonic() - t_i0) * 1000.0)))

        stage_cb("encoding")
        mute_audio = bool(cfg.get("mute_audio", False))
        exact_crop = bool(cfg.get("exact_16_9_crop", True))
        target_w = int(cfg.get("target_width") or cfg.get("gen_width") or 1280)
        target_h = int(cfg.get("target_height") or cfg.get("gen_height") or 720)
        enc_ms = finalize_dimensions(
            raw_mp4, final_mp4, target_w=target_w, target_h=target_h,
            exact_crop=exact_crop, mute_audio=mute_audio, strip_audio_via_ffmpeg=mute_audio,
        )
        raw_mp4.unlink(missing_ok=True)
        media_facts = verify_mp4_output(
            final_mp4,
            expected_mute_audio=mute_audio,
            expected_width=target_w if exact_crop else None,
            expected_height=target_h if exact_crop else None,
        )
        cache_source = "warm_memory" if was_warm else ("drive_cache" if is_drive_cache_path(cache_dir) else "ephemeral_download")
        return {
            "worker_version": WORKER_VERSION,
            "mock_mode": True,
            "upstream_code_version": LTX2_CODE_VERSION,
            "upstream_code_commit": LTX2_CODE_COMMIT,
            "model_repo": LTX25_REPO_ID,
            "requested_model_revision": req_rev,
            "resolved_model_revision": req_rev,
            "model_revision": f"{LTX25_REPO_ID}@{req_rev}",
            "gpu_name": "Mock GPU",
            "vram_gb": 0.0,
            "pid": os.getpid(),
            "batch_daemon": self.warm_reuse,
            "shot_index_in_process": self._shots_executed,
            "inference_calls_this_shot": 1,
            "cli_fallback_used": False,
            "cache_source": cache_source,
            "stage_timings_ms": {
                "envSetupMs": 0, "weightFetchMs": 0, "modelLoadMs": model_load_ms,
                "inferenceMs": inference_ms, "encodeTransferMs": enc_ms,
            },
            "elapsed_seconds": round(time.monotonic() - t_start, 3),
            "num_frames": int(cfg.get("num_frames") or 121),
            "fps": float(cfg.get("fps") or 24.0),
            "width": media_facts["width"],
            "height": media_facts["height"],
            "mute_audio": mute_audio,
            "exact_16_9_crop": exact_crop,
            "output_mp4": str(final_mp4),
            "media_facts": media_facts,
        }

    def execute_shot(
        self, cfg: dict[str, Any], *, hf_token: str | None = None, on_stage: Callable[[str], None] | None = None
    ) -> dict[str, Any]:
        """Run one shot end-to-end with strictly 1 inference call and write verified `output.mp4`."""
        stage_cb = on_stage or (lambda _s: None)
        job_dir = pathlib.Path(str(cfg["remote_job_dir"]))
        job_dir.mkdir(parents=True, exist_ok=True)
        final_mp4 = job_dir / "output.mp4"

        if cfg.get("mock_inference_mp4"):
            return self._run_mock_shot(cfg, job_dir=job_dir, final_mp4=final_mp4, stage_cb=stage_cb)

        validate_generation_request(cfg)
        first_frame = pathlib.Path(str(cfg["remote_first_frame"]))
        if not first_frame.is_file():
            raise MissingRequiredAssetError(f"Required first-frame image not found: {first_frame}")

        t_total = time.monotonic()
        stage_cb("preparing_env")
        env_setup_ms = self._prepare_env()

        cache_dir = pathlib.Path(str(cfg.get("cache_dir") or "/content/models/ltx-2.5"))
        vae_variant, quantization, requested_offload = _parse_quality_settings(cfg)
        model_revision = normalize_model_revision(cfg.get("model_revision"))
        prompt_enhancer_gemma_root = cfg.get("prompt_enhancer_gemma_root")
        token = hf_token if hf_token is not None else cfg.get("hf_token")

        stage_cb("verifying_weights")
        weight_fetch_ms, model_load_ms = self._prepare_weights_and_pipeline(
            cache_dir=cache_dir,
            vae_variant=vae_variant,
            model_revision=model_revision,
            quantization=quantization,
            requested_offload=requested_offload,
            prompt_enhancer_gemma_root=str(prompt_enhancer_gemma_root) if prompt_enhancer_gemma_root else None,
            hf_token=str(token) if token else None,
        )

        assert self._rt is not None and self._pipeline is not None
        assert self._registry is not None and self._weight_report is not None
        assert self._strategy is not None and self._hardware is not None

        rt = self._rt
        torch_mod = rt["torch"]
        gen_w = int(cfg.get("gen_width") or 1280)
        gen_h = int(cfg.get("gen_height") or 704)
        target_w = int(cfg.get("target_width") or gen_w)
        target_h = int(cfg.get("target_height") or gen_h)
        num_frames = int(cfg.get("num_frames") or 121)
        fps = float(cfg.get("fps") or 24.0)
        seed = int(cfg["seed"]) if cfg.get("seed") is not None else 42
        mute_audio = bool(cfg.get("mute_audio", False))
        exact_crop = bool(cfg.get("exact_16_9_crop", True))
        enhance_prompt = bool(cfg.get("enhance_prompt", False))
        image_strength = float(cfg["image_strength"]) if cfg.get("image_strength") is not None else 1.0
        prompt = str(cfg["prompt"])

        raw_mp4 = job_dir / "raw_pipeline.mp4"
        self._shots_executed += 1
        self._registry.begin_shot()
        inference_calls = 0
        stream_stats: dict[str, Any] = {"gen_ms": 0.0, "segments_yielded": 0}

        stage_cb("inferring")
        try:
            with torch_mod.inference_mode():
                t_inf0 = time.monotonic()
                images = [rt["ImageConditioningInput"].at(str(first_frame), 0, image_strength)]
                segments, resolved_num_frames, _tiling_cfg = self._pipeline.stream_chunks(
                    prompt=prompt,
                    seed=seed,
                    height=gen_h,
                    width=gen_w,
                    frame_rate=fps,
                    images=images,
                    num_frames=num_frames,
                    tiling_config=rt["AUTO_TILING"],
                    enhance_prompt=enhance_prompt,
                )
                inference_calls += 1
                stream_setup_ms = (time.monotonic() - t_inf0) * 1000.0

                t_enc0 = time.monotonic()
                wrapped = _timed_segment_stream(
                    segments,
                    mute_audio=mute_audio,
                    stats=stream_stats,
                    on_first_segment=lambda: stage_cb("encoding"),
                )
                rt["encode_media_segments"](wrapped, fps=fps, output_path=raw_mp4, video_chunks_number=None)
                enc_wall_ms = (time.monotonic() - t_enc0) * 1000.0
        finally:
            if self._strategy["retention_mode"] == "shot_transformer":
                self._registry.clear()
            gc.collect()
            if torch_mod.cuda.is_available():
                torch_mod.cuda.empty_cache()

        if stream_stats["segments_yielded"] == 0:
            raise RuntimeError("DistilledPipeline.stream_chunks yielded zero playback segments.")

        inference_ms = max(1, int(round(stream_setup_ms + stream_stats["gen_ms"])))
        pyav_encode_ms = max(0, int(round(enc_wall_ms - stream_stats["gen_ms"])))
        ffmpeg_ms = finalize_dimensions(
            raw_mp4, final_mp4, target_w=target_w, target_h=target_h,
            exact_crop=exact_crop, mute_audio=mute_audio, strip_audio_via_ffmpeg=False,
        )
        raw_mp4.unlink(missing_ok=True)
        encode_ms = pyav_encode_ms + ffmpeg_ms

        media_facts = verify_mp4_output(
            final_mp4,
            expected_mute_audio=mute_audio,
            expected_width=target_w if exact_crop else gen_w,
            expected_height=target_h if exact_crop else gen_h,
        )

        reuse_evidence = self._registry.shot_evidence()
        cache_source = "warm_memory" if reuse_evidence["proved_memory_reuse"] else str(self._weight_report["cache_source"])
        assert cache_source in ALLOWED_CACHE_SOURCES

        resolved_rev = str(self._weight_report["resolved_revision"])
        return {
            "worker_version": WORKER_VERSION,
            "upstream_code_version": LTX2_CODE_VERSION,
            "upstream_code_commit": LTX2_CODE_COMMIT,
            "model_repo": LTX25_REPO_ID,
            "requested_model_revision": str(self._weight_report["requested_revision"]),
            "resolved_model_revision": resolved_rev,
            "model_revision": f"{LTX25_REPO_ID}@{resolved_rev}",
            "gpu_name": self._hardware["gpu_name"],
            "vram_gb": self._hardware["vram_gb"],
            "sm_capability": self._hardware["sm_capability"],
            "host_ram_total_gib": self._hardware["host_ram_total_gib"],
            "host_ram_available_gib": self._hardware["host_ram_available_gib"],
            "effective_offload": self._strategy["effective_offload"],
            "offload_reason": self._strategy["offload_reason"],
            "retention_policy": self._strategy["retention_mode"],
            "retention_reason": self._strategy["retention_reason"],
            "quantization": quantization,
            "vae_variant": vae_variant,
            "pre_ampere_shim_enabled": self._pre_ampere_shim_enabled,
            "pid": os.getpid(),
            "batch_daemon": self.warm_reuse,
            "shot_index_in_process": self._shots_executed,
            "inference_calls_this_shot": inference_calls,
            "cli_fallback_used": False,
            "cache_source": cache_source,
            "weight_cache_report": self._weight_report,
            "memory_reuse_evidence": reuse_evidence,
            "dependency_versions": self._dependency_versions,
            "stage_timings_ms": {
                "envSetupMs": env_setup_ms,
                "weightFetchMs": weight_fetch_ms,
                "modelLoadMs": model_load_ms,
                "inferenceMs": inference_ms,
                "encodeTransferMs": encode_ms,
            },
            "timing_scope": {
                "modelLoadMs": "DistilledPipeline construction (0 on reused daemon shots); v1.6.3 builds blocks lazily during stream_chunks().",
                "inferenceMs": "stream_chunks() setup + PlaybackSegment generation (includes lazy block load/transfer).",
                "encodeTransferMs": "PyAV encode_media_segments() + FFmpeg exact_16_9_crop finalization.",
                "pyavEncodeMs": pyav_encode_ms,
                "ffmpegFinalizeMs": ffmpeg_ms,
            },
            "elapsed_seconds": round(time.monotonic() - t_total, 3),
            "num_frames": int(resolved_num_frames),
            "fps": fps,
            "width": media_facts["width"],
            "height": media_facts["height"],
            "mute_audio": mute_audio,
            "exact_16_9_crop": exact_crop,
            "output_mp4": str(final_mp4),
            "media_facts": media_facts,
        }


# --- Single-shot and batch daemon entrypoints ---


def _write_job_status(job_dir: pathlib.Path, *, state: str, stage: str, error: str | None = None) -> None:
    payload: dict[str, Any] = {"state": state, "stage": stage, "pid": os.getpid(), "updated_at": utc_now_iso()}
    if error is not None:
        payload["error"] = error
    atomic_write_json(job_dir / "status.json", payload)


def _extract_valid_remote_job_dir(cfg: Any) -> pathlib.Path | None:
    if not isinstance(cfg, dict):
        return None
    raw = cfg.get("remote_job_dir")
    if not isinstance(raw, str) or not raw.strip():
        return None
    return pathlib.Path(raw.strip())


def _safe_model_revision_label(cfg: dict[str, Any]) -> str:
    raw = cfg.get("model_revision")
    if raw is None:
        return f"{LTX25_REPO_ID}@{DEFAULT_MODEL_REVISION}"
    if isinstance(raw, str):
        return f"{LTX25_REPO_ID}@{normalize_model_revision(raw)}"
    return f"{LTX25_REPO_ID}@<invalid:{type(raw).__name__}>"


def _record_shot_failure(
    job_dir: pathlib.Path,
    cfg: dict[str, Any],
    *,
    err_msg: str,
    warm_reuse: bool,
    elapsed_seconds: float,
) -> None:
    job_dir.mkdir(parents=True, exist_ok=True)
    raw_tid = cfg.get("task_id")
    task_label = raw_tid if isinstance(raw_tid, str) and raw_tid.strip() else job_dir.name
    log(f"Shot failed ({task_label}): {err_msg}")
    atomic_write_json(
        job_dir / "meta.json",
        {
            "worker_version": WORKER_VERSION,
            "upstream_code_version": LTX2_CODE_VERSION,
            "upstream_code_commit": LTX2_CODE_COMMIT,
            "model_revision": _safe_model_revision_label(cfg),
            "pid": os.getpid(),
            "batch_daemon": warm_reuse,
            "failed": True,
            "error": err_msg,
            "cli_fallback_used": False,
            "elapsed_seconds": round(elapsed_seconds, 3),
        },
    )
    _write_job_status(job_dir, state="failed", stage="failed", error=err_msg)


def _execute_and_record_job(
    session: Ltx25PipelineSession, cfg: dict[str, Any], *, hf_token: str | None = None
) -> bool:
    job_dir = _extract_valid_remote_job_dir(cfg)
    if job_dir is None:
        raise ValueError("Job config missing valid non-empty string 'remote_job_dir'.")
    job_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.monotonic()
    _write_job_status(job_dir, state="running", stage="starting")
    try:
        meta = session.execute_shot(
            cfg, hf_token=hf_token, on_stage=lambda st: _write_job_status(job_dir, state="running", stage=st)
        )
    except Exception as exc:
        err_msg = f"{type(exc).__name__}: {exc}"
        _record_shot_failure(
            job_dir,
            cfg,
            err_msg=err_msg,
            warm_reuse=session.warm_reuse,
            elapsed_seconds=time.monotonic() - t0,
        )
        return False

    atomic_write_json(job_dir / "meta.json", meta)
    _write_job_status(job_dir, state="succeeded", stage="succeeded")
    return True


def run_single_job(cfg: dict[str, Any], *, session: Ltx25PipelineSession | None = None) -> int:
    if not isinstance(cfg, dict):
        raise ValueError(f"Job config must be a JSON object, got {type(cfg).__name__}.")
    raw_token = cfg.pop("hf_token", None)
    if raw_token is not None and not isinstance(raw_token, str):
        raise ValueError(f"Job config 'hf_token' must be a string, got {type(raw_token).__name__}.")
    token = raw_token.strip() if isinstance(raw_token, str) and raw_token.strip() else None
    owned = session is None
    active = session or Ltx25PipelineSession(warm_reuse=False)
    try:
        return 0 if _execute_and_record_job(active, cfg, hf_token=token) else 1
    finally:
        if owned:
            active.close()


def _load_and_scrub_daemon_token(
    daemon_cfg_path: pathlib.Path, current_token: str | None
) -> tuple[dict[str, Any], str | None]:
    if not daemon_cfg_path.is_file():
        return {}, current_token
    raw = json.loads(daemon_cfg_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Invalid daemon_config.json root type {type(raw).__name__}; expected JSON object.")
    tok_val = raw.get("hf_token")
    if tok_val is not None:
        if not isinstance(tok_val, str):
            raise ValueError(f"Invalid daemon_config.json hf_token type {type(tok_val).__name__}; expected str.")
        if tok_val.strip():
            current_token = tok_val.strip()
    if "hf_token" in raw:
        scrub_secret_field_on_disk(daemon_cfg_path, "hf_token")
        raw.pop("hf_token", None)
    return raw, current_token


def _parse_idle_timeout_sec(daemon_cfg: dict[str, Any], default: float = 600.0) -> float:
    raw = daemon_cfg.get("idle_timeout_sec")
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(f"Invalid daemon_config.json idle_timeout_sec={raw!r}; expected positive number.")
    val = float(raw)
    if not (val > 0.0):
        raise ValueError(f"Invalid daemon_config.json idle_timeout_sec={raw!r}; must be > 0.")
    return val


def _fail_remaining_inbox_shots(
    inbox: pathlib.Path,
    processed: pathlib.Path,
    *,
    reason: str,
    warm_reuse: bool,
) -> tuple[list[str], list[str]]:
    """Record terminal failed status/meta for every identifiable queued shot before fatal daemon exit."""
    failed_dirs: list[str] = []
    unattributable: list[str] = []
    for item in sorted(p for p in inbox.glob("*.json") if p.is_file() and not p.name.startswith(".")):
        try:
            parsed = json.loads(item.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, ValueError, OSError):
            parsed = None
        job_dir = _extract_valid_remote_job_dir(parsed)
        if job_dir is not None:
            assert isinstance(parsed, dict)
            if "hf_token" in parsed:
                scrub_secret_field_on_disk(item, "hf_token")
            _record_shot_failure(job_dir, parsed, err_msg=reason, warm_reuse=warm_reuse, elapsed_seconds=0.0)
            failed_dirs.append(str(job_dir))
            dest = processed / item.name
        else:
            unattributable.append(item.name)
            dest = processed / f"{item.name}.corrupt"
        try:
            os.replace(item, dest)
        except OSError:
            pass
    return failed_dirs, unattributable


def run_batch_daemon(
    daemon_dir: pathlib.Path, *, session: Ltx25PipelineSession | None = None, poll_interval_sec: float = 0.25
) -> int:
    """Single-process batch daemon reusing one `Ltx25PipelineSession` across enqueued shots."""
    daemon_dir.mkdir(parents=True, exist_ok=True)
    inbox = daemon_dir / "inbox"
    processed = daemon_dir / "processed"
    inbox.mkdir(parents=True, exist_ok=True)
    processed.mkdir(parents=True, exist_ok=True)

    state_file = daemon_dir / "daemon_state.json"
    stop_file = daemon_dir / "STOP"
    daemon_cfg_path = daemon_dir / "daemon_config.json"

    stop_requested = False

    def _handle_sig(_signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True

    prev_term = signal.signal(signal.SIGTERM, _handle_sig)
    prev_int = signal.signal(signal.SIGINT, _handle_sig)
    owned = session is None
    active = session or Ltx25PipelineSession(warm_reuse=True)
    daemon_cfg: dict[str, Any] = {}
    hf_token: str | None = None
    idle_timeout = 600.0
    shots_completed = 0
    shots_failed = 0
    last_activity = time.monotonic()
    clean_exit = False
    fatal_error: str | None = None
    failed_queue_file: str | None = None
    unattributable_files: list[str] = []

    def _write_daemon_state(
        state: str,
        *,
        current_shot: str | None = None,
        error: str | None = None,
        exit_code: int | None = None,
    ) -> None:
        payload: dict[str, Any] = {
            "pid": os.getpid(),
            "state": state,
            "shots_completed": shots_completed,
            "shots_failed": shots_failed,
            "worker_version": WORKER_VERSION,
            "upstream_code_version": LTX2_CODE_VERSION,
            "updated_at": utc_now_iso(),
        }
        if current_shot:
            payload["current_shot"] = current_shot
        if error is not None:
            payload["error"] = error
        if exit_code is not None:
            payload["exit_code"] = exit_code
        if failed_queue_file:
            payload["failed_queue_file"] = failed_queue_file
        if unattributable_files:
            payload["unattributable_queue_files"] = list(unattributable_files)
        if active.strategy:
            payload["retention_policy"] = active.strategy["retention_mode"]
            payload["effective_offload"] = active.strategy["effective_offload"]
        atomic_write_json(state_file, payload)

    _write_daemon_state("starting")
    try:
        daemon_cfg, hf_token = _load_and_scrub_daemon_token(daemon_cfg_path, None)
        idle_timeout = _parse_idle_timeout_sec(daemon_cfg, 600.0)
        _write_daemon_state("ready")
        while not stop_requested:
            refreshed_cfg, hf_token = _load_and_scrub_daemon_token(daemon_cfg_path, hf_token)
            if refreshed_cfg:
                daemon_cfg = refreshed_cfg
                idle_timeout = _parse_idle_timeout_sec(daemon_cfg, idle_timeout)

            queued = sorted(p for p in inbox.glob("*.json") if p.is_file() and not p.name.startswith("."))
            if queued:
                qfile = queued[0]
                processing_file = processed / f"{qfile.name}.running"
                try:
                    os.replace(qfile, processing_file)
                except FileNotFoundError:
                    continue

                last_activity = time.monotonic()
                # 解析/归属失败无法写对应任务 status.json，必须保留现场并走批次致命终态通知调度器，严禁吞错。
                try:
                    shot_cfg = json.loads(processing_file.read_text(encoding="utf-8"))
                except (UnicodeDecodeError, ValueError) as exc:
                    os.replace(processing_file, processed / f"{qfile.name}.corrupt")
                    failed_queue_file = qfile.name
                    raise BatchQueueCorruptionError(f"Corrupt inbox JSON {qfile.name}: {exc}") from exc

                if not isinstance(shot_cfg, dict):
                    os.replace(processing_file, processed / f"{qfile.name}.corrupt")
                    failed_queue_file = qfile.name
                    raise BatchQueueCorruptionError(
                        f"Inbox item {qfile.name} must be a JSON object, got {type(shot_cfg).__name__}."
                    )

                job_dir = _extract_valid_remote_job_dir(shot_cfg)
                if job_dir is None:
                    if "hf_token" in shot_cfg:
                        scrub_secret_field_on_disk(processing_file, "hf_token")
                    os.replace(processing_file, processed / f"{qfile.name}.corrupt")
                    failed_queue_file = qfile.name
                    raise BatchQueueCorruptionError(
                        f"Inbox item {qfile.name} missing valid non-empty string 'remote_job_dir'."
                    )

                # 可归属单镜：任何字段/校验/执行异常都在单镜内写终态 status.json + meta.json，不中断后续热复用镜次。
                try:
                    if "hf_token" in shot_cfg:
                        scrub_secret_field_on_disk(processing_file, "hf_token")
                    raw_shot_tok = shot_cfg.pop("hf_token", None)
                    if raw_shot_tok is not None and not isinstance(raw_shot_tok, str):
                        _record_shot_failure(
                            job_dir,
                            shot_cfg,
                            err_msg=f"ValueError: Invalid hf_token type {type(raw_shot_tok).__name__}; expected str.",
                            warm_reuse=active.warm_reuse,
                            elapsed_seconds=0.0,
                        )
                        shots_failed += 1
                    else:
                        shot_tok = (
                            raw_shot_tok.strip() if isinstance(raw_shot_tok, str) and raw_shot_tok.strip() else None
                        ) or hf_token
                        merged_cfg = {**daemon_cfg, **shot_cfg}
                        merged_cfg.pop("hf_token", None)
                        raw_tid = merged_cfg.get("task_id")
                        shot_label = raw_tid if isinstance(raw_tid, str) and raw_tid.strip() else qfile.stem
                        _write_daemon_state("busy", current_shot=shot_label)
                        if _execute_and_record_job(active, merged_cfg, hf_token=shot_tok):
                            shots_completed += 1
                        else:
                            shots_failed += 1
                finally:
                    os.replace(processing_file, processed / qfile.name)

                last_activity = time.monotonic()
                _write_daemon_state("ready")
                continue

            if stop_file.is_file() or (time.monotonic() - last_activity) >= idle_timeout:
                break
            time.sleep(poll_interval_sec)

        clean_exit = True
        return 0
    except Exception as exc:
        fatal_error = f"{type(exc).__name__}: {exc}"
        log(f"Batch daemon fatal error ({daemon_dir.name}): {fatal_error}")
        failed_dirs, unattributable_files = _fail_remaining_inbox_shots(
            inbox,
            processed,
            reason=f"Batch daemon aborted: {fatal_error}",
            warm_reuse=active.warm_reuse,
        )
        shots_failed += len(failed_dirs)
        return 1
    finally:
        if owned:
            active.close()
        if fatal_error is not None:
            _write_daemon_state("failed", error=fatal_error, exit_code=1)
        elif not clean_exit:
            _write_daemon_state("failed", error="Batch daemon terminated unexpectedly", exit_code=1)
        else:
            _write_daemon_state("stopped", exit_code=0)
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="LTX-2.5 remote worker & warm batch daemon")
    parser.add_argument("--batch-daemon", help="Run persistent warm batch daemon in this directory")
    parser.add_argument("--job-config", help="Path to single-shot job_config.json")
    args, _ = parser.parse_known_args(argv)

    if args.batch_daemon:
        return run_batch_daemon(pathlib.Path(args.batch_daemon))

    cfg_file = args.job_config or os.environ.get("LTX_JOB_CONFIG_FILE")
    cfg_json = os.environ.get("LTX_JOB_CONFIG_JSON")
    if cfg_file:
        cfg_path = pathlib.Path(cfg_file)
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        scrub_secret_field_on_disk(cfg_path, "hf_token")
    elif cfg_json:
        cfg = json.loads(cfg_json)
    else:
        raise RuntimeError("Missing --job-config, LTX_JOB_CONFIG_FILE, or LTX_JOB_CONFIG_JSON.")
    return run_single_job(cfg)


if __name__ == "__main__":
    raise SystemExit(main())
