#!/usr/bin/env python3
"""Canonical lightweight typed contract shared by `scripts/flow_browser_api.py` and `scripts/flow_browser_ui.py`.

Single source of truth for internal driver request/result dataclasses, `UiDriverError`,
`FlowUiDriver` protocol, allowlisted model IDs, and fixed UDS error codes.
Imported via `scripts.flow_browser_contract` to prevent `__main__` dual-module class identity splits.
"""

from __future__ import annotations

import dataclasses
import pathlib
import re
import sys
from typing import Any, Protocol

VIDEO_CREDIT_UNIT = "flow_video_credits"
MUSIC_CREDIT_UNIT = "flow_music_credits"
CHANNEL_TO_UNIT: dict[str, str] = {
    "flow_video": VIDEO_CREDIT_UNIT,
    "flow_music": MUSIC_CREDIT_UNIT,
}
CHANNEL_TO_MEDIA_KIND: dict[str, str] = {
    "flow_video": "video",
    "flow_music": "audio",
}

# 显式冻结当前有效且已核对的模型 ID（Veo 3.1 Quality/Fast 与 Omni 1.1 将于 12 月 5 日退役，
# 不允许使用泛化占位标签冒充网页任意当前模型）。
FLOW_VIDEO_MODEL_IDS: frozenset[str] = frozenset({"omni-flash-1.2"})
FLOW_MUSIC_MODEL_IDS: frozenset[str] = frozenset({"flow-lyria"})
FLOW_MODEL_DISPLAY_NAMES: dict[str, str] = {
    "omni-flash-1.2": "Omni 1.2 Flash",
    "flow-lyria": "Flow Music (Lyria)",
}

OPAQUE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
VALID_TASK_STATES: frozenset[str] = frozenset(
    {"queued", "submitted", "succeeded", "failed", "cancelled", "unknown", "auth_required"}
)
TERMINAL_TASK_STATES: frozenset[str] = frozenset({"succeeded", "failed", "cancelled"})
# 受控下载选项枚举：仅表达点击时的官方选项分类（不含页面原文、不写死付费点数、不代替实测尺寸）。
VALID_VIDEO_DOWNLOAD_OPTIONS: frozenset[str] = frozenset(
    {
        "720p_original",
        "1080p_zero_credits",
        "1080p_free",
        "1080p_included",
        "1080p_credits",
    }
)

# 与 Frame TS `FLOW_CODE_MESSAGES` 逐项一致的共享固定错误码集合。
VALID_ERROR_CODES: frozenset[str] = frozenset(
    {
        "AUTH_REQUIRED",
        "QUOTE_UNAVAILABLE",
        "PRICE_UNAVAILABLE",
        "PRICE_EXCEEDED",
        "QUOTE_MISMATCH",
        "QUOTE_EXPIRED",
        "REGION_UNSUPPORTED",
        "CAPABILITY_UNAVAILABLE",
        "INSUFFICIENT_CREDITS",
        "INVALID_INPUT",
        "RATE_LIMITED",
        "POLICY_BLOCKED",
        "BROWSER_UNAVAILABLE",
        "MEDIA_UNAVAILABLE",
        "TASK_NOT_FOUND",
        "CONFLICT",
        "CANCEL_UNSAFE",
        "GENERATION_FAILED",
        "PROVIDER_REJECTED",
        "INTERNAL_ERROR",
    }
)


class UiDriverError(RuntimeError):
    """Structured error raised by `scripts/flow_browser_ui.py`.

    Carries ONLY fixed `VALID_ERROR_CODES` identifiers and submission certainty flags;
    arbitrary internal text, webpage content, signed URLs, or tokens NEVER cross UDS.
    """

    def __init__(
        self,
        code: str,
        *,
        state: str | None = None,
        not_submitted: bool = False,
        http_status: int | None = None,
    ) -> None:
        normalized = code.strip().upper() if isinstance(code, str) else "INTERNAL_ERROR"
        self.code = normalized if normalized in VALID_ERROR_CODES else "INTERNAL_ERROR"
        self.state = state if state in VALID_TASK_STATES or state == "quote_unavailable" else None
        self.not_submitted = bool(not_submitted)
        self.http_status = http_status
        super().__init__(self.code)


@dataclasses.dataclass(frozen=True)
class UiQuoteRequest:
    channel: str
    model_id: str
    prompt: str
    parameters: dict[str, Any]
    output_count: int = 1


@dataclasses.dataclass(frozen=True)
class UiQuoteResult:
    channel: str
    credits: int | float | None
    unit: str
    output_count: int
    parameters: dict[str, Any]
    quote_id: str | None = None
    observed_balance: int | float | None = None
    expires_at: str | None = None


@dataclasses.dataclass(frozen=True)
class UiSubmitRequest:
    attempt_id: str
    channel: str
    model_id: str
    prompt: str
    parameters: dict[str, Any]
    output_count: int
    quote_id: str
    max_credits: int | float | None
    unit: str
    image_paths: tuple[tuple[str, pathlib.Path], ...]
    output_dir: pathlib.Path


@dataclasses.dataclass(frozen=True)
class UiQueryRequest:
    attempt_id: str
    channel: str
    unit: str
    model_id: str
    parameters: dict[str, Any]
    task_id: str | None
    output_dir: pathlib.Path
    meta: dict[str, Any]
    prompt: str | None = dataclasses.field(default=None, repr=False)


@dataclasses.dataclass(frozen=True)
class UiCancelRequest:
    attempt_id: str
    channel: str
    unit: str
    task_id: str | None
    meta: dict[str, Any]


@dataclasses.dataclass(frozen=True)
class UiTaskResult:
    state: str
    task_id: str | None = None
    credits_quoted: int | float | None = None
    credits_spent: int | float | None = None
    observed_balance_before: int | float | None = None
    observed_balance_after: int | float | None = None
    observed_balance_delta: int | float | None = None
    download_option: str | None = None
    download_balance_before: int | float | None = None
    media_path: pathlib.Path | str | None = None
    content_type: str | None = None
    code: str | None = None
    not_submitted: bool | None = None


class FlowUiDriver(Protocol):
    """Canonical 4-method driver protocol implemented by `scripts/flow_browser_ui.py`."""

    def quote(self, req: UiQuoteRequest) -> UiQuoteResult: ...

    def submit(self, req: UiSubmitRequest) -> UiTaskResult: ...

    def query(self, req: UiQueryRequest) -> UiTaskResult: ...

    def cancel(self, req: UiCancelRequest) -> UiTaskResult: ...


# 保证无论以 `scripts.flow_browser_contract` 还是 `flow_browser_contract` 导入都指向同一模块对象，
# 避免 `__main__` 二次加载导致 `isinstance(err, UiDriverError)` 失配。
sys.modules.setdefault("scripts.flow_browser_contract", sys.modules[__name__])
sys.modules.setdefault("flow_browser_contract", sys.modules[__name__])
