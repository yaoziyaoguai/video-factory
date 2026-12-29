#!/usr/bin/env python3
"""Local Unix-domain-socket HTTP/JSON API server for the isolated Beijing Google Flow browser sidecar.

Strict security & anti-double-spend invariants:
- Pure Python 3.12 stdlib + reuses `scripts/ultra_media_common.py` (`TaskLedger`, `verify_media_file`).
- Binds ONLY to a local Unix Domain Socket (ZERO TCP ports, ZERO public listeners, ZERO arbitrary
  URL/script/browser-control endpoints).
- Serializes `flow_video` and `flow_music` single-account actions via an in-process lock + cross-process
  `fcntl.flock` on `<state_dir>/flow-account.lock`.
- Persists live webpage quotes (`flow_quotes`) bound to input digest and real `outputCount` (`1..8`).
- Persists `status="submitting"` in `TaskLedger` BEFORE invoking `driver.submit()`, preventing duplicate
  credit spend across retries, disconnects, restarts, or cancellations.
- NEVER forwards arbitrary upstream exception messages, webpage text, signed URLs, or credentials over
  UDS; maps strictly to the fixed shared error code enum and opaque identifiers.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import contextlib
import dataclasses
import datetime as dt
import fcntl
import hashlib
import http.server
import importlib
import json
import math
import os
import pathlib
import re
import secrets
import shutil
import signal
import socketserver
import sqlite3
import stat
import sys
import threading
import time
import traceback
import urllib.parse
from typing import Any, Iterator

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.flow_browser_contract import (  # noqa: E402
    CHANNEL_TO_MEDIA_KIND,
    CHANNEL_TO_UNIT,
    FLOW_MUSIC_MODEL_IDS,
    FLOW_VIDEO_MODEL_IDS,
    MAX_BINARY_METADATA_BYTES,
    MAX_IMAGE_TOTAL_BYTES,
    MAX_REFERENCE_IMAGES,
    MAX_SOURCE_VIDEO_DURATION_MS,
    MAX_TASK_BODY_BYTES as CONTRACT_MAX_TASK_BODY_BYTES,
    OPAQUE_ID_RE,
    TERMINAL_TASK_STATES,
    VALID_ERROR_CODES,
    VALID_TASK_STATES,
    VALID_VIDEO_DOWNLOAD_OPTIONS,
    FlowUiDriver,
    UiCancelRequest,
    UiDriverError,
    UiQueryRequest,
    UiQuoteRequest,
    UiQuoteResult,
    UiSubmitRequest,
    UiTaskResult,
    normalize_flow_video_media_parameters,
    source_video_request_duration_seconds,
)
from scripts.ultra_media_common import (  # noqa: E402
    DEFAULT_STATE_DIR,
    MediaProbeTimeoutError,
    MediaValidationError,
    TaskLedger,
    canonical_json,
    sha256_bytes,
    sha256_file,
    utc_now_iso,
    verify_media_file,
)
from scripts.flow_browser_p0 import FLOW_FFPROBE_TIMEOUT_S  # noqa: E402

# 提前注册模块别名，确保以 `python3 scripts/flow_browser_api.py serve` 启动时在 `main()` 前生效。
sys.modules.setdefault("scripts.flow_browser_api", sys.modules[__name__])
sys.modules.setdefault("flow_browser_api", sys.modules[__name__])

ALLOWED_MEDIA_CONTENT_TYPES: dict[str, set[str]] = {
    "flow_video": {"video/mp4", "video/webm"},
    "flow_music": {"audio/wav", "audio/mpeg"},
}
CONTENT_TYPE_TO_EXT: dict[str, str] = {
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "audio/wav": ".wav",
    "audio/mpeg": ".mp3",
}
ALLOWED_IMAGE_ROLES = frozenset({"first_frame", "last_frame", "reference"})
ALLOWED_IMAGE_MIMES: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
}

PRE_SUBMIT_ERROR_STATUS: dict[str, int] = {
    "AUTH_REQUIRED": 401,
    "REGION_UNSUPPORTED": 403,
    "QUOTE_UNAVAILABLE": 422,
    "PRICE_UNAVAILABLE": 422,
    "PRICE_EXCEEDED": 422,
    "QUOTE_MISMATCH": 422,
    "QUOTE_EXPIRED": 422,
    "CAPABILITY_UNAVAILABLE": 422,
    "INSUFFICIENT_CREDITS": 422,
    "INVALID_INPUT": 400,
    "POLICY_BLOCKED": 422,
    "CONFLICT": 409,
    "RATE_LIMITED": 429,
    "BROWSER_UNAVAILABLE": 503,
    "TASK_NOT_FOUND": 404,
    "MEDIA_UNAVAILABLE": 404,
}

MAX_QUOTE_BODY_BYTES = 256 * 1024
MAX_QUOTE_BATCH_BODY_BYTES = 512 * 1024
MAX_QUOTE_BATCH_ITEMS = 64
MAX_TASK_BODY_BYTES = CONTRACT_MAX_TASK_BODY_BYTES
# 未知路由仅为保持连接干净而排空请求体，不需要容纳大体积上传。
MAX_UNKNOWN_ROUTE_BODY_BYTES = 64 * 1024
MAX_IMAGES_PER_TASK = MAX_REFERENCE_IMAGES
MAX_IMAGE_BYTES = MAX_IMAGE_TOTAL_BYTES
MAX_TOTAL_IMAGE_BYTES = MAX_IMAGE_TOTAL_BYTES
FORBIDDEN_BINARY_META_FIELDS = frozenset(
    {"images", "sourceVideo", "sourceVideoPath", "sourceVideoBase64", "videoBase64", "videoBytes", "filePath", "path"}
)
FORBIDDEN_QUOTE_MEDIA_FIELDS = frozenset(
    {"images", "sourceVideo", "sourceVideoPath", "sourceVideoBase64", "videoBase64", "videoBytes"}
)
# 批量同规格复测仅限纯文本 flow_video x1；出现任一媒体/槽位/遗留图参数均禁止共享读价。
BATCH_SHARE_FORBIDDEN_PARAM_KEYS = frozenset(
    {
        "imageInputs",
        "videoMode",
        "sourceVideoSha256",
        "hasFirstFrame",
        "hasLastFrame",
        "referenceImageCount",
        "firstFrameSlot",
        "lastFrameSlot",
        "referenceImageSlots",
        "sourceVideoSlot",
    }
)
FORBIDDEN_JSON_TASK_VIDEO_FIELDS = frozenset(
    {"sourceVideo", "sourceVideoPath", "sourceVideoBase64", "videoBase64", "videoBytes"}
)
DEFAULT_QUOTE_TTL_SECONDS = 900
FLOW_VIDEO_DURATION_SECONDS = 15
# 与官方 1080p 重塑计费（前 10 秒 0 点、超出每秒 1 点）及 TS 端严格对齐：15s 0..5，8s 0。
FLOW_VIDEO_HD_MAX_CREDITS_BY_DURATION: dict[int, int] = {
    8: 0,
    FLOW_VIDEO_DURATION_SECONDS: 5,
}
DEFAULT_ARTIFACT_RETENTION_DAYS = 7
ARTIFACT_CLEANUP_INTERVAL_SECONDS = 6 * 3600
MAX_CONCURRENT_UDS_CONNECTIONS = 16
UDS_REQUEST_TIMEOUT_SECONDS = 30

QUOTES_TABLE = """
CREATE TABLE IF NOT EXISTS flow_quotes (
    quote_id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    unit TEXT NOT NULL,
    model_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    parameters_json TEXT NOT NULL,
    input_digest TEXT NOT NULL,
    output_count INTEGER NOT NULL,
    credits REAL,
    observed_balance REAL,
    quoted_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_by_attempt_id TEXT
);
"""
QUOTES_INDEX = """
CREATE INDEX IF NOT EXISTS idx_flow_quotes_channel_quoted
    ON flow_quotes(channel, quoted_at DESC);
"""


# --- Validation & Helper Utilities ----------------------------------------------------------


ALLOWED_CAPABILITY_HINTS = frozenset({"first_frame_slot_unavailable"})
ALLOWED_FLOW_VIDEO_STAGES: frozenset[str] = frozenset({"generating_bound", "download_pending"})
# 仅抑制被交叠污染的单笔差额与推算花费；保留 observedBalanceBefore/downloadBalanceBefore/observedBalanceAfter 原始观测。
OVERLAP_SUPPRESSED_META_KEYS: tuple[str, ...] = ("observedBalanceDelta", "creditsSpent")
ACTIVE_OVERLAP_STATUSES: tuple[str, ...] = ("submitting", "queued", "submitted")


def _allowed_capability_hint(err: UiDriverError) -> str | None:
    if err.code != "CAPABILITY_UNAVAILABLE":
        return None
    hint = getattr(err, "capability_hint", None)
    return hint if isinstance(hint, str) and hint in ALLOWED_CAPABILITY_HINTS else None


def _normalize_flow_video_stage(
    value: Any,
    *,
    channel: str,
    state: str,
    task_id: str | None,
    code: str | None,
) -> str | None:
    if (
        channel != "flow_video"
        or state != "submitted"
        or task_id is None
        or code is not None
        or not isinstance(value, str)
    ):
        return None
    normalized = value.strip()
    return normalized if normalized in ALLOWED_FLOW_VIDEO_STAGES else None


def _strip_derived_balance_delta(meta: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in meta.items() if k not in OVERLAP_SUPPRESSED_META_KEYS}


class ApiHttpError(Exception):
    """Structured UDS HTTP error carrying ONLY fixed codes and safe states (zero raw text)."""

    def __init__(
        self,
        status: int,
        code: str,
        *,
        state: str | None = None,
        not_submitted: bool | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        self.status = status
        self.code = code if code in VALID_ERROR_CODES else "INTERNAL_ERROR"
        self.state = state
        self.not_submitted = not_submitted
        self.extra = extra or {}
        super().__init__(self.code)

    def to_body(self) -> dict[str, Any]:
        body: dict[str, Any] = {"code": self.code, **self.extra}
        if self.state is not None:
            body["state"] = self.state
        if self.not_submitted is not None:
            body["notSubmitted"] = self.not_submitted
        return body


def _parse_opaque_id(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed if OPAQUE_ID_RE.match(trimmed) else None


def _parse_finite_non_neg(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return value


def _parse_finite_number(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value):
        return None
    return value


def _parse_output_count(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if 1 <= value <= 8 else None


def _parse_iso_utc(value: Any) -> dt.datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(dt.timezone.utc)


def _normalize_code(code: Any) -> str | None:
    if not isinstance(code, str):
        return None
    normalized = code.strip().upper()
    return normalized if normalized in VALID_ERROR_CODES else None


def _normalize_download_option(value: Any, *, channel: str) -> str | None:
    if channel != "flow_video" or not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized if normalized in VALID_VIDEO_DOWNLOAD_OPTIONS else None


def compute_input_digest(
    *,
    channel: str,
    model_id: str,
    prompt: str,
    parameters: dict[str, Any],
) -> str:
    """Stable digest binding quote & submission inputs (excluding official fixed `outputCount`)."""
    core_params = {k: v for k, v in parameters.items() if k != "outputCount"}
    payload = {
        "channel": channel,
        "modelId": model_id,
        "prompt": prompt,
        "parameters": core_params,
    }
    return sha256_bytes(canonical_json(payload).encode("utf-8"))


_UDS_RESPONSE_DISCONNECT_ERRORS = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)


def _log_sanitized_exception(context: str, err: BaseException) -> None:
    """Emit ONLY exception class name and short frame summary to stderr (never message/prompt/URL/token)."""
    frames = traceback.extract_tb(err.__traceback__) if err.__traceback__ is not None else []
    trace_summary = " -> ".join(
        f"{os.path.basename(frame.filename)}:{frame.lineno}:{frame.name}" for frame in frames[-5:]
    )
    print(
        f"[flow-browser-api] error context={context} exc={type(err).__name__} trace={trace_summary}",
        file=sys.stderr,
        flush=True,
    )


def _log_response_disconnect(context: str, err: BaseException) -> None:
    """Emit ONLY disconnect context and exception class name to stderr (never payload/message/URL/token)."""
    print(
        f"[flow-browser-api] response_disconnect context={context} exc={type(err).__name__}",
        file=sys.stderr,
        flush=True,
    )


def _log_quote_batch_diagnostics(
    *,
    status: str,
    items: int,
    groups: int,
    driver_calls: int,
    shared: int,
    duration_ms: int,
    code: str | None = None,
) -> None:
    """Emit ONLY fixed counters/codes/timing to stderr (never prompt, webpage text, URL, or token)."""
    code_part = f" code={code}" if code is not None else ""
    print(
        f"[flow-browser-api] quote_batch status={status}{code_part} "
        f"items={items} groups={groups} driver_calls={driver_calls} "
        f"shared={shared} duration_ms={duration_ms}",
        file=sys.stderr,
        flush=True,
    )


@dataclasses.dataclass(frozen=True)
class _ValidatedQuoteInput:
    item_id: str | None
    channel: str
    expected_unit: str
    model_id: str
    prompt: str
    parameters: dict[str, Any]
    output_count: int


@dataclasses.dataclass(frozen=True)
class _VerifiedDriverQuote:
    channel: str
    unit: str
    credits: int | float | None
    output_count: int
    observed_balance: int | float | None
    parameters: dict[str, Any] | None
    quote_id: str | None
    expires_at: str | None


def _parse_quote_input(body: dict[str, Any], *, require_item_id: bool = False) -> _ValidatedQuoteInput:
    if not isinstance(body, dict) or any(body.get(k) is not None for k in FORBIDDEN_QUOTE_MEDIA_FIELDS):
        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    item_id: str | None = None
    if require_item_id:
        item_id = _parse_opaque_id(body.get("itemId"))
        if item_id is None:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    channel = body.get("channel")
    if channel not in CHANNEL_TO_UNIT:
        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    expected_unit = CHANNEL_TO_UNIT[channel]
    model_id = _validate_channel_model(channel, body.get("modelId"))
    prompt = body.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 20_000:
        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    prompt = prompt.strip()
    parameters = _validate_channel_parameters(channel, body.get("parameters"))
    parameters["modelId"] = model_id
    raw_count = body.get("outputCount", parameters.get("outputCount", 1))
    output_count = _parse_output_count(raw_count)
    if output_count is None:
        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    parameters["outputCount"] = output_count
    return _ValidatedQuoteInput(
        item_id=item_id,
        channel=channel,
        expected_unit=expected_unit,
        model_id=model_id,
        prompt=prompt,
        parameters=parameters,
        output_count=output_count,
    )


def _batch_share_spec_key(item: _ValidatedQuoteInput) -> str | None:
    """Return canonical grouping key ONLY for pure-text `flow_video` x1 quotes; otherwise None."""
    if item.channel != "flow_video" or item.output_count != 1:
        return None
    if item.parameters.get("outputCount") != 1:
        return None
    if any(k in item.parameters for k in BATCH_SHARE_FORBIDDEN_PARAM_KEYS):
        return None
    return canonical_json(
        {
            "channel": item.channel,
            "modelId": item.model_id,
            "outputCount": item.output_count,
            "parameters": item.parameters,
        }
    )


def _finalize_quote_parameters(item: _ValidatedQuoteInput, verified: _VerifiedDriverQuote) -> dict[str, Any]:
    final_params = dict(item.parameters)
    if isinstance(verified.parameters, dict):
        final_params.update(verified.parameters)
    final_params["outputCount"] = verified.output_count
    return final_params


def _can_share_verified_quote(item: _ValidatedQuoteInput, verified: _VerifiedDriverQuote) -> bool:
    if (
        item.channel != "flow_video"
        or item.output_count != 1
        or verified.channel != "flow_video"
        or verified.unit != CHANNEL_TO_UNIT["flow_video"]
        or verified.output_count != 1
        or verified.credits is None
    ):
        return False
    final_params = _finalize_quote_parameters(item, verified)
    if any(k in final_params for k in BATCH_SHARE_FORBIDDEN_PARAM_KEYS):
        return False
    req_core = {k: v for k, v in item.parameters.items() if k != "outputCount"}
    res_core = {k: v for k, v in final_params.items() if k != "outputCount"}
    return canonical_json(req_core) == canonical_json(res_core)


def _ensure_dir(path: pathlib.Path, mode: int = 0o700) -> pathlib.Path:
    path.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(path, mode)
    return path


def _path_within(root: pathlib.Path, candidate: pathlib.Path) -> bool:
    try:
        candidate.resolve(strict=False).relative_to(root.resolve(strict=False))
        return True
    except ValueError:
        return False


def _validate_channel_model(channel: str, model_id: Any) -> str:
    if not isinstance(model_id, str) or not model_id.strip():
        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    cleaned = model_id.strip()
    allowed = FLOW_VIDEO_MODEL_IDS if channel == "flow_video" else FLOW_MUSIC_MODEL_IDS
    if cleaned not in allowed:
        raise ApiHttpError(422, "CAPABILITY_UNAVAILABLE", not_submitted=True)
    return cleaned


def _validate_channel_parameters(channel: str, parameters: Any) -> dict[str, Any]:
    if not isinstance(parameters, dict):
        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    if channel != "flow_video" and any(
        k in parameters for k in ("hdMaxCredits", "imageInputs", "videoMode", "sourceVideoSha256")
    ):
        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
    if channel == "flow_video":
        try:
            image_inputs, video_mode, source_video_sha256 = normalize_flow_video_media_parameters(parameters)
        except ValueError as err:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
        duration = parameters.get("durationSeconds")
        aspect = parameters.get("aspectRatio")
        resolution = parameters.get("resolution")
        audio_mode = parameters.get("audioMode")
        if isinstance(duration, bool) or not isinstance(duration, int) or duration <= 0:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        # 普通文生/参考图沿用已核实单镜 15s / 8s；源视频编辑/延伸支持 <=15s 单镜。
        if video_mode is None:
            if duration not in (FLOW_VIDEO_DURATION_SECONDS, 8):
                raise ApiHttpError(422, "CAPABILITY_UNAVAILABLE", not_submitted=True)
            max_hd_for_duration = FLOW_VIDEO_HD_MAX_CREDITS_BY_DURATION[duration]
        else:
            if duration > FLOW_VIDEO_DURATION_SECONDS:
                raise ApiHttpError(422, "CAPABILITY_UNAVAILABLE", not_submitted=True)
            max_hd_for_duration = max(0, duration - 10)
        # 仅放行已核实单步能力：Omni 1.2 Flash 原生 720p（1080p 另需放大步骤，不混作一步）。
        if (
            aspect not in ("16:9", "9:16")
            or not isinstance(resolution, str)
            or resolution.lower() != "720p"
            or audio_mode not in ("none", "native")
        ):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        hd_max_credits: int | None = None
        if "hdMaxCredits" in parameters:
            raw_hd = parameters.get("hdMaxCredits")
            if (
                isinstance(raw_hd, bool)
                or not isinstance(raw_hd, int)
                or raw_hd < 0
                or raw_hd > max_hd_for_duration
            ):
                raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
            hd_max_credits = raw_hd
        normalized = dict(parameters)
        normalized["resolution"] = "720p"
        if hd_max_credits is not None:
            normalized["hdMaxCredits"] = hd_max_credits
        if image_inputs is not None:
            normalized["imageInputs"] = image_inputs
        if video_mode is not None and source_video_sha256 is not None:
            normalized["videoMode"] = video_mode
            normalized["sourceVideoSha256"] = source_video_sha256
        return normalized
    if channel == "flow_music":
        fmt = parameters.get("format")
        if fmt not in ("wav", "mp3"):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        duration = parameters.get("durationSeconds")
        if duration is not None and (
            isinstance(duration, bool) or not isinstance(duration, int) or not (5 <= duration <= 300)
        ):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        instrumental = parameters.get("instrumental")
        if instrumental is not None and not isinstance(instrumental, bool):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        return dict(parameters)
    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)


# --- Core Stateful Service (Reuses TaskLedger + Single-Account Lock) ------------------------


class FlowBrowserApiService:
    """Transactional coordinator bridging local UDS HTTP endpoints to `FlowUiDriver`."""

    def __init__(
        self,
        *,
        ledger: TaskLedger,
        driver: FlowUiDriver,
        media_root: pathlib.Path,
        lock_path: pathlib.Path | None = None,
        clock: Any = utc_now_iso,
        quote_ttl_seconds: int = DEFAULT_QUOTE_TTL_SECONDS,
        probe_timeout_s: float = FLOW_FFPROBE_TIMEOUT_S,
    ) -> None:
        self.ledger = ledger
        self.driver = driver
        self.media_root = _ensure_dir(media_root.resolve(), 0o700)
        self.lock_path = lock_path or (ledger.db_path.parent / "flow-account.lock")
        self.clock = clock
        self.quote_ttl_seconds = quote_ttl_seconds
        self.probe_timeout_s = probe_timeout_s
        self._thread_lock = threading.Lock()
        self._last_cleanup_monotonic = time.monotonic()
        self._last_rss_check_monotonic = 0.0
        self._last_browser_recycle_monotonic = 0.0
        self._init_quotes_table()
        self._cleanup_stale_staging()

    def _mark_submitting_and_overlap_locked(
        self,
        *,
        attempt_id: str,
        channel: str,
    ) -> dict[str, Any]:
        """在账号锁内单事务置 submitting，并仅对同积分池（同 kind）且有可靠活跃在途证据的双方标记 balanceOverlap。

        - 绝不跨 flow_video / flow_music 独立积分池污染；
        - 历史无标记长期 unknown 不计入活跃交错源，绝不重置、重发或回写无关历史单；
        - 仅抑制被污染的单笔 observedBalanceDelta / creditsSpent，保留原始余额观测与报价。
        """
        now_iso = utc_now_iso()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            current_row = conn.execute(
                "SELECT * FROM external_tasks WHERE task_id = ?",
                (attempt_id,),
            ).fetchone()
            if current_row is None:
                raise KeyError(f"Task not found in ledger: {attempt_id}")

            active_others = conn.execute(
                """
                SELECT task_id, external_meta_json
                FROM external_tasks
                WHERE task_id != ?
                  AND kind = ?
                  AND status IN (?, ?, ?)
                """,
                (attempt_id, channel, *ACTIVE_OVERLAP_STATUSES),
            ).fetchall()

            current_meta = json.loads(current_row["external_meta_json"] or "{}")
            if active_others:
                current_meta = _strip_derived_balance_delta(current_meta)
                current_meta["balanceOverlap"] = True
                other_updates: list[tuple[str, str, str]] = []
                for other in active_others:
                    other_meta = _strip_derived_balance_delta(json.loads(other["external_meta_json"] or "{}"))
                    other_meta["balanceOverlap"] = True
                    other_updates.append((canonical_json(other_meta), now_iso, other["task_id"]))
                conn.executemany(
                    "UPDATE external_tasks SET external_meta_json = ?, updated_at = ? WHERE task_id = ?",
                    other_updates,
                )

            conn.execute(
                "UPDATE external_tasks SET status = 'submitting', external_meta_json = ?, updated_at = ? WHERE task_id = ?",
                (canonical_json(current_meta), now_iso, attempt_id),
            )
            updated = conn.execute(
                "SELECT * FROM external_tasks WHERE task_id = ?",
                (attempt_id,),
            ).fetchone()
            conn.execute("COMMIT")
            assert updated is not None
            return self.ledger._decode_row(updated)
        except BaseException:
            with contextlib.suppress(sqlite3.Error):
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def _cleanup_stale_staging(self) -> None:
        """Remove leftover binary-upload temp files in `.staging/` after an abrupt restart."""
        staging_dir = self.media_root / ".staging"
        if not staging_dir.is_dir() or staging_dir.is_symlink():
            return
        for entry in staging_dir.iterdir():
            if entry.is_file() and not entry.is_symlink():
                with contextlib.suppress(OSError):
                    entry.unlink()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.ledger.db_path), timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=10000")
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _init_quotes_table(self) -> None:
        conn = self._connect()
        try:
            conn.execute(QUOTES_TABLE)
            # 旧表的 NOT NULL 无法表达会员未标价。保留旧报价、到期时间和已消费的幂等绑定。
            conn.execute("BEGIN IMMEDIATE")
            if any(r["name"] == "credits" and r["notnull"] for r in conn.execute("PRAGMA table_info(flow_quotes)")):
                conn.execute("ALTER TABLE flow_quotes RENAME TO flow_quotes_priced")
                conn.execute(QUOTES_TABLE)
                conn.execute("INSERT INTO flow_quotes SELECT * FROM flow_quotes_priced")
                conn.execute("DROP TABLE flow_quotes_priced")
            conn.execute(QUOTES_INDEX)
            conn.execute("COMMIT")
        finally:
            conn.close()

    @contextlib.contextmanager
    def _account_lock(self) -> Iterator[None]:
        """Serialize both Flow video and Flow music on the single Chromium Google account."""
        _ensure_dir(self.lock_path.parent, 0o700)
        with self._thread_lock:
            fd = os.open(str(self.lock_path), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    # -- POST /quote & POST /quotes/batch --

    def _invoke_driver_quote_locked(
        self,
        item: _ValidatedQuoteInput,
        *,
        log_context: str = "handle_quote",
    ) -> _VerifiedDriverQuote:
        req = UiQuoteRequest(
            channel=item.channel,
            model_id=item.model_id,
            prompt=item.prompt,
            parameters=dict(item.parameters),
            output_count=item.output_count,
        )
        try:
            result = self.driver.quote(req)
        except UiDriverError as err:
            status = PRE_SUBMIT_ERROR_STATUS.get(err.code, 503)
            state = (
                "auth_required"
                if err.code == "AUTH_REQUIRED"
                else "quote_unavailable"
                if err.code in ("QUOTE_UNAVAILABLE", "PRICE_UNAVAILABLE")
                else None
            )
            hint = _allowed_capability_hint(err)
            extra = {"capabilityHint": hint} if hint is not None else None
            raise ApiHttpError(status, err.code, state=state, not_submitted=True, extra=extra) from err
        except Exception as err:
            _log_sanitized_exception(log_context, err)
            raise ApiHttpError(503, "BROWSER_UNAVAILABLE", not_submitted=True) from err

        credits = _parse_finite_non_neg(result.credits)
        real_count = _parse_output_count(result.output_count)
        observed_balance = _parse_finite_non_neg(result.observed_balance)
        unpriced = (
            item.channel == "flow_music"
            and result.credits is None
            and real_count == item.output_count == 1
            and observed_balance is not None
            and observed_balance > 0
        )
        if (
            result.channel != item.channel
            or result.unit != item.expected_unit
            or (credits is None and not unpriced)
            or real_count is None
        ):
            raise ApiHttpError(422, "QUOTE_UNAVAILABLE", state="quote_unavailable", not_submitted=True)

        return _VerifiedDriverQuote(
            channel=item.channel,
            unit=item.expected_unit,
            credits=credits,
            output_count=real_count,
            observed_balance=observed_balance,
            parameters=dict(result.parameters) if isinstance(result.parameters, dict) else None,
            quote_id=_parse_opaque_id(result.quote_id),
            expires_at=result.expires_at,
        )

    def _persist_verified_quotes(
        self,
        entries: list[tuple[_ValidatedQuoteInput, _VerifiedDriverQuote, bool]],
        *,
        include_batch_binding: bool,
    ) -> list[dict[str, Any]]:
        now_iso = str(self.clock())
        now_dt = _parse_iso_utc(now_iso) or dt.datetime.now(dt.timezone.utc)
        now_utc_iso = now_dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")

        rows_to_insert: list[tuple[Any, ...]] = []
        payloads: list[dict[str, Any]] = []
        used_quote_ids: set[str] = set()

        for item, verified, is_shared_reuse in entries:
            expires_dt = _parse_iso_utc(verified.expires_at) if verified.expires_at is not None else None
            if expires_dt is None:
                expires_dt = now_dt + dt.timedelta(seconds=self.quote_ttl_seconds)
            expires_iso = expires_dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")

            final_params = _finalize_quote_parameters(item, verified)
            input_digest = compute_input_digest(
                channel=item.channel,
                model_id=item.model_id,
                prompt=item.prompt,
                parameters=final_params,
            )

            # 批量核价每镜均由侧车生成独立强随机 quoteId（不沿用驱动静态 quote_id），保证跨提案与批内均不可复用。
            quote_id = None if (include_batch_binding or is_shared_reuse) else verified.quote_id
            if quote_id is None or quote_id in used_quote_ids:
                while True:
                    nonce = sha256_bytes(
                        f"{item.channel}:{input_digest}:{now_iso}:{secrets.token_hex(12)}".encode("utf-8")
                    )[:16]
                    candidate = f"qt-{nonce}"
                    if candidate not in used_quote_ids:
                        quote_id = candidate
                        break
            used_quote_ids.add(quote_id)

            rows_to_insert.append(
                (
                    quote_id,
                    item.channel,
                    item.expected_unit,
                    item.model_id,
                    item.prompt,
                    canonical_json(final_params),
                    input_digest,
                    verified.output_count,
                    float(verified.credits) if verified.credits is not None else None,
                    float(verified.observed_balance) if verified.observed_balance is not None else None,
                    now_iso,
                    expires_iso,
                )
            )

            payload: dict[str, Any] = {
                "channel": item.channel,
                "quoteId": quote_id,
                "credits": verified.credits,
                "unit": item.expected_unit,
                "outputCount": verified.output_count,
                "parameters": final_params,
                "expiresAt": expires_iso,
            }
            if verified.observed_balance is not None:
                payload["observedBalance"] = verified.observed_balance
            if include_batch_binding:
                payload["itemId"] = item.item_id
                payload["inputDigest"] = input_digest
            payloads.append(payload)

        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "DELETE FROM flow_quotes WHERE used_by_attempt_id IS NULL AND expires_at < ?",
                (now_utc_iso,),
            )
            conn.executemany(
                """
                INSERT INTO flow_quotes(
                    quote_id, channel, unit, model_id, prompt, parameters_json,
                    input_digest, output_count, credits, observed_balance,
                    quoted_at, expires_at, used_by_attempt_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
                """,
                rows_to_insert,
            )
            conn.execute("COMMIT")
        except BaseException:
            with contextlib.suppress(sqlite3.Error):
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

        self._maybe_cleanup_expired_artifacts()
        return payloads

    def handle_quote(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        item = _parse_quote_input(body, require_item_id=False)
        with self._account_lock():
            verified = self._invoke_driver_quote_locked(item, log_context="handle_quote")
        payloads = self._persist_verified_quotes([(item, verified, False)], include_batch_binding=False)
        return 200, payloads[0]

    def handle_quote_batch(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        started = time.monotonic()
        if not isinstance(body, dict) or set(body.keys()) != {"items"}:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        raw_items = body.get("items")
        if not isinstance(raw_items, list) or not (1 <= len(raw_items) <= MAX_QUOTE_BATCH_ITEMS):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

        # 全量前置校验：任一项参数非法或 itemId 重复，零网页调用直接拒绝。
        validated_items: list[_ValidatedQuoteInput] = []
        seen_item_ids: set[str] = set()
        for raw_item in raw_items:
            if not isinstance(raw_item, dict):
                raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
            parsed = _parse_quote_input(raw_item, require_item_id=True)
            assert parsed.item_id is not None
            if parsed.item_id in seen_item_ids:
                raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
            seen_item_ids.add(parsed.item_id)
            validated_items.append(parsed)

        # 仅在本次请求栈内按纯文本 flow_video x1 同规格共享一次网页实测，绝不跨提案缓存。
        shared_by_spec: dict[str, _VerifiedDriverQuote] = {}
        distinct_groups: set[str] = set()
        entries: list[tuple[_ValidatedQuoteInput, _VerifiedDriverQuote, bool]] = []
        driver_calls = 0
        shared_hits = 0

        try:
            with self._account_lock():
                for idx, item in enumerate(validated_items):
                    share_key = _batch_share_spec_key(item)
                    distinct_groups.add(share_key if share_key is not None else f"unshared:{idx}")
                    if share_key is not None and share_key in shared_by_spec:
                        entries.append((item, shared_by_spec[share_key], True))
                        shared_hits += 1
                        continue
                    verified = self._invoke_driver_quote_locked(item, log_context="handle_quote_batch")
                    driver_calls += 1
                    if share_key is not None and _can_share_verified_quote(item, verified):
                        shared_by_spec[share_key] = verified
                    entries.append((item, verified, False))

            payloads = self._persist_verified_quotes(entries, include_batch_binding=True)
        except ApiHttpError as err:
            duration_ms = int((time.monotonic() - started) * 1000)
            _log_quote_batch_diagnostics(
                status="error",
                code=err.code,
                items=len(validated_items),
                groups=len(distinct_groups),
                driver_calls=driver_calls,
                shared=shared_hits,
                duration_ms=duration_ms,
            )
            raise

        duration_ms = int((time.monotonic() - started) * 1000)
        _log_quote_batch_diagnostics(
            status="ok",
            items=len(validated_items),
            groups=len(distinct_groups),
            driver_calls=driver_calls,
            shared=shared_hits,
            duration_ms=duration_ms,
        )
        return 200, {
            "quotes": payloads,
            "diagnostics": {
                "itemCount": len(validated_items),
                "groupCount": len(distinct_groups),
                "driverCalls": driver_calls,
                "sharedHits": shared_hits,
                "durationMs": duration_ms,
            },
        }

    # -- POST /tasks --

    def handle_create_task(
        self,
        body: dict[str, Any],
        *,
        staged_source_video: tuple[pathlib.Path, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        attempt_id = _parse_opaque_id(body.get("attemptId"))
        channel = body.get("channel")
        if not attempt_id or channel not in CHANNEL_TO_UNIT:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        expected_unit = CHANNEL_TO_UNIT[channel]
        if body.get("unit") != expected_unit:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        if any(k in body for k in FORBIDDEN_JSON_TASK_VIDEO_FIELDS):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

        model_id = _validate_channel_model(channel, body.get("modelId"))
        prompt = body.get("prompt")
        quote_id = _parse_opaque_id(body.get("quoteId"))
        max_credits = _parse_finite_non_neg(body.get("maxCredits"))
        if (
            not isinstance(prompt, str)
            or not prompt.strip()
            or len(prompt) > 20_000
            or not quote_id
            or (max_credits is None and not (channel == "flow_music" and "maxCredits" in body and body["maxCredits"] is None))
        ):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        prompt = prompt.strip()
        parameters = _validate_channel_parameters(channel, body.get("parameters"))
        image_inputs: list[dict[str, str]] | None = None
        video_mode: str | None = None
        source_video_sha256: str | None = None
        if channel == "flow_video":
            image_inputs, video_mode, source_video_sha256 = normalize_flow_video_media_parameters(parameters)

        # 严格校验传输形态与媒体参数绑定：有源视频仅允许 binary framing，且绝不与图片混用。
        if video_mode is not None:
            if (
                channel != "flow_video"
                or staged_source_video is None
                or body.get("images") is not None
                or staged_source_video[1] != source_video_sha256
            ):
                raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        elif staged_source_video is not None:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

        parameters["modelId"] = model_id
        output_count = _parse_output_count(body.get("outputCount", parameters.get("outputCount", 1)))
        if output_count is None:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        parameters["outputCount"] = output_count
        input_digest = compute_input_digest(
            channel=channel, model_id=model_id, prompt=prompt, parameters=parameters
        )

        # 1. 先检查账本幂等键（attemptId）：已有记录绝不再触发第二次点击生成！
        existing = self.ledger.get(attempt_id)
        if existing is not None:
            return self._replay_existing_task(
                existing,
                channel=channel,
                unit=expected_unit,
                quote_id=quote_id,
                input_digest=input_digest,
                output_count=output_count,
            )

        # 2. 解码并校验图片输入（必须与 parameters.imageInputs 顺序、role、SHA-256 逐项一致且总原始字节 <= 40 MiB）
        raw_images = body.get("images")
        decoded_images: list[tuple[str, str, bytes, str]] = []
        if image_inputs is not None:
            if (
                channel != "flow_video"
                or not isinstance(raw_images, list)
                or len(raw_images) != len(image_inputs)
                or len(raw_images) > MAX_IMAGES_PER_TASK
            ):
                raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
            total_image_bytes = 0
            for idx, item in enumerate(raw_images):
                if not isinstance(item, dict):
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                role = item.get("role")
                mime = item.get("mimeType")
                b64 = item.get("dataBase64")
                if (
                    role not in ALLOWED_IMAGE_ROLES
                    or role != image_inputs[idx]["role"]
                    or mime not in ALLOWED_IMAGE_MIMES
                    or not isinstance(b64, str)
                    or not b64
                ):
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                try:
                    raw_bytes = base64.b64decode(b64, validate=True)
                except (binascii.Error, ValueError) as err:
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
                if not raw_bytes:
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                total_image_bytes += len(raw_bytes)
                if len(raw_bytes) > MAX_IMAGE_BYTES or total_image_bytes > MAX_TOTAL_IMAGE_BYTES:
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                actual_sha = sha256_bytes(raw_bytes)
                if actual_sha != image_inputs[idx]["sha256"]:
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                decoded_images.append((role, mime, raw_bytes, actual_sha))
        elif raw_images is not None:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

        # 3. 串行锁内复核报价归属 + 真实点击前原子落账 `submitting`
        with self._account_lock():
            existing = self.ledger.get(attempt_id)
            if existing is not None:
                return self._replay_existing_task_locked(
                    existing,
                    channel=channel,
                    unit=expected_unit,
                    quote_id=quote_id,
                    input_digest=input_digest,
                    output_count=output_count,
                )

            quote_row = self._claim_quote_for_attempt(
                quote_id=quote_id,
                attempt_id=attempt_id,
                channel=channel,
                unit=expected_unit,
                model_id=model_id,
                input_digest=input_digest,
                output_count=output_count,
                max_credits=max_credits,
            )

            attempt_dir = _ensure_dir(self.media_root / attempt_id, 0o700)
            input_dir = _ensure_dir(attempt_dir / "inputs", 0o700)
            raw_output_dir = _ensure_dir(attempt_dir / "raw", 0o700)
            image_paths: list[tuple[str, pathlib.Path]] = []
            source_video_path: pathlib.Path | None = None
            for idx, (role, mime, raw_bytes, img_sha) in enumerate(decoded_images):
                # 每次落盘附加独立 8 位随机十六进制后缀，保留相同内容摘要/SHA-256 绑定，同时避免重复用图在官方媒体库同名冲突。
                upload_nonce = secrets.token_hex(4)
                img_path = input_dir / f"{idx:02d}_{role}_{img_sha[:8]}_{upload_nonce}{ALLOWED_IMAGE_MIMES[mime]}"
                img_path.write_bytes(raw_bytes)
                with contextlib.suppress(OSError):
                    os.chmod(img_path, 0o600)
                try:
                    verify_media_file(img_path, "image", probe_timeout_s=self.probe_timeout_s)
                except MediaProbeTimeoutError as err:
                    self._release_unused_quote(quote_id, attempt_id)
                    shutil.rmtree(input_dir, ignore_errors=True)
                    raise ApiHttpError(503, "INTERNAL_ERROR", not_submitted=True) from err
                except MediaValidationError as err:
                    self._release_unused_quote(quote_id, attempt_id)
                    shutil.rmtree(input_dir, ignore_errors=True)
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
                image_paths.append((role, img_path))

            if staged_source_video is not None and video_mode is not None and source_video_sha256 is not None:
                staged_path, _ = staged_source_video
                source_video_path = input_dir / f"source_{video_mode}_{source_video_sha256[:8]}.mp4"
                try:
                    os.replace(staged_path, source_video_path)
                    with contextlib.suppress(OSError):
                        os.chmod(source_video_path, 0o600)
                    facts = verify_media_file(source_video_path, "video", probe_timeout_s=self.probe_timeout_s)
                except MediaProbeTimeoutError as err:
                    self._release_unused_quote(quote_id, attempt_id)
                    shutil.rmtree(input_dir, ignore_errors=True)
                    raise ApiHttpError(503, "INTERNAL_ERROR", not_submitted=True) from err
                except (MediaValidationError, OSError) as err:
                    self._release_unused_quote(quote_id, attempt_id)
                    shutil.rmtree(input_dir, ignore_errors=True)
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err

                has_ffprobe = shutil.which("ffprobe") is not None
                dur_ms = facts.get("duration_ms")
                video_dur_ms = facts.get("video_duration_ms")
                width = facts.get("width")
                height = facts.get("height")
                dur_valid = isinstance(dur_ms, int) and not isinstance(dur_ms, bool) and 1 <= dur_ms <= MAX_SOURCE_VIDEO_DURATION_MS
                video_dur_valid = (
                    isinstance(video_dur_ms, int)
                    and not isinstance(video_dur_ms, bool)
                    and 1 <= video_dur_ms <= MAX_SOURCE_VIDEO_DURATION_MS
                )
                canonical_source_ms = video_dur_ms if video_dur_valid else (dur_ms if (not has_ffprobe and dur_valid) else None)
                expected_req_duration = (
                    source_video_request_duration_seconds(canonical_source_ms)
                    if canonical_source_ms is not None
                    else None
                )
                if (
                    facts.get("mime_type") != "video/mp4"
                    or facts.get("sha256") != source_video_sha256
                    or (dur_ms is not None and not dur_valid)
                    or (video_dur_ms is not None and not video_dur_valid)
                    or (expected_req_duration is not None and parameters.get("durationSeconds") != expected_req_duration)
                    or (
                        has_ffprobe
                        and (
                            not dur_valid
                            or not video_dur_valid
                            or not isinstance(width, int)
                            or width <= 0
                            or not isinstance(height, int)
                            or height <= 0
                        )
                    )
                ):
                    self._release_unused_quote(quote_id, attempt_id)
                    shutil.rmtree(input_dir, ignore_errors=True)
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

            # 实际点击前复用 TaskLedger 建账，并在单事务内原子置 submitting 及标记同积分池活跃交叠双方。
            quoted_credits = quote_row["credits"]
            task_row, created = self.ledger.create_or_get(
                task_id=attempt_id,
                kind=channel,
                idempotency_key=f"flow-attempt:{attempt_id}",
                request={
                    "attemptId": attempt_id,
                    "channel": channel,
                    "unit": expected_unit,
                    "modelId": model_id,
                    "prompt": prompt,
                    "parameters": parameters,
                    "outputCount": output_count,
                    "quoteId": quote_id,
                    "maxCredits": max_credits,
                    "inputDigest": input_digest,
                },
                external_meta={
                    "channel": channel,
                    "unit": expected_unit,
                    "quoteId": quote_id,
                    "outputCount": output_count,
                    "creditsQuoted": quoted_credits,
                    "observedBalanceBefore": quote_row["observed_balance"],
                    "notSubmitted": False,
                },
            )
            if not created:
                shutil.rmtree(input_dir, ignore_errors=True)
                return self._replay_existing_task_locked(
                    task_row,
                    channel=channel,
                    unit=expected_unit,
                    quote_id=quote_id,
                    input_digest=input_digest,
                    output_count=output_count,
                )
            task_row = self._mark_submitting_and_overlap_locked(attempt_id=attempt_id, channel=channel)

            submit_req = UiSubmitRequest(
                attempt_id=attempt_id,
                channel=channel,
                model_id=model_id,
                prompt=prompt,
                parameters=dict(parameters),
                output_count=output_count,
                quote_id=quote_id,
                max_credits=max_credits,
                unit=expected_unit,
                image_paths=tuple(image_paths),
                output_dir=raw_output_dir,
                source_video_path=source_video_path,
            )
            try:
                result = self.driver.submit(submit_req)
            except UiDriverError as err:
                if err.not_submitted:
                    shutil.rmtree(input_dir, ignore_errors=True)
                    self.ledger.update(
                        attempt_id,
                        status="failed",
                        meta_patch={"code": err.code, "notSubmitted": True},
                        error=err.code,
                    )
                    http_status = PRE_SUBMIT_ERROR_STATUS.get(err.code, 422)
                    state = "auth_required" if err.code == "AUTH_REQUIRED" else "failed"
                    hint = _allowed_capability_hint(err)
                    extra: dict[str, Any] = {"attemptId": attempt_id, "channel": channel, "unit": expected_unit}
                    if hint is not None:
                        extra["capabilityHint"] = hint
                    raise ApiHttpError(
                        http_status,
                        err.code,
                        state=state,
                        not_submitted=True,
                        extra=extra,
                    ) from err
                updated = self.ledger.update(
                    attempt_id,
                    status="unknown",
                    meta_patch={"code": err.code, "notSubmitted": False},
                    error=err.code,
                )
                return 202, self._serialize_task(updated)
            except Exception as err:
                # 驱动在点击期间发生未知异常：可能已触发官方生成，必须置 unknown，绝不标记未提交！
                _log_sanitized_exception("handle_create_task", err)
                updated = self.ledger.update(
                    attempt_id,
                    status="unknown",
                    meta_patch={"code": "INTERNAL_ERROR", "notSubmitted": False},
                    error="INTERNAL_ERROR",
                )
                return 202, self._serialize_task(updated)
            finally:
                # 源视频 MP4 体积可达 64 MiB，提交结束后立即清理临时文件（单次提交后仅靠 query 恢复，不再重传）。
                if source_video_path is not None:
                    with contextlib.suppress(OSError):
                        source_video_path.unlink(missing_ok=True)
                    with contextlib.suppress(OSError):
                        if input_dir.is_dir() and not any(input_dir.iterdir()):
                            input_dir.rmdir()

            updated, fresh_stage = self._apply_driver_result(
                task_row, result, raw_output_dir, allow_video_stage=True
            )
            http_status = 200 if updated["status"] in TERMINAL_TASK_STATES else 202
            return http_status, self._serialize_task(updated, flow_video_stage=fresh_stage)

    # -- GET /tasks/{attemptId} --

    def handle_get_task(self, attempt_id: str) -> tuple[int, dict[str, Any]]:
        valid_id = _parse_opaque_id(attempt_id)
        if not valid_id:
            raise ApiHttpError(400, "INVALID_INPUT")
        row = self.ledger.get(valid_id)
        if row is None:
            raise ApiHttpError(404, "TASK_NOT_FOUND")
        if self._is_settled_terminal(row):
            return 200, self._serialize_task(row)
        with self._account_lock():
            fresh = self.ledger.get(valid_id)
            if fresh is None:
                raise ApiHttpError(404, "TASK_NOT_FOUND")
            if self._is_settled_terminal(fresh):
                return 200, self._serialize_task(fresh)
            return 200, self._query_driver_locked(fresh)

    # -- POST /tasks/{attemptId}/cancel --

    def handle_cancel_task(self, attempt_id: str) -> tuple[int, dict[str, Any]]:
        valid_id = _parse_opaque_id(attempt_id)
        if not valid_id:
            raise ApiHttpError(400, "INVALID_INPUT")
        row = self.ledger.get(valid_id)
        if row is None:
            raise ApiHttpError(404, "TASK_NOT_FOUND")
        if self._is_settled_terminal(row):
            return 200, self._serialize_task(row)
        with self._account_lock():
            fresh = self.ledger.get(valid_id)
            if fresh is None:
                raise ApiHttpError(404, "TASK_NOT_FOUND")
            if self._is_settled_terminal(fresh):
                return 200, self._serialize_task(fresh)
            req_data = fresh["request"]
            meta = dict(fresh["external_meta"])
            meta["parameters"] = dict(req_data["parameters"])
            cancel_req = UiCancelRequest(
                attempt_id=fresh["task_id"],
                channel=fresh["kind"],
                unit=meta["unit"],
                task_id=fresh["external_id"],
                meta=meta,
            )
            raw_output_dir = _ensure_dir(self.media_root / fresh["task_id"] / "raw", 0o700)
            try:
                result = self.driver.cancel(cancel_req)
            except UiDriverError as err:
                updated = self.ledger.update(
                    fresh["task_id"],
                    meta_patch={"code": err.code},
                    error=err.code,
                )
                return 200, self._serialize_task(updated)
            except Exception as err:
                _log_sanitized_exception("handle_cancel_task", err)
                updated = self.ledger.update(
                    fresh["task_id"],
                    status="unknown" if fresh["status"] == "submitting" else fresh["status"],
                    meta_patch={"code": "INTERNAL_ERROR"},
                    error="INTERNAL_ERROR",
                )
                return 200, self._serialize_task(updated)

            # 即使取消期间驱动发现已经生成出成品，也诚实按真实状态入库，绝不丢弃或重发；取消路径绝不透传视频阶段信号。
            _ = req_data
            updated, _ = self._apply_driver_result(fresh, result, raw_output_dir, allow_video_stage=False)
            return 200, self._serialize_task(updated)

    # -- GET /tasks/{attemptId}/media --

    def resolve_verified_media(self, attempt_id: str) -> tuple[pathlib.Path, str, str, int]:
        valid_id = _parse_opaque_id(attempt_id)
        if not valid_id:
            raise ApiHttpError(400, "INVALID_INPUT")
        row = self.ledger.get(valid_id)
        if row is None:
            raise ApiHttpError(404, "TASK_NOT_FOUND")
        if row["status"] != "succeeded" or not row["local_file"] or not row["file_sha256"]:
            raise ApiHttpError(404, "MEDIA_UNAVAILABLE")
        media_path = pathlib.Path(row["local_file"])
        if not _path_within(self.media_root, media_path) or not media_path.is_file():
            raise ApiHttpError(404, "MEDIA_UNAVAILABLE")
        content_type = row["external_meta"].get("contentType")
        if content_type not in ALLOWED_MEDIA_CONTENT_TYPES.get(row["kind"], set()):
            raise ApiHttpError(404, "MEDIA_UNAVAILABLE")
        actual_sha = sha256_file(media_path)
        if actual_sha != row["file_sha256"]:
            raise ApiHttpError(500, "MEDIA_UNAVAILABLE")
        return media_path, content_type, actual_sha, media_path.stat().st_size

    # -- Internal helpers --

    def _claim_quote_for_attempt(
        self,
        *,
        quote_id: str,
        attempt_id: str,
        channel: str,
        unit: str,
        model_id: str,
        input_digest: str,
        output_count: int,
        max_credits: int | float | None,
    ) -> dict[str, Any]:
        now_dt = _parse_iso_utc(str(self.clock())) or dt.datetime.now(dt.timezone.utc)
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM flow_quotes WHERE quote_id = ?", (quote_id,)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                raise ApiHttpError(422, "QUOTE_MISMATCH", not_submitted=True)
            if (
                row["channel"] != channel
                or row["unit"] != unit
                or row["model_id"] != model_id
                or row["input_digest"] != input_digest
                or int(row["output_count"]) != output_count
                or (row["credits"] is None) != (max_credits is None)
            ):
                conn.execute("ROLLBACK")
                raise ApiHttpError(422, "QUOTE_MISMATCH", not_submitted=True)
            expires_dt = _parse_iso_utc(row["expires_at"])
            if expires_dt is None or expires_dt <= now_dt:
                conn.execute("ROLLBACK")
                raise ApiHttpError(422, "QUOTE_EXPIRED", not_submitted=True)
            if max_credits is not None and float(row["credits"]) > max_credits:
                conn.execute("ROLLBACK")
                raise ApiHttpError(422, "PRICE_EXCEEDED", not_submitted=True)
            used_by = row["used_by_attempt_id"]
            if used_by is not None and used_by != attempt_id:
                conn.execute("ROLLBACK")
                raise ApiHttpError(409, "CONFLICT", not_submitted=True)
            conn.execute(
                "UPDATE flow_quotes SET used_by_attempt_id = ? WHERE quote_id = ?",
                (attempt_id, quote_id),
            )
            conn.execute("COMMIT")
            return dict(row)
        except BaseException:
            with contextlib.suppress(sqlite3.Error):
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def _release_unused_quote(self, quote_id: str, attempt_id: str) -> None:
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "UPDATE flow_quotes SET used_by_attempt_id = NULL WHERE quote_id = ? AND used_by_attempt_id = ?",
                (quote_id, attempt_id),
            )
            conn.execute("COMMIT")
        finally:
            conn.close()

    def _replay_existing_task(
        self,
        existing: dict[str, Any],
        *,
        channel: str,
        unit: str,
        quote_id: str,
        input_digest: str,
        output_count: int,
    ) -> tuple[int, dict[str, Any]]:
        self._assert_replay_matches(
            existing,
            channel=channel,
            unit=unit,
            quote_id=quote_id,
            input_digest=input_digest,
            output_count=output_count,
        )
        if self._is_settled_terminal(existing):
            return 200, self._serialize_task(existing)
        with self._account_lock():
            fresh = self.ledger.get(existing["task_id"])
            assert fresh is not None
            return self._replay_existing_task_locked(
                fresh,
                channel=channel,
                unit=unit,
                quote_id=quote_id,
                input_digest=input_digest,
                output_count=output_count,
            )

    def _replay_existing_task_locked(
        self,
        existing: dict[str, Any],
        *,
        channel: str,
        unit: str,
        quote_id: str,
        input_digest: str,
        output_count: int,
    ) -> tuple[int, dict[str, Any]]:
        self._assert_replay_matches(
            existing,
            channel=channel,
            unit=unit,
            quote_id=quote_id,
            input_digest=input_digest,
            output_count=output_count,
        )
        if self._is_settled_terminal(existing):
            return 200, self._serialize_task(existing)
        # 已有 attemptId 正在执行或处于 submitting/unknown：绝不再次调用 driver.submit()，仅只读查询！
        return 200, self._query_driver_locked(existing)

    @staticmethod
    def _assert_replay_matches(
        existing: dict[str, Any],
        *,
        channel: str,
        unit: str,
        quote_id: str,
        input_digest: str,
        output_count: int,
    ) -> None:
        req = existing["request"]
        if (
            existing["kind"] != channel
            or req.get("unit") != unit
            or req.get("quoteId") != quote_id
            or req.get("inputDigest") != input_digest
            or req.get("outputCount") != output_count
        ):
            raise ApiHttpError(409, "CONFLICT", not_submitted=False)

    def _is_settled_terminal(self, row: dict[str, Any]) -> bool:
        status = row["status"]
        if status in ("failed", "cancelled"):
            return True
        if status == "succeeded":
            return bool(row["local_file"] and row["file_sha256"] and pathlib.Path(row["local_file"]).is_file())
        return False

    def _query_driver_locked(self, row: dict[str, Any]) -> dict[str, Any]:
        req_data = row["request"]
        meta = dict(row["external_meta"])
        raw_output_dir = _ensure_dir(self.media_root / row["task_id"] / "raw", 0o700)
        query_req = UiQueryRequest(
            attempt_id=row["task_id"],
            channel=row["kind"],
            unit=meta["unit"],
            model_id=str(req_data["modelId"]),
            parameters=dict(req_data["parameters"]),
            task_id=row["external_id"],
            output_dir=raw_output_dir,
            meta=meta,
            prompt=req_data.get("prompt"),
        )
        try:
            result = self.driver.query(query_req)
        except UiDriverError as err:
            next_status = "auth_required" if err.code == "AUTH_REQUIRED" else (
                "unknown" if row["status"] == "submitting" or err.state == "unknown" else row["status"]
            )
            updated = self.ledger.update(
                row["task_id"],
                status=next_status,
                meta_patch={"code": err.code},
                error=err.code,
            )
            return self._serialize_task(updated)
        except Exception as err:
            _log_sanitized_exception("query_driver", err)
            next_status = "unknown" if row["status"] == "submitting" else row["status"]
            updated = self.ledger.update(
                row["task_id"],
                status=next_status,
                meta_patch={"code": "INTERNAL_ERROR"},
                error="INTERNAL_ERROR",
            )
            return self._serialize_task(updated)

        updated, fresh_stage = self._apply_driver_result(
            row, result, raw_output_dir, allow_video_stage=True
        )
        return self._serialize_task(updated, flow_video_stage=fresh_stage)

    def _apply_driver_result(
        self,
        row: dict[str, Any],
        result: UiTaskResult,
        raw_output_dir: pathlib.Path,
        *,
        allow_video_stage: bool = False,
    ) -> tuple[dict[str, Any], str | None]:
        attempt_id = row["task_id"]
        channel = row["kind"]
        state = result.state if result.state in VALID_TASK_STATES else "unknown"
        opaque_task_id = _parse_opaque_id(result.task_id)
        existing_task_id = _parse_opaque_id(row["external_id"])
        code = _normalize_code(result.code)
        balance_overlap = bool(row["external_meta"].get("balanceOverlap"))

        meta_patch: dict[str, Any] = {}
        if code is not None:
            meta_patch["code"] = code
        elif state in ("queued", "submitted", "succeeded"):
            meta_patch["code"] = None
        if result.not_submitted is not None:
            meta_patch["notSubmitted"] = bool(result.not_submitted)

        for field_name, key in (
            ("credits_quoted", "creditsQuoted"),
            ("observed_balance_before", "observedBalanceBefore"),
            ("download_balance_before", "downloadBalanceBefore"),
            ("observed_balance_after", "observedBalanceAfter"),
        ):
            val = _parse_finite_non_neg(getattr(result, field_name))
            if val is not None:
                meta_patch[key] = val

        download_option = _normalize_download_option(result.download_option, channel=channel)
        if download_option is not None:
            meta_patch["downloadOption"] = download_option

        if balance_overlap:
            # 同积分池多镜在途交叠：保留真实原始观测快照，仅抑制单笔余额差额与推算花费并清除旧差。
            meta_patch["balanceOverlap"] = True
            for suppressed_key in OVERLAP_SUPPRESSED_META_KEYS:
                meta_patch[suppressed_key] = None
        else:
            delta = _parse_finite_number(result.observed_balance_delta)
            if delta is not None:
                meta_patch["observedBalanceDelta"] = delta
            else:
                before = meta_patch.get("observedBalanceBefore", row["external_meta"].get("observedBalanceBefore"))
                after = meta_patch.get("observedBalanceAfter", row["external_meta"].get("observedBalanceAfter"))
                if isinstance(before, (int, float)) and isinstance(after, (int, float)):
                    meta_patch["observedBalanceDelta"] = round(after - before, 6)

        local_file: pathlib.Path | None = None
        file_sha256: str | None = None
        if state == "succeeded":
            if result.media_path is None:
                # 驱动宣称 succeeded 但未交付本地文件：降为 unknown，等待后续只读查询取回。
                state = "unknown"
                meta_patch["code"] = "MEDIA_UNAVAILABLE"
            else:
                try:
                    local_file, content_type, file_sha256 = self._ingest_verified_media(
                        attempt_id=attempt_id,
                        channel=channel,
                        parameters=row["request"]["parameters"],
                        source_path=pathlib.Path(result.media_path),
                        allowed_source_dir=raw_output_dir,
                        expected_sha256=row.get("file_sha256"),
                    )
                    meta_patch["contentType"] = content_type
                except MediaProbeTimeoutError:
                    # ffprobe 有界超时不代表文件无效：保留受控暂存文件且绝不判永久 failed，置 unknown 待后续只读重查。
                    state = "unknown"
                    meta_patch["code"] = "MEDIA_UNAVAILABLE"
                except MediaValidationError:
                    # 历史已成功任务重启复原时若文件摘要不符，保留 unknown 明确提示，绝不以异文件覆盖。
                    state = "unknown" if row.get("file_sha256") else "failed"
                    meta_patch["code"] = "MEDIA_UNAVAILABLE"

        # 仅本次新观测、flow_video、submitted、真实同一 taskId 且无错误冲突时才透传阶段信号；绝不写入账本沿用过期标记。
        same_task_id = opaque_task_id is not None and (existing_task_id is None or opaque_task_id == existing_task_id)
        effective_code = meta_patch.get("code")
        fresh_stage = (
            _normalize_flow_video_stage(
                getattr(result, "flow_video_stage", None),
                channel=channel,
                state=state,
                task_id=opaque_task_id,
                code=effective_code,
            )
            if (allow_video_stage and same_task_id and result.not_submitted is not True)
            else None
        )

        updated = self.ledger.update(
            attempt_id,
            status=state,
            external_id=opaque_task_id,
            meta_patch=meta_patch,
            local_file=local_file,
            file_sha256=file_sha256,
            error=meta_patch.get("code") if state in ("failed", "unknown", "auth_required") else None,
        )
        return updated, fresh_stage

    def _ingest_verified_media(
        self,
        *,
        attempt_id: str,
        channel: str,
        parameters: dict[str, Any],
        source_path: pathlib.Path,
        allowed_source_dir: pathlib.Path,
        expected_sha256: str | None = None,
    ) -> tuple[pathlib.Path, str, str]:
        resolved = source_path.resolve()
        if not resolved.is_file():
            raise MediaValidationError("Driver media_path does not exist")
        # 仅接受驱动落在该任务受控目录或媒体根目录内的文件，防止任意路径穿越读取宿主文件。
        if not (_path_within(allowed_source_dir, resolved) or _path_within(self.media_root / attempt_id, resolved)):
            raise MediaValidationError("Driver media_path escapes attempt media root")

        expected_kind = CHANNEL_TO_MEDIA_KIND[channel]
        facts = verify_media_file(resolved, expected_kind, probe_timeout_s=self.probe_timeout_s)
        if expected_sha256 is not None and facts["sha256"] != expected_sha256:
            raise MediaValidationError("Recovered media SHA-256 does not match historical ledger")
        mime_type = str(facts["mime_type"])
        if mime_type not in ALLOWED_MEDIA_CONTENT_TYPES[channel]:
            raise MediaValidationError(f"Unsupported MIME type for {channel}: {mime_type}")
        if channel == "flow_music":
            requested_fmt = parameters.get("format")
            expected_mime = "audio/wav" if requested_fmt == "wav" else "audio/mpeg"
            if mime_type != expected_mime:
                raise MediaValidationError(f"Music format mismatch: expected {expected_mime}, got {mime_type}")

        ext = CONTENT_TYPE_TO_EXT[mime_type]
        dest_dir = _ensure_dir(self.media_root / attempt_id, 0o700)
        dest_path = dest_dir / f"output{ext}"
        tmp_path = dest_dir / f"output{ext}.tmp"
        if resolved != dest_path:
            try:
                tmp_path.unlink(missing_ok=True)
                same_device = resolved.stat().st_dev == dest_dir.stat().st_dev
                if same_device:
                    try:
                        # 同卷优先硬链接 + 原子替换，避免长期占用双份视频磁盘空间且不破坏原 staged 路径。
                        os.link(resolved, tmp_path)
                    except OSError:
                        shutil.copy2(resolved, tmp_path)
                else:
                    shutil.copy2(resolved, tmp_path)
                os.chmod(tmp_path, 0o600)
                os.replace(tmp_path, dest_path)
            except BaseException:
                tmp_path.unlink(missing_ok=True)
                raise
        actual_sha = sha256_file(dest_path)
        if actual_sha != facts["sha256"]:
            dest_path.unlink(missing_ok=True)
            raise MediaValidationError("Post-copy SHA-256 mismatch")
        return dest_path, mime_type, actual_sha

    def cleanup_expired_artifacts(
        self,
        *,
        retention_days: int = DEFAULT_ARTIFACT_RETENTION_DAYS,
    ) -> dict[str, int]:
        """Remove `media/<attempt_id>` and `ui_attempts/*.json` for terminal tasks older than `retention_days`.

        Preserves `tasks.db` ledger rows intact for anti-double-spend and audit history.
        """
        if retention_days < 0:
            raise ValueError(f"retention_days must be >= 0, got {retention_days!r}")
        now_dt = _parse_iso_utc(str(self.clock())) or dt.datetime.now(dt.timezone.utc)
        cutoff_dt = now_dt - dt.timedelta(days=retention_days)
        attempts_dir = (self.ledger.db_path.parent / "ui_attempts").resolve()
        removed_media_dirs = 0
        removed_attempt_files = 0

        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT task_id, updated_at FROM external_tasks WHERE status IN ('succeeded', 'failed', 'cancelled')"
            ).fetchall()
        finally:
            conn.close()

        for row in rows:
            updated_dt = _parse_iso_utc(row["updated_at"])
            if updated_dt is None or updated_dt > cutoff_dt:
                continue
            attempt_id = _parse_opaque_id(row["task_id"])
            if attempt_id is None:
                continue
            media_dir = self.media_root / attempt_id
            if _path_within(self.media_root, media_dir) and media_dir.is_dir():
                shutil.rmtree(media_dir, ignore_errors=True)
                removed_media_dirs += 1
            digest = sha256_bytes(attempt_id.encode("utf-8"))[:28]
            meta_file = attempts_dir / f"{digest}.json"
            if _path_within(attempts_dir, meta_file) and meta_file.is_file():
                with contextlib.suppress(OSError):
                    meta_file.unlink()
                    removed_attempt_files += 1

        removed_download_files = 0
        dl_dir = getattr(self.driver, "_browser_downloads_dir", None)
        if isinstance(dl_dir, pathlib.Path) and dl_dir.is_dir() and not dl_dir.is_symlink():
            dl_cutoff_ts = (now_dt - dt.timedelta(hours=24 if retention_days > 0 else 0)).timestamp()
            for entry in dl_dir.iterdir():
                if not entry.is_file() or entry.is_symlink():
                    continue
                if entry.name.startswith(".") or entry.name.endswith((".crdownload", ".part", ".tmp")):
                    continue
                try:
                    if entry.stat().st_mtime <= dl_cutoff_ts:
                        entry.unlink()
                        removed_download_files += 1
                except OSError:
                    continue

        self._last_cleanup_monotonic = time.monotonic()
        summary = {
            "removed_media_dirs": removed_media_dirs,
            "removed_attempt_files": removed_attempt_files,
        }
        if removed_download_files > 0:
            summary["removed_download_files"] = removed_download_files
        return summary

    def _maybe_cleanup_expired_artifacts(self) -> None:
        if time.monotonic() - self._last_cleanup_monotonic < ARTIFACT_CLEANUP_INTERVAL_SECONDS:
            return
        self.cleanup_expired_artifacts()

    @staticmethod
    def _chromium_rss_mib() -> float | None:
        proc_root = pathlib.Path("/proc")
        if not proc_root.is_dir():
            return None
        total_kib = 0
        matched = 0
        for entry in proc_root.iterdir():
            if not entry.name.isdigit():
                continue
            try:
                comm = (entry / "comm").read_text(encoding="utf-8", errors="ignore").strip().lower()
                if "chrom" not in comm:
                    continue
                status_txt = (entry / "status").read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for line in status_txt.splitlines():
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        total_kib += int(parts[1])
                        matched += 1
                    break
        return (total_kib / 1024.0) if matched > 0 else None

    def maybe_recycle_idle_high_rss_browser(
        self,
        *,
        threshold_mib: float | None = None,
        rss_probe: Any = None,
        graceful_close_fn: Any = None,
        force_check: bool = False,
    ) -> dict[str, Any]:
        """当侧车完全空闲且 Chromium 总 RSS 超过高水位时，通过 SIGHUP 优雅刷盘重启 Chromium 释放多日碎片。"""
        if threshold_mib is None:
            raw_thresh = (os.environ.get("FLOW_BROWSER_IDLE_RECYCLE_RSS_MIB") or "1400").strip()
            try:
                threshold_mib = float(raw_thresh)
            except ValueError:
                threshold_mib = 1400.0
        if threshold_mib <= 0:
            return {"recycled": False, "reason": "disabled"}

        now_mono = time.monotonic()
        if not force_check:
            if (now_mono - self._last_rss_check_monotonic) < 60.0:
                return {"recycled": False, "reason": "check_throttled"}
            if self._last_browser_recycle_monotonic > 0.0 and (now_mono - self._last_browser_recycle_monotonic) < 600.0:
                return {"recycled": False, "reason": "cooldown"}
        self._last_rss_check_monotonic = now_mono

        rss_mib = rss_probe() if callable(rss_probe) else self._chromium_rss_mib()
        if rss_mib is None or rss_mib < threshold_mib:
            return {"recycled": False, "reason": "below_threshold", "rss_mib": rss_mib}

        profile_dir = getattr(self.driver, "_profile_dir", None)
        if not isinstance(profile_dir, pathlib.Path):
            return {"recycled": False, "reason": "no_profile_dir", "rss_mib": rss_mib}

        if not self._thread_lock.acquire(blocking=False):
            return {"recycled": False, "reason": "busy_lock", "rss_mib": rss_mib}
        try:
            _ensure_dir(self.lock_path.parent, 0o700)
            fd = os.open(str(self.lock_path), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return {"recycled": False, "reason": "busy_flock", "rss_mib": rss_mib}
                try:
                    # 仍有近期非终态任务或在途高清下载时绝不打断浏览器。
                    pending_video = getattr(self.driver, "_pending_video_path", None)
                    if isinstance(pending_video, pathlib.Path) and pending_video.exists():
                        return {"recycled": False, "reason": "pending_video_download", "rss_mib": rss_mib}
                    now_dt = _parse_iso_utc(str(self.clock())) or dt.datetime.now(dt.timezone.utc)
                    active_cutoff = (now_dt - dt.timedelta(minutes=30)).isoformat().replace("+00:00", "Z")
                    conn = self._connect()
                    try:
                        active_cnt = int(
                            conn.execute(
                                """
                                SELECT COUNT(*) FROM external_tasks
                                WHERE status NOT IN ('succeeded', 'failed', 'cancelled')
                                  AND updated_at >= ?
                                """,
                                (active_cutoff,),
                            ).fetchone()[0]
                        )
                    finally:
                        conn.close()
                    if active_cnt > 0:
                        return {"recycled": False, "reason": "active_tasks", "rss_mib": rss_mib}

                    close_fn = graceful_close_fn
                    if close_fn is None:
                        p0_mod = importlib.import_module("scripts.flow_browser_p0")
                        close_fn = p0_mod.graceful_close_browser
                    res = close_fn(profile_dir=profile_dir, timeout_s=10.0)
                    self._last_browser_recycle_monotonic = time.monotonic()
                    print(
                        f"[flow-browser-api] idle high-RSS browser recycle rss_mib={rss_mib:.1f} threshold_mib={threshold_mib:.1f} result={res}",
                        file=sys.stderr,
                        flush=True,
                    )
                    return {"recycled": True, "rss_mib": rss_mib, "result": res}
                finally:
                    fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)
        finally:
            self._thread_lock.release()

    @staticmethod
    def _serialize_task(
        row: dict[str, Any],
        *,
        flow_video_stage: str | None = None,
    ) -> dict[str, Any]:
        meta = row["external_meta"]
        raw_status = row["status"]
        # `submitting` / `prepared` 是侧车内部落账态，对外一律映射为 `unknown`（绝不向 Frame 暴露未落定细节）
        public_state = raw_status if raw_status in VALID_TASK_STATES else "unknown"
        balance_overlap = bool(meta.get("balanceOverlap"))
        payload: dict[str, Any] = {
            "attemptId": row["task_id"],
            "channel": row["kind"],
            "state": public_state,
            "unit": meta["unit"],
        }
        opaque_task_id = _parse_opaque_id(row["external_id"])
        if opaque_task_id is not None:
            payload["taskId"] = opaque_task_id
        # 旧驱动会把报价或账户余额差写进 creditsSpent；现有账本没有逐单扣费来源。
        # 同积分池交叠（balanceOverlap=True）保留原始余额观测，但严禁输出单笔 observedBalanceDelta。
        for key in (
            "creditsQuoted",
            "observedBalanceBefore",
            "downloadBalanceBefore",
            "observedBalanceAfter",
            "observedBalanceDelta",
            "contentType",
            "notSubmitted",
        ):
            if balance_overlap and key == "observedBalanceDelta":
                continue
            val = meta.get(key)
            if val is not None:
                payload[key] = val
        if balance_overlap:
            payload["balanceOverlap"] = True
        download_option = _normalize_download_option(meta.get("downloadOption"), channel=row["kind"])
        if download_option is not None:
            payload["downloadOption"] = download_option
        code = _normalize_code(meta.get("code"))
        if code is not None:
            payload["code"] = code
        verified_stage = _normalize_flow_video_stage(
            flow_video_stage,
            channel=row["kind"],
            state=public_state,
            task_id=opaque_task_id,
            code=code,
        )
        if verified_stage is not None:
            payload["flowVideoStage"] = verified_stage
        if row["status"] == "succeeded" and row["file_sha256"]:
            payload["mediaSha256"] = row["file_sha256"]
        return payload


# --- Local Unix Domain Socket HTTP/1.1 Server -----------------------------------------------


class _FlowUdsHttpServer(socketserver.ThreadingUnixStreamServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        socket_path: pathlib.Path,
        service: FlowBrowserApiService,
        socket_mode: int = 0o666,
        max_concurrent_connections: int = MAX_CONCURRENT_UDS_CONNECTIONS,
    ) -> None:
        self.socket_path = socket_path
        self.service = service
        self._conn_semaphore = threading.BoundedSemaphore(max(1, int(max_concurrent_connections)))
        _ensure_dir(socket_path.parent, 0o755)
        if socket_path.exists():
            st = socket_path.lstat()
            if not stat.S_ISSOCK(st.st_mode):
                raise RuntimeError(f"Refusing to overwrite non-socket path: {socket_path}")
            socket_path.unlink()
        super().__init__(str(socket_path), _FlowUdsRequestHandler)
        os.chmod(socket_path, socket_mode)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._conn_semaphore.acquire(timeout=5.0):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._conn_semaphore.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._conn_semaphore.release()

    def server_close(self) -> None:
        super().server_close()
        with contextlib.suppress(OSError):
            if self.socket_path.exists() and stat.S_ISSOCK(self.socket_path.lstat().st_mode):
                self.socket_path.unlink()


class _FlowUdsRequestHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = UDS_REQUEST_TIMEOUT_SECONDS
    server: _FlowUdsHttpServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # 禁止打印可能含业务参数的请求日志，保持静默。
        return

    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        # 先序列化再写回 UDS，确保非写回阶段的序列化异常仍按 500 处理。
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)
        except _UDS_RESPONSE_DISCONNECT_ERRORS as err:
            self.close_connection = True
            _log_response_disconnect("send_json", err)

    def _send_media_file(
        self,
        media_path: pathlib.Path,
        content_type: str,
        sha_hex: str,
        size_bytes: int,
    ) -> None:
        # 本地文件打开与读取留在断连捕获之外，避免吞掉本地磁盘 IO 异常。
        with media_path.open("rb") as fh:
            try:
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(size_bytes))
                self.send_header("X-Media-Sha256", sha_hex)
                self.send_header("Connection", "close")
                self.end_headers()
            except _UDS_RESPONSE_DISCONNECT_ERRORS as err:
                self.close_connection = True
                _log_response_disconnect("send_media", err)
                return
            while chunk := fh.read(65536):
                try:
                    self.wfile.write(chunk)
                except _UDS_RESPONSE_DISCONNECT_ERRORS as err:
                    self.close_connection = True
                    _log_response_disconnect("send_media", err)
                    return

    def _content_length(self, max_bytes: int) -> int:
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            return 0
        try:
            length = int(length_header)
        except ValueError as err:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
        if length < 0 or length > max_bytes:
            raise ApiHttpError(413, "INVALID_INPUT", not_submitted=True)
        return length

    def _read_exact(self, length: int) -> bytes:
        if length <= 0:
            return b""
        buf = bytearray()
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
            buf.extend(chunk)
            remaining -= len(chunk)
        return bytes(buf)

    def _drain_stream(self, remaining: int) -> None:
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)

    def _read_json(self, max_bytes: int) -> dict[str, Any]:
        length = self._content_length(max_bytes)
        raw = self._read_exact(length) if length > 0 else b""
        if not raw.strip():
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as err:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
        if not isinstance(parsed, dict):
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        return parsed

    def _read_binary_task(self) -> tuple[dict[str, Any], pathlib.Path, str]:
        if self.headers.get("Transfer-Encoding") is not None:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        if self.headers.get("Content-Length") is None:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        total_len = self._content_length(MAX_TASK_BODY_BYTES)
        if total_len <= 0:
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

        meta_header = self.headers.get("X-Frame-Metadata-Length")
        if meta_header is None:
            self._drain_stream(total_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        try:
            meta_len = int(meta_header.strip())
        except ValueError as err:
            self._drain_stream(total_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
        if meta_len > MAX_BINARY_METADATA_BYTES:
            self._drain_stream(total_len)
            raise ApiHttpError(413, "INVALID_INPUT", not_submitted=True)
        if meta_len <= 0 or meta_len >= total_len:
            self._drain_stream(total_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        video_len = total_len - meta_len
        if video_len < 32:
            self._drain_stream(total_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

        meta_raw = self._read_exact(meta_len)
        try:
            body = json.loads(meta_raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as err:
            self._drain_stream(video_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
        if not isinstance(body, dict) or any(k in body for k in FORBIDDEN_BINARY_META_FIELDS):
            self._drain_stream(video_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        if body.get("channel") != "flow_video":
            self._drain_stream(video_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        try:
            _, video_mode, expected_sha = normalize_flow_video_media_parameters(body.get("parameters"))
        except ValueError as err:
            self._drain_stream(video_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True) from err
        if video_mode is None or expected_sha is None:
            self._drain_stream(video_len)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)

        # 流式写盘并增量计算 SHA-256，绝不在内存中整包缓冲或 Base64 源视频。
        staging_dir = _ensure_dir(self.server.service.media_root / ".staging", 0o700)
        staged_path = staging_dir / f"src-{time.time_ns()}-{os.urandom(6).hex()}.mp4"
        hasher = hashlib.sha256()
        remaining = video_len
        fd = os.open(str(staged_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            with os.fdopen(fd, "wb") as out:
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                    hasher.update(chunk)
                    out.write(chunk)
                    remaining -= len(chunk)
        except BaseException:
            with contextlib.suppress(OSError):
                staged_path.unlink(missing_ok=True)
            raise

        actual_sha = hasher.hexdigest()
        if actual_sha != expected_sha:
            with contextlib.suppress(OSError):
                staged_path.unlink(missing_ok=True)
            raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
        return body, staged_path, actual_sha

    def _dispatch(self, method: str) -> None:
        parsed_url = urllib.parse.urlsplit(self.path)
        route = parsed_url.path
        try:
            if method == "GET" and route == "/health":
                self._send_json(200, {"status": "ok", "transport": "unix"})
                with contextlib.suppress(Exception):
                    self.server.service._maybe_cleanup_expired_artifacts()
                    self.server.service.maybe_recycle_idle_high_rss_browser()
                return
            if method == "POST" and route == "/quote":
                ctype = (self.headers.get("Content-Type") or "application/json").split(";", 1)[0].strip().lower()
                if ctype != "application/json" or self.headers.get("X-Frame-Metadata-Length") is not None:
                    length = self._content_length(MAX_QUOTE_BODY_BYTES)
                    if length > 0:
                        self._drain_stream(length)
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                body = self._read_json(MAX_QUOTE_BODY_BYTES)
                status, reply = self.server.service.handle_quote(body)
                self._send_json(status, reply)
                return
            if method == "POST" and route == "/quotes/batch":
                ctype = (self.headers.get("Content-Type") or "application/json").split(";", 1)[0].strip().lower()
                if ctype != "application/json" or self.headers.get("X-Frame-Metadata-Length") is not None:
                    length = self._content_length(MAX_QUOTE_BATCH_BODY_BYTES)
                    if length > 0:
                        self._drain_stream(length)
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                body = self._read_json(MAX_QUOTE_BATCH_BODY_BYTES)
                status, reply = self.server.service.handle_quote_batch(body)
                self._send_json(status, reply)
                return
            if method == "POST" and route == "/tasks":
                ctype = (self.headers.get("Content-Type") or "application/json").split(";", 1)[0].strip().lower()
                if ctype == "application/octet-stream":
                    body, staged_path, actual_sha = self._read_binary_task()
                    try:
                        status, reply = self.server.service.handle_create_task(
                            body, staged_source_video=(staged_path, actual_sha)
                        )
                    finally:
                        with contextlib.suppress(OSError):
                            staged_path.unlink(missing_ok=True)
                    self._send_json(status, reply)
                    return
                if ctype != "application/json" or self.headers.get("X-Frame-Metadata-Length") is not None:
                    length = self._content_length(MAX_UNKNOWN_ROUTE_BODY_BYTES)
                    if length > 0:
                        self._drain_stream(length)
                    raise ApiHttpError(400, "INVALID_INPUT", not_submitted=True)
                body = self._read_json(MAX_TASK_BODY_BYTES)
                status, reply = self.server.service.handle_create_task(body)
                self._send_json(status, reply)
                return

            cancel_match = re.fullmatch(r"/tasks/([^/]+)/cancel", route)
            if method == "POST" and cancel_match:
                self._read_json(MAX_QUOTE_BODY_BYTES)
                attempt_id = urllib.parse.unquote(cancel_match.group(1))
                status, reply = self.server.service.handle_cancel_task(attempt_id)
                self._send_json(status, reply)
                return

            media_match = re.fullmatch(r"/tasks/([^/]+)/media", route)
            if method == "GET" and media_match:
                attempt_id = urllib.parse.unquote(media_match.group(1))
                media_path, content_type, sha_hex, size_bytes = self.server.service.resolve_verified_media(attempt_id)
                self._send_media_file(media_path, content_type, sha_hex, size_bytes)
                return

            get_match = re.fullmatch(r"/tasks/([^/]+)", route)
            if method == "GET" and get_match:
                attempt_id = urllib.parse.unquote(get_match.group(1))
                status, reply = self.server.service.handle_get_task(attempt_id)
                self._send_json(status, reply)
                return

            # 先按 Content-Length 排空请求体再回 404：带未读数据关闭 UDS 会令客户端写入时 BrokenPipe；
            # 超限则由 _content_length 抛 413 并直接关闭连接。
            length = self._content_length(MAX_UNKNOWN_ROUTE_BODY_BYTES)
            if length > 0:
                self.rfile.read(length)
            self._send_json(404, {"code": "INVALID_INPUT"})
        except ApiHttpError as err:
            self._send_json(err.status, err.to_body())
        except Exception as err:
            _log_sanitized_exception("http_dispatch", err)
            self._send_json(500, {"code": "INTERNAL_ERROR"})

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch("POST")


class FlowBrowserUdsServer:
    """Lifecycle wrapper for `_FlowUdsHttpServer` (used by CLI & unit tests)."""

    def __init__(
        self,
        *,
        socket_path: pathlib.Path,
        service: FlowBrowserApiService,
        socket_mode: int = 0o666,
    ) -> None:
        self.socket_path = socket_path
        self.service = service
        self._httpd = _FlowUdsHttpServer(socket_path, service, socket_mode=socket_mode)
        self._thread: threading.Thread | None = None

    def start_background(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
        self._thread.start()

    def serve_forever(self) -> None:
        self._httpd.serve_forever(poll_interval=0.2)

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            self._thread = None


# --- Production CLI Entrypoint (Fail-Fast Named Import of `flow_browser_ui`) ----------------


def load_real_ui_driver(*, state_dir: pathlib.Path, media_root: pathlib.Path, profile: str = "cloud-1") -> FlowUiDriver:
    """Import exec-2's real visible-webpage driver (`scripts/flow_browser_ui.py`) fail-fast."""
    mod = importlib.import_module("scripts.flow_browser_ui")
    factory = getattr(mod, "create_driver", None)
    if not callable(factory):
        raise RuntimeError("scripts.flow_browser_ui.create_driver(state_dir=..., media_root=..., profile=...) is required")
    return factory(state_dir=state_dir, media_root=media_root, profile=profile)


def _parse_octal_mode(raw: str) -> int:
    value = int(raw, 8)
    if value <= 0 or value > 0o777:
        raise argparse.ArgumentTypeError(f"Invalid octal file mode: {raw!r}")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local UDS HTTP/JSON API for isolated Google Flow browser sidecar")
    sub = parser.add_subparsers(dest="command", required=True)
    serve = sub.add_parser("serve", help="Run the local Unix-domain-socket API server (zero TCP ports)")
    serve.add_argument(
        "--socket",
        default=os.environ.get("FLOW_BROWSER_API_SOCKET", "/run/frame-flow-api/flow.sock"),
        help="Unix domain socket path to bind",
    )
    serve.add_argument(
        "--socket-mode",
        type=_parse_octal_mode,
        default=_parse_octal_mode(os.environ.get("FLOW_BROWSER_API_SOCKET_MODE", "0666")),
        help="Octal permissions for the Unix domain socket (default 0666 inside isolated volume)",
    )
    serve.add_argument(
        "--state-dir",
        default=str(DEFAULT_STATE_DIR),
        help="Directory holding tasks.db and flow-account.lock",
    )
    serve.add_argument(
        "--media-dir",
        default=os.environ.get("FLOW_BROWSER_MEDIA_DIR", ""),
        help="Directory holding verified input/output media (default: <state-dir>/media)",
    )
    serve.add_argument(
        "--profile",
        default=os.environ.get("FLOW_PROFILE", "cloud-1"),
        help="Flow browser profile name",
    )
    args = parser.parse_args(argv)

    if args.command == "serve":
        state_dir = pathlib.Path(args.state_dir).expanduser().resolve()
        media_root = pathlib.Path(args.media_dir).expanduser().resolve() if args.media_dir else (state_dir / "media")
        socket_path = pathlib.Path(args.socket).expanduser().resolve()
        ledger = TaskLedger(state_dir / "tasks.db")
        driver = load_real_ui_driver(state_dir=state_dir, media_root=media_root, profile=args.profile)
        service = FlowBrowserApiService(ledger=ledger, driver=driver, media_root=media_root)
        service.cleanup_expired_artifacts()
        server = FlowBrowserUdsServer(socket_path=socket_path, service=service, socket_mode=args.socket_mode)

        def _stop(_signum: int, _frame: Any) -> None:
            threading.Thread(target=server.close, daemon=True).start()

        signal.signal(signal.SIGTERM, _stop)
        signal.signal(signal.SIGINT, _stop)
        print(
            f"[flow-browser-api] listening on unix://{socket_path} state={state_dir} media={media_root} (0 TCP ports)",
            flush=True,
        )
        try:
            server.serve_forever()
        finally:
            server.close()
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
