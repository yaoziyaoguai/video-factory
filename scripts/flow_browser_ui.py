#!/usr/bin/env python3
"""Official visible web UI driver for Frame's isolated Linux Flow sidecar (`cloud-1`).

Implements the single canonical typed contract (`FlowUiDriver`, `UiQuoteRequest`, `UiQuoteResult`,
`UiSubmitRequest`, `UiQueryRequest`, `UiCancelRequest`, `UiTaskResult`, `UiDriverError`) from
`scripts/flow_browser_contract.py`, avoiding duplicate protocol/error classes and preventing
`__main__` dual-module identity splits.

Strict architectural invariants:
- Drives ONLY official visible web pages (`https://flow.google.com/` and `https://www.flowmusic.app/`)
  inside the persistent non-root (`1002:1002`) Chromium instance on X11 `DISPLAY=:99` via Linux
  AT-SPI2 accessibility + X11 clipboard/input tools.
- Verifies & selects real active models in the prompt-box Settings panel (`Omni Flash 1.2` for video;
  current `Lyria` model for music), rejecting retired models (`Veo 3.1`, `Omni 1.1`) and refusing
  unverified defaults or `Lite` model spoofing.
- Zero static/fake quotes and zero monthly bundle division (e.g. never dividing "~6000 songs").
- Binds every submission to its concrete page receipt (`card_id` / `task_id`) and stages downloaded
  files strictly into `req.output_dir` via explicit click-triggered capture (NEVER substituting an
  arbitrary "latest file" from `~/Downloads` for the original receipt).
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import contextlib
import hashlib
import inspect
import json
import math
import os
import pathlib
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
import urllib.parse
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
for _p in (str(REPO_ROOT), str(SCRIPT_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from scripts.flow_browser_contract import (  # noqa: E402
    CHANNEL_TO_UNIT,
    FLOW_MUSIC_MODEL_IDS,
    FLOW_VIDEO_MODEL_IDS,
    MAX_EXTENDED_VIDEO_DURATION_MS,
    MAX_REFERENCE_IMAGES,
    MAX_SOURCE_VIDEO_DURATION_MS,
    OPAQUE_ID_RE,
    SHA256_HEX_RE,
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
from scripts.flow_browser_p0 import (  # noqa: E402
    DEFAULT_PROFILE,
    FLOW_FFPROBE_TIMEOUT_S,
    FLOW_MUSIC_URL,
    FLOW_VIDEO_URL,
    browser_main_pids,
    detect_browser,
    resolve_home,
    resolve_profile_dir,
    verify_mix_ready_audio,
)
from scripts.ultra_media_common import (  # noqa: E402
    MediaProbeTimeoutError,
    MediaValidationError,
    sha256_file,
    verify_media_file,
)

PRODUCTION_CHANNEL_URLS: dict[str, str] = {
    "flow_video": FLOW_VIDEO_URL,
    "flow_music": FLOW_MUSIC_URL,
}

# 实测 Flow 页面单次 AT-SPI 快照约 3.9~7s：为上传后选图/挂图保留独立有界窗口，避免 8s 窗口被慢快照饿死。
FLOW_IMAGE_PICKER_SELECT_WINDOW_S = 20.0
FLOW_IMAGE_PICKER_ATTACH_WINDOW_S = 16.0
# 实测详情页高清重塑菜单重读、详情标题载入、生成按钮启用与 1080p 下载等待需兼容 3.9~7s 慢快照与长视频导出。
FLOW_VIDEO_DOWNLOAD_TIMEOUT_S = 90.0
FLOW_VIDEO_HD_MENU_WAIT_S = 18.0
FLOW_VIDEO_HD_MENU_MIN_SNAPSHOT_S = 8.0
FLOW_VIDEO_DETAIL_LOAD_WAIT_S = 16.0
FLOW_GENERATE_BUTTON_WAIT_S = 12.0
# 提交点击后常规首绑窗口为 3s；若 50 卡历史页单次完整快照即耗时 >=1.5s 且首扫未见新卡/故障/歧义，仅最多追加 1 次有界完整观测。
FLOW_SUBMIT_POST_BIND_WAIT_S = 3.0
FLOW_SUBMIT_SLOW_BIND_MIN_SNAP_S = 1.5
FLOW_SUBMIT_SLOW_BIND_MAX_EXTRA_POLLS = 1
FLOW_SUBMIT_SLOW_BIND_MAX_WAIT_S = 12.0
CAPABILITY_HINT_FIRST_FRAME_UNAVAILABLE = "first_frame_slot_unavailable"

_SETTINGS_TRIGGER_DURATION_RE = re.compile(r"(?<!\d)(\d{1,2})\s*(?:秒|s)\b", re.IGNORECASE)
_SETTINGS_TRIGGER_ASPECT_RE = re.compile(r"\b(16:9|9:16|1:1)\b")

_DIAG_SAFE_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
_DIAG_SAFE_VAL_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,48}$")


def _emit_stage_diag(stage: str, **fields: Any) -> None:
    """Emit strictly sanitized numeric/enum stage diagnostics to stderr (zero prompts/URLs/filenames/secrets)."""
    if not _DIAG_SAFE_KEY_RE.fullmatch(stage):
        return
    parts = [f"stage={stage}"]
    for key, val in fields.items():
        if not _DIAG_SAFE_KEY_RE.fullmatch(key) or val is None:
            continue
        if isinstance(val, bool):
            parts.append(f"{key}={int(val)}")
        elif isinstance(val, int):
            parts.append(f"{key}={val}")
        elif isinstance(val, float) and math.isfinite(val):
            parts.append(f"{key}={val:.2f}")
        elif isinstance(val, str) and _DIAG_SAFE_VAL_RE.fullmatch(val):
            parts.append(f"{key}={val}")
    print("[flow-browser-ui] " + " ".join(parts), file=sys.stderr, flush=True)

# 2026-12-05 起退役的旧视频模型（显式拒绝，禁止静默回退到其他模型或 Lite）
_RETIRED_MODEL_PATTERNS: tuple[str, ...] = (
    "veo-3.1",
    "veo 3.1",
    "omni-1.1",
    "omni 1.1",
    "omni-flash-1.1",
    "omni flash 1.1",
)
_DISALLOWED_MODEL_LABEL_MARKERS: tuple[str, ...] = (
    "lite",
    "lower priority",
    "停用",
    "将于",
    "retir",
    "deprecat",
    *_RETIRED_MODEL_PATTERNS,
)

# Frame modelId（与 scripts/flow_browser_contract.py 严格一致）到官方可见 Settings 模型标签的精确映射（禁止 Lite 或泛化占位冒充）
_VIDEO_MODEL_DISPLAY_TARGETS: dict[str, tuple[str, ...]] = {
    "omni-flash-1.2": ("omni 1.2 flash", "omni flash 1.2"),
}
_MUSIC_MODEL_DISPLAY_TARGETS: dict[str, tuple[str, ...]] = {
    "flow-lyria": ("lyria 3 pro", "lyria 3.5", "lyria 3", "lyria 2", "lyria"),
}

_EXCLUDED_ENTRY_NAMES: tuple[str, ...] = (
    "address and search bar",
    "地址和搜索栏",
    "可编辑文本",
    "搜索",
    "search",
)
_PROMPT_ENTRY_KEYWORDS: tuple[str, ...] = (
    "您希望创作什么",
    "what would you like to create",
    "prompt",
    "describe",
    "sound",
    "music",
    "video",
    "提示词",
    "描述",
)
_RECAPTCHA_UNREACHABLE_MARKERS: tuple[str, ...] = (
    "could not connect to the recaptcha service",
    "cannot contact recaptcha",
    "unable to connect to recaptcha",
    "无法连接到 recaptcha 服务",
    "无法连接 recaptcha",
)
_BENIGN_DISCLAIMER_MARKERS: tuple[str, ...] = (
    "可能会出错",
    "may make mistakes",
    "请注意核查",
    "check important info",
    "protected by recaptcha",
    "受 recaptcha 保护",
    "recaptcha 隐私",
    "recaptcha privacy",
)
# 仅剥离有界静态 reCAPTCHA 法律页脚词组，严禁使用贪婪行尾通配吞掉同行混杂的真实挑战文本。
_STATIC_RECAPTCHA_DISCLAIMER_RE = re.compile(
    r"(?:"
    r"(?:本网站|此网站|该网站)?受\s*recaptcha\s*保护"
    r"(?:\s*(?:并|且)?适用\s*google(?:\s*(?:的\s*)?(?:隐私权政策|隐私政策)(?:\s*(?:和|与|及)\s*服务条款)?\.?)?(?!\s*recaptcha))?"
    r"|(?:this\s+site\s+is\s+)?protected\s+by\s+recaptcha"
    r"(?:\s+and\s+the\s+google(?:\s+privacy\s+policy(?:\s+and\s+terms\s+of\s+service)?(?:\s+apply)?\.?)?(?!\s+recaptcha))?"
    r"|recaptcha\s*(?:隐私权政策|隐私政策|隐私|服务条款|privacy(?:\s+policy)?|terms(?:\s+of\s+service)?)"
    r")",
    re.IGNORECASE,
)
_AGENT_DEFAULT_SUBPANEL_MARKERS: tuple[str, ...] = (
    "视频默认设置",
    "图片默认设置",
    "default video settings",
    "default image settings",
)
_AGENT_PARENT_SETTINGS_MARKERS: tuple[str, ...] = (
    "适用于此项目的智能体设置",
    "agent settings for this project",
)
_AGENT_SIDEBAR_RESIZE_MARKERS: tuple[str, ...] = (
    "调整智能体面板大小",
    "resize agent panel",
)
_AGENT_SIDEBAR_HISTORY_MARKERS: tuple[str, ...] = (
    "打开会话历史记录",
    "open session history",
    "open chat history",
)
_GLOBAL_FLOW_SETTINGS_MARKERS: tuple[str, ...] = (
    "使用新的 flow 智能体",
    "use new flow agent",
    "use the new flow agent",
)
_FLOW_TOUR_STEP_RE = re.compile(r"第\s*([1-9]\d*)\s*步\s*[（(]\s*共\s*([1-9]\d*)\s*步\s*[）)]")
_FLOW_TOUR_FORBIDDEN_RE = re.compile(
    r"(?:登录|账号已退出|密码|付款|支付|充值|结算|银行卡|订阅|购买|条款|隐私政策|隐私权政策|同意|授权|验证码"
    r"|\b(?:sign in|log in|signed out|choose an account|password|payment|billing|subscribe|purchase|buy credits|"
    r"checkout|credit card|pay now|free trial|terms|privacy policy|consent|accept|agree|captcha)\b)",
    re.IGNORECASE,
)
_SLASH_VIDEO_EXACT_LABEL = "/video generate a video directly"
_SLASH_VIDEO_EN_LABELS: frozenset[str] = frozenset({_SLASH_VIDEO_EXACT_LABEL})
_SLASH_VIDEO_ZH_LABELS: frozenset[str] = frozenset({"/video 直接生成视频", "/video直接生成视频"})
_SLASH_VIDEO_EXACT_LABELS: frozenset[str] = _SLASH_VIDEO_EN_LABELS | _SLASH_VIDEO_ZH_LABELS
_SLASH_ANY_CMD_RE = re.compile(r"^/[a-z][a-z0-9_-]*(?:\s|[\u4e00-\u9fff]|$)", re.IGNORECASE)
_POLICY_BLOCKED_MARKERS: tuple[str, ...] = (
    "violates our policy",
    "policy violation",
    "blocked by safety",
    "this result was blocked because it may include a prominent person",
    "blocked because it may include a prominent person",
    "this generation was blocked because it may include a prominent person",
    "此结果因可能包含知名人士而被屏蔽",
    "可能包含知名人士而被屏蔽",
    "因可能包含知名人士而被拦截",
    "违反政策",
    "内容受限",
)
_RATE_LIMITED_MARKERS: tuple[str, ...] = (
    "rate limit",
    "too many requests",
    "try again later",
    "请求过于频繁",
)
_VERIFICATION_REJECTED_MARKERS: tuple[str, ...] = (
    "recaptcha evaluation failed",
    "recaptcha failed",
    "verification failed",
    "failed to verify",
    "recaptcha",
    "验证失败",
    "无法验证",
    "验证未通过",
    "人机验证失败",
    "我们发现了一些异常活动",
    "异常活动",
    "退还本次生成的费用",
)
_GENERATION_FAILED_MARKERS: tuple[str, ...] = (
    "generation failed",
    "failed to generate",
    "unable to generate",
    "couldn't generate",
    "could not generate",
    "something went wrong",
    "failed",
    "生成失败",
    "无法生成",
    "出错",
)
# 仅表示网格/播放器媒体临时加载失败，绝不能误判为生成失败或点击重试。
_TRANSIENT_MEDIA_LOAD_FAILURE_MARKERS: tuple[str, ...] = (
    "视频加载失败",
    "加载视频失败",
    "无法加载视频",
    "failed to load video",
    "video failed to load",
    "unable to load video",
    "could not load video",
    "couldn't load video",
)
# 未绑定失败卡通过官方“重复使用提示”核验完整原提示的严格白名单常量（绝不触碰重试/删除/生成/反馈）。
_REUSE_PROMPT_LABELS: tuple[str, ...] = ("重复使用提示", "reuse prompt")
_EXPLICIT_FAILED_TILE_HEADINGS: tuple[str, ...] = ("失败", "failed", "生成失败", "generation failed")
_REFUND_NOTICE_MARKERS: tuple[str, ...] = (
    "退还本次生成的费用",
    "将退还本次",
    "we'll refund",
    "we will refund",
    "credits will be refunded",
    "refunding your credits",
    "refund your credits",
)
_IN_PROGRESS_TILE_MARKERS: tuple[str, ...] = (
    "generating",
    "creating",
    "queued",
    "rendering",
    "in progress",
    "submitted",
    "生成中",
    "排队中",
    "渲染中",
)
_PERCENT_PROGRESS_RE = re.compile(r"^\s*\d{1,3}\s*%\s*$")
_DANGEROUS_TILE_ACTION_MARKERS: tuple[str, ...] = (
    "重试",
    "retry",
    "删除",
    "delete",
    "开始生成",
    "生成视频",
    "generate",
    "create",
    "反馈",
    "feedback",
    "发送",
    "send",
    "提交",
    "submit",
)
_COST_CONTEXT_MARKERS: tuple[str, ...] = (
    "生成将消耗",
    "this generation will cost",
    "generation will cost",
    "will cost",
)
_BALANCE_EXCLUDE_MARKERS: tuple[str, ...] = (
    "balance",
    "remaining",
    "available credits",
    "google flow",
    "余额",
    "剩余积分",
    "可用积分",
    "重置时间",
)

_APPROX_BUNDLE_MARKERS: tuple[str, ...] = (
    "~",
    "约",
    "about ",
    "up to ",
    "/mo",
    "per month",
    "monthly",
    "每月",
    "songs/month",
    "6,000 songs",
    "6000 songs",
    "6000 首",
    "6,000 首",
)

_GENERATE_COST_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"(?:generate|create|render|生成|制作)[^0-9~\n]{0,28}?(\d[\d,]*(?:\.\d+)?)\s*(?:个?点数|积分|(?:credits?|pts)\b)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:total(?:\s+cost)?|operation\s+cost|generation\s+cost|cost|credits\s+required)\s*[:：]?\s*(\d[\d,]*(?:\.\d+)?)\s*(?:个?点数|积分|credits?\b)",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:本次(?:消耗|总价|积分|生成)|整次(?:总价|积分)|消耗积分|生成将消耗)\s*[:：]?\s*(\d[\d,]*(?:\.\d+)?)\s*(?:个?点数|credits?|积分)?",
        re.IGNORECASE,
    ),
)
_CONTEXT_COST_CHIP_RE = re.compile(r"^\s*(\d[\d,]*(?:\.\d+)?)\s*(?:个?点数|credits?|积分)\s*$", re.IGNORECASE)
_STANDALONE_CREDIT_CHIP_RE = re.compile(r"^\s*(\d[\d,]*(?:\.\d+)?)\s*(?:credits?|积分)\s*$", re.IGNORECASE)
_MUSIC_GENERATE_ACTION_RE = re.compile(
    r"(?:(?:generate|create)\b(?:\s+(?:(?:a|[1-8])\s+)?(?:music|songs?|tracks?))?(?:\s+for\b)?"
    r"|(?:开始)?(?:生成|制作)(?:音乐|歌曲)?)",
    re.IGNORECASE,
)
_MUSIC_OPERATION_COST_RE = re.compile(
    r"(?:(?P<label>total(?:\s+(?:operation|generation))?(?:\s+cost)?|(?:operation|generation)\s+cost|"
    r"(?:this\s+)?generation\s+will\s+cost|cost|credits\s+required|本次(?:消耗|总价|积分)|整次(?:总价|积分)|消耗积分|将消耗)"
    r"\s*[:：]?\s*)?"
    r"(?P<credits>\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:credits?|pts|个?点数|积分)",
    re.IGNORECASE,
)
_MUSIC_NON_OPERATION_MARKERS = (
    *_APPROX_BUNDLE_MARKERS, *_BALANCE_EXCLUDE_MARKERS, "membership", "subscription", "会员", "订阅",
)
_PROMPT_SNIPPET_LENGTH = 48
_GRID_TILE_ID = re.compile(r"tile-([0-9a-f]{16})-([1-9][0-9]*)")
_BALANCE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:available\s+credits?|remaining\s+credits?|credit\s+balance|balance)\s*[:：]?\s*(\d[\d,]*(?:\.\d+)?)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:可用积分|剩余积分|积分余额|当前余额)\s*[:：]?\s*(\d[\d,]*(?:\.\d+)?)",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\d[\d,]*(?:\.\d+)?)\s*(?:个\s*)?google\s+flow\s*(?:点数|积分|credits?)",
        re.IGNORECASE,
    ),
)
_EXACT_OUTPUT_X_RE = re.compile(r"^\s*x([1-8])\s*$", re.IGNORECASE)
_TRIGGER_SUMMARY_OUTPUT_RE = re.compile(r"(?:\d+\s*秒|\d+s)\s*x([1-8])\b", re.IGNORECASE)
_TRIGGER_MODE_SUMMARY_RE = re.compile(
    r"(?:视频|图片|video|image|720p|360p|16:9|9:16).*(?:x[1-8]\b|\d+\s*(?:秒|s\b))",
    re.IGNORECASE,
)
_DURATION_TEXT_RE = re.compile(
    r"(?:(?:时长|duration)\s*[:：]?\s*)?(\d{1,2})\s*(?:秒|s|secs?|seconds?)"
    r"(?:\s*(?:生成将消耗|(?:this )?generation will cost)\b.*)?",
    re.IGNORECASE,
)
_DURATION_RADIO_NAME_RE = re.compile(r"^\d+\s*(?:秒|s|sec|secs|seconds?)$", re.IGNORECASE)
_OMNI12_DURATION_LABEL_RE = re.compile(r"^(?:时长|\bduration\b)", re.IGNORECASE)
_OUTPUT_COUNT_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\boutputs?\s*[:：=]?\s*([1-8])\b", re.IGNORECASE),
    re.compile(r"\b([1-8])\s*(?:outputs?|variations?|videos?|tracks?)\b", re.IGNORECASE),
    re.compile(r"(?:产出数量|生成份数|单次产出)\s*[:：]?\s*([1-8])\b"),
)

_CONTENT_TYPE_BY_EXT: dict[tuple[str, str], str] = {
    ("flow_video", ".mp4"): "video/mp4",
    ("flow_video", ".webm"): "video/webm",
    ("flow_music", ".wav"): "audio/wav",
    ("flow_music", ".mp3"): "audio/mpeg",
}

_ORIGINAL_LABELS = ("720p 原始尺寸", "720p original size", "720p original resolution", "720p original")
_UPSCALED_LABELS = ("1080p 已高清重塑", "1080p upscaled", "1080p hd upscaled", "1080p upscaled hd",
                    "1080p remastered", "1080p hd remastered")
_VIDEO_DOWNLOAD_OPTIONS = (
    ("1080p", _UPSCALED_LABELS),
    ("720p", _ORIGINAL_LABELS),
)
# 1080p 自动下载策略：
# 1) 优先明确 0 点 / 免费 / 已含可直接下载（保留原免费路径，零预算/旧请求同样可用）；
# 2) 已显式授权 `parameters.hdMaxCredits` 时，优先按页面明确正价核对预算与可见余额，
#    未显示明确价格的官方已知 1080p 标准项仅在已知型号与时长估算不超预算和可见余额时按 `1080p_credits` 放行；
# 3) 4K、现金/货币、购买/充值/订阅/无关升级及子树不明价格或冲突一律跳过并回退原生 720p。
_FLOW_VIDEO_HD_MAX_CREDITS_BY_DURATION: dict[int, int] = {
    8: 0,
    15: 5,
}
_FLOW_VIDEO_HD_INCLUDED_SECONDS: dict[str, int] = {
    "omni-flash-1.2": 10,
}
_FLOW_VIDEO_HD_CREDITS_PER_EXTRA_SECOND: dict[str, int] = {
    "omni-flash-1.2": 1,
}
_ZERO_CREDIT_PROOF_RE = re.compile(
    r"^(?:(?:costs?|uses?|requires?|fee|price|消耗|需(?:要)?|费用)\s*[:：]?\s*)?0(?:\.0+)?\s*(?:credits?|pts?|points?|个?\s*点(?:数)?|积分)$",
    re.IGNORECASE,
)
_POSITIVE_CREDIT_PRICE_RE = re.compile(
    r"^(?:(?:costs?|uses?|requires?|fee|price|消耗|需(?:要)?|费用)\s*[:：]?\s*)?([1-9]\d{0,2})\s*(?:credits?|pts?|points?|个?\s*点(?:数)?|积分)$",
    re.IGNORECASE,
)
_DOWNLOAD_FORBIDDEN_RE = re.compile(
    r"[$€£¥￥]|"
    r"\b(?:usd|eur|gbp|cny|rmb|jpy|aud|cad|hkd|twd|sgd|dollars?|yuan|euros?|pounds?|yen|"
    r"buy|purchase|top[- ]?up|recharge|subscribe|subscription|membership|plan|billing|checkout|payment|"
    r"upgrade|pro|ultra|premium|trial|4k|2160p|2k|1440p)\b|"
    r"(?:人民币|美元|美金|欧元|英镑|日元|港币|元|块|圆|购买|充值|订阅|会员|套餐|开通|升级|试用|结账|支付|4k|2160p)",
    re.IGNORECASE,
)
_FREE_PROOF_TOKENS = ("免费", "免费下载", "free", "free download")
_INCLUDED_PROOF_TOKENS = (
    "已包含",
    "已含",
    "已含于本次生成",
    "已包含，可直接下载",
    "已包含,可直接下载",
    "可直接下载",
    "直接下载",
    "included",
    "already included",
    "direct download",
    "included · direct download",
)

# 普通回执只接受同时声明“下载原件”和媒体格式的完整动作名称。
_RECEIPT_LABELS = {
    fmt: (f"download original {fmt}", f"下载原始 {fmt}")
    for fmt in ("mp4", "webm", "wav", "mp3")
}

# 只为完整节点的已知历史生成价或免费原件说明免检。相邻节点不能替彼此证明费用归属。
_RECEIPT_UNIT = r"(?:credits?|pts?|points?|个?\s*点(?:数)?|积分)"
_RECEIPT_FORMAT = r"(?:mp4|webm|wav|mp3)"
_RECEIPT_ORIGINAL = (
    rf"(?:download(?:ing)?\s+(?:(?:this|the)\s+)?original(?:\s+{_RECEIPT_FORMAT})?"
    rf"|下载(?:此|该)?(?:原件|原片|原始文件)(?:\s*{_RECEIPT_FORMAT})?)"
)
_KNOWN_RECEIPT_PRICE = re.compile(
    rf"(?:(?:generation\s+cost|(?:本次|历史)?生成(?:成本|费用|消耗))\s*[:：]?\s*"
    rf"\d+(?:,\d{{3}})*(?:\.\d+)?\s*{_RECEIPT_UNIT}"
    rf"|(?:{_RECEIPT_ORIGINAL}|download|下载)\s*(?:costs?|fee|price|费用|消耗)?\s*[:：]?\s*0(?:\.0+)?\s*{_RECEIPT_UNIT}"
    rf"|{_RECEIPT_ORIGINAL}\s*(?:is\s+free|免费)|免费下载(?:此|该)?(?:原件|原片))\s*[.。]?",
    re.IGNORECASE,
)

# AT-SPI 可能把一个词拆到相邻文本节点。换行保留节点边界，也允许在词内跨过边界。
_RECEIPT_FEE_WORDS = (
    "cost costs fee fees surcharge charge charges charged credit credits pt pts point points "
    "upgrade upgrades paid payment purchase subscribe subscription premium membership pay price pricing "
    "usd eur gbp cny rmb dollar dollars yuan tokens coins billing 收费 付费 费用 消耗 扣费 扣除 支付 花费 "
    "点数 积分 升级 订阅 会员 价格 售价 金额 充值 购买"
).split()
_RECEIPT_FEE_HINT = re.compile(
    "|".join(
        (r"(?<![a-z])" if word.isascii() else "") + r"\n*".join(word)
        + (r"(?![a-z])" if word.isascii() else "")
        for word in _RECEIPT_FEE_WORDS
    ) + r"|[$€£¥￥]|\d\s*(?:个\s*)?[点元圆块]|(?<![a-z0-9_-])\d+(?![a-z0-9_-])",
    re.IGNORECASE,
)


def _receipt_has_unassigned_fee(texts: list[str]) -> bool:
    remaining = "\n".join(
        "" if _KNOWN_RECEIPT_PRICE.fullmatch(text.strip()) else text.strip() for text in texts
    )
    return bool(_RECEIPT_FEE_HINT.search(remaining))


def _settings_trigger_index(controls: list[dict]) -> int | None:
    # 返回唯一「设置触发器」在 controls 中的位置；缺失返回 None，多于一个返回 -1。
    matches = [
        pos for pos, c in enumerate(controls)
        if not c.get("in_grid") and not c.get("in_menu")
        and c.get("role") in ("button", "push button", "toggle button")
        and "enabled" in c.get("states", ())
        and ("设置触发器" in str(c.get("name", "")).strip().casefold()
             or "settings trigger" in str(c.get("name", "")).strip().casefold())
    ]
    if not matches:
        return None
    return matches[0] if len(matches) == 1 else -1


def _is_direct_video_command_popover(controls: list[dict]) -> bool:
    # 确证新版 /video 直接视频命令弹层：触发器前有唯一视频专用提示框与移除命令，
    # 触发器后不含图片/视频模式切换且具备视频弹层参数控件；绝不采信触发器前网格筛选。
    trigger_pos = _settings_trigger_index(controls)
    if trigger_pos is None or trigger_pos < 0:
        return False
    multiline_entries = []
    remove_positions = []
    for pos, c in enumerate(controls):
        if c.get("in_grid") or c.get("in_menu"):
            continue
        role = c.get("role")
        states = set(c.get("states", ()))
        name_low = str(c.get("name", "")).strip().casefold()
        if role in ("radio button", "toggle button") and name_low in ("flow 智能体", "flow agent") and (
            {"checked", "pressed", "selected"} & states
        ):
            return False
        if role == "radio button" and name_low in ("视频", "video", "图片", "image"):
            return False
        if role == "entry" and {"editable", "enabled", "multi line"} <= states:
            multiline_entries.append((pos, name_low))
        elif role in ("button", "push button") and "enabled" in states and name_low in ("移除命令", "remove command"):
            remove_positions.append(pos)
    if len(multiline_entries) != 1 or len(remove_positions) != 1:
        return False
    entry_pos, entry_name = multiline_entries[0]
    remove_pos = remove_positions[0]
    if entry_name not in ("请描述视频内容", "describe the video") or not (entry_pos < remove_pos < trigger_pos):
        return False

    panel = [c for c in controls[trigger_pos + 1:] if not c.get("in_grid") and not c.get("in_menu")]
    has_aspect = has_model_family = has_720p = has_slider = has_output_x = False
    for c in panel:
        role = c.get("role")
        states = set(c.get("states", ()))
        name_low = str(c.get("name", "")).strip().casefold()
        if role in ("radio button", "toggle button"):
            if name_low in ("视频", "video", "图片", "image", "所有媒体", "all media"):
                return False
            if name_low in ("16:9", "9:16"):
                has_aspect = True
            elif re.match(r"^\d+:\d+(?:\s|$)", name_low):
                return False
            if name_low == "720p" or name_low.startswith("720p "):
                has_720p = True
            if re.fullmatch(r"x[1-8]", name_low):
                has_output_x = True
        elif role in ("button", "push button", "combo box") and "enabled" in states:
            if any(mk in name_low for mk in ("选择模型系列", "select model", "model family")):
                has_model_family = True
        elif role == "slider" and name_low in ("时长", "duration") and {"enabled", "focusable"} <= states:
            has_slider = True
    return has_aspect and has_model_family and has_720p and has_slider and has_output_x


def _video_duration_slider(controls: list[dict], output_count: int) -> dict | None:
    # 写入前在同一棵树复核原生视频弹层；详情播放器、网格筛选及智能体设置不能充当时长控件。
    sliders = [(pos, c) for pos, c in enumerate(controls) if c.get("role") == "slider" and not c.get("in_grid")]
    if len(sliders) != 1:
        return None
    slider_pos, slider = sliders[0]
    dur = slider.get("duration_seconds")
    if (slider.get("name", "").casefold() not in ("时长", "duration")
            or slider.get("tag") != "input" or slider.get("in_menu")
            or isinstance(dur, bool) or not isinstance(dur, int) or not 3 <= dur <= 15
            or not {"enabled", "focusable"} <= set(slider.get("states", []))):
        return None
    checked_all = {
        c.get("name", "").strip().casefold() for c in controls
        if not c.get("in_grid") and c.get("role") in ("radio button", "toggle button")
        and {"checked", "pressed", "selected"} & set(c.get("states", []))
    }
    if (checked_all.intersection(("flow 智能体", "flow agent"))
            or any(c.get("role") == "radio button" and c.get("name", "").casefold() in ("图片", "image")
                   and "checked" in c.get("states", []) for c in controls)):
        return None

    trigger_pos = _settings_trigger_index(controls)
    if trigger_pos == -1 or (trigger_pos is not None and slider_pos <= trigger_pos):
        return None
    panel = [c for c in (controls[trigger_pos + 1:] if trigger_pos is not None else controls) if not c.get("in_grid")]
    panel_checked = {
        c.get("name", "").strip().casefold() for c in panel
        if c.get("role") in ("radio button", "toggle button")
        and {"checked", "pressed", "selected"} & set(c.get("states", []))
    }
    if (not any(n == "720p" or n.startswith("720p ") for n in panel_checked)
            or f"x{output_count}" not in panel_checked
            or panel_checked.intersection(("图片", "image"))):
        return None
    has_all_media = any(c.get("name", "").strip().casefold() in ("所有媒体", "all media") for c in panel)
    video_in_panel = any(
        c.get("name", "").strip().casefold() in ("视频", "video")
        and {"checked", "pressed", "selected"} & set(c.get("states", []))
        and (c.get("role") == "radio button" or (c.get("role") == "toggle button" and not has_all_media))
        for c in panel
    )
    if not video_in_panel and not _is_direct_video_command_popover(controls):
        return None
    return slider


def _parse_hd_max_credits(value: Any, *, duration_seconds: Any, allow_edit_duration: bool = False) -> int | None:
    if isinstance(duration_seconds, bool) or not isinstance(duration_seconds, int):
        return None
    if allow_edit_duration and 1 <= duration_seconds <= 15:
        max_allowed: int | None = max(0, duration_seconds - 10)
    else:
        max_allowed = _FLOW_VIDEO_HD_MAX_CREDITS_BY_DURATION.get(duration_seconds)
    if max_allowed is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    if value < 0 or value > max_allowed:
        return None
    return value


def _resolve_video_download_budget(
    *,
    hd_max_credits: int | None,
    duration_seconds: int | None,
    allow_edit_duration: bool = False,
    video_mode: str | None = None,
    source_duration_seconds: int | None = None,
) -> tuple[int | None, int | None, bool]:
    """Return (duration_hd_cap, hd_budget, valid_duration_context).

    Unifies normal (8/15s), source-video edit (1..15s), and source-video extend
    (source 1..15s, output > source and <= 30s) across driver selection and AT-SPI helper verification.
    """
    if isinstance(duration_seconds, bool) or not isinstance(duration_seconds, int):
        return None, None, False
    if video_mode is not None and video_mode not in ("edit", "extend"):
        return None, None, False

    if video_mode == "extend":
        if (
            isinstance(source_duration_seconds, bool)
            or not isinstance(source_duration_seconds, int)
            or not (1 <= source_duration_seconds <= 15)
            or not (source_duration_seconds < duration_seconds <= 30)
        ):
            return None, None, False
        duration_hd_cap: int | None = max(0, source_duration_seconds - 10)
    elif video_mode == "edit" or allow_edit_duration:
        if not (1 <= duration_seconds <= 15):
            return None, None, False
        if source_duration_seconds is not None:
            if (
                isinstance(source_duration_seconds, bool)
                or not isinstance(source_duration_seconds, int)
                or not (1 <= source_duration_seconds <= 15)
                or abs(duration_seconds - source_duration_seconds) > 1
            ):
                return None, None, False
            auth_dur = source_duration_seconds
        else:
            auth_dur = duration_seconds
        duration_hd_cap = max(0, auth_dur - 10)
    else:
        if source_duration_seconds is not None and source_duration_seconds != duration_seconds:
            return None, None, False
        duration_hd_cap = _FLOW_VIDEO_HD_MAX_CREDITS_BY_DURATION.get(duration_seconds)
        if duration_hd_cap is None:
            return None, None, False

    if hd_max_credits is None:
        return duration_hd_cap, None, True
    if isinstance(hd_max_credits, bool) or not isinstance(hd_max_credits, int):
        return duration_hd_cap, None, False
    if hd_max_credits < 0 or hd_max_credits > duration_hd_cap:
        return duration_hd_cap, None, False
    return duration_hd_cap, hd_max_credits, True


def _expected_flow_video_hd_credits(
    model_id: str | None,
    duration_seconds: int | None,
    *,
    allow_edit_duration: bool = False,
    video_mode: str | None = None,
) -> int | None:
    # 延伸视频（尤其 16..30s）绝不凭估算猜测无标价 1080p 费用；仅明码标价或明示 0 点/免费/已含时可选 1080p。
    if video_mode == "extend":
        return None
    if (
        not isinstance(model_id, str)
        or model_id not in _FLOW_VIDEO_HD_INCLUDED_SECONDS
        or isinstance(duration_seconds, bool)
        or not isinstance(duration_seconds, int)
        or (not (1 <= duration_seconds <= 15) if (allow_edit_duration or video_mode == "edit") else duration_seconds not in (8, 15))
    ):
        return None
    included = _FLOW_VIDEO_HD_INCLUDED_SECONDS[model_id]
    per_sec = _FLOW_VIDEO_HD_CREDITS_PER_EXTRA_SECOND[model_id]
    return max(0, duration_seconds - included) * per_sec


def _classify_download_token(token: str) -> tuple[str, int] | None:
    norm = re.sub(r"\s+", " ", token.strip().casefold())
    if not norm or _DOWNLOAD_FORBIDDEN_RE.search(norm):
        return None
    if _ZERO_CREDIT_PROOF_RE.fullmatch(norm):
        return "explicit_zero_credits", 0
    if norm in _FREE_PROOF_TOKENS:
        return "explicit_free", 0
    if norm in _INCLUDED_PROOF_TOKENS:
        return "explicit_included", 0
    pos = _POSITIVE_CREDIT_PRICE_RE.fullmatch(norm)
    if pos is not None:
        return "explicit_positive_credits", int(pos.group(1))
    return None


def _classify_download_proof(token: str) -> str | None:
    classified = _classify_download_token(token)
    if classified is None or classified[0] == "explicit_positive_credits":
        return None
    return classified[0]


def _split_label_and_proof(raw: str, labels: tuple[str, ...]) -> tuple[str | None, tuple[str, int] | None]:
    norm = re.sub(r"\s+", " ", raw.strip().casefold())
    if not norm or _DOWNLOAD_FORBIDDEN_RE.search(norm):
        return None, None
    if norm in labels:
        return norm, None
    for lbl in sorted(labels, key=len, reverse=True):
        if not norm.startswith(lbl):
            continue
        tail = norm[len(lbl):]
        stripped = tail.strip()
        if not stripped:
            return lbl, None
        candidate = None
        if stripped[0] in "·-—|/:：":
            candidate = stripped[1:].strip()
        elif (stripped.startswith("(") and stripped.endswith(")")) or (
            stripped.startswith("（") and stripped.endswith("）")
        ):
            candidate = stripped[1:-1].strip()
        elif tail[0].isspace():
            candidate = stripped
        if candidate:
            token_info = _classify_download_token(candidate)
            if token_info is not None:
                return lbl, token_info
    return None, None


FLOW_VIDEO_HD_RELOAD_WAIT_S = 180.0
FLOW_VIDEO_HD_FALLBACK_WAIT_S = 300.0
_VIDEO_DOWNLOAD_ACTIVE_TEXT_RE = re.compile(
    r"正在下载|下载中|downloading|正在高清重塑|高清重塑中|正在重塑|高清处理中|准备下载|upscaling|enhancing|preparing",
    re.IGNORECASE,
)


def _is_pending_hd_download(pending: Mapping[str, Any] | None) -> bool:
    if not isinstance(pending, Mapping):
        return False
    pending_opt = pending.get("download_option")
    if isinstance(pending_opt, Mapping):
        if pending_opt.get("tier") == "1080p":
            return True
        if pending_opt.get("code") in ("1080p_credits", "1080p_free", "1080p_zero_credits", "1080p_included"):
            return True
        if pending_opt.get("tier") == "720p" or pending_opt.get("code") == "720p_original":
            return False
    return str(pending.get("name", "")).strip().casefold().startswith("1080p")


def _video_download_options(
    controls: list[dict],
    *,
    hd_max_credits: int | None = None,
    model_id: str | None = None,
    duration_seconds: int | None = None,
    available_balance: int | float | None = None,
    native_720p_only: bool = False,
    allow_edit_duration: bool = False,
    video_mode: str | None = None,
    source_duration_seconds: int | None = None,
) -> tuple[dict | None, bool]:
    # 只查当前选项自己的完整说明和子树。4K 兄弟项的费用不属于 1080p 或原片；
    # 免费/0点/已含 1080p 始终优先；显式授权 hd_max_credits 时按“页面明确正价优先于估算”与可见余额放行 1080p_credits；
    # 货币/购买/冲突/不明子树/超预算/超余额或未授权均跳过并安全回退原生 720p；
    # native_720p_only=True 专用于高清长时间无回传后的一次性免单原片兜底，绝不触碰任何 1080p/4K/收费项。
    if duration_seconds is not None or video_mode is not None or source_duration_seconds is not None:
        _duration_hd_cap, resolved_budget, dur_ok = _resolve_video_download_budget(
            hd_max_credits=None if native_720p_only else hd_max_credits,
            duration_seconds=duration_seconds,
            allow_edit_duration=allow_edit_duration,
            video_mode=video_mode,
            source_duration_seconds=source_duration_seconds,
        )
        hd_budget = resolved_budget if (dur_ok and not native_720p_only) else None
    else:
        hd_budget = None
    balance_cap = (
        available_balance
        if isinstance(available_balance, (int, float))
        and not isinstance(available_balance, bool)
        and available_balance == available_balance
        and available_balance >= 0
        else None
    )
    items = [c for c in controls if c.get("role") == "menu item" and c.get("in_menu") and not c.get("in_grid")]
    pending_hd = False
    for size, labels in _VIDEO_DOWNLOAD_OPTIONS:
        if native_720p_only and size != "720p":
            continue
        matching = [c for c in items if c.get("name", "").strip().casefold().startswith(size)]
        if len(matching) != 1:
            continue
        item = matching[0]
        raw_name = item.get("name", "")
        children = item.get("menu_texts", [])
        if not isinstance(raw_name, str) or not isinstance(children, list):
            continue
        base_name, name_token = _split_label_and_proof(raw_name, labels)
        if base_name is None:
            continue
        name_norm = re.sub(r"\s+", " ", raw_name.strip().casefold())
        suffix = base_name.split(" ", 1)[1]
        base_allowed = ("", name_norm, base_name, size, suffix)
        text = item.get("text", "")
        desc = item.get("description", "")
        extra = item.get("menu_extra_texts", ())
        if not isinstance(text, str) or not isinstance(desc, str) or not isinstance(extra, (list, tuple)):
            continue

        saw_bare_separator = False

        def _inspect_piece(val):
            nonlocal saw_bare_separator
            if not isinstance(val, str):
                return False, None
            norm = re.sub(r"\s+", " ", val.strip().casefold())
            if norm and _DOWNLOAD_FORBIDDEN_RE.search(norm):
                return False, None
            if norm in base_allowed:
                return True, name_token if (norm == name_norm and name_token is not None) else None
            if norm in ("·", "-", "—", "–", "|", "/"):
                saw_bare_separator = True
                return True, None
            tok = _classify_download_token(norm)
            if tok is not None:
                return True, tok
            if norm and (norm[0] in "·—–|/:：" or norm.startswith("- ")):
                stripped_tok = _classify_download_token(norm[1:].strip())
                if stripped_tok is not None:
                    return True, stripped_tok
            lbl, ltok = _split_label_and_proof(norm, labels)
            if lbl == base_name and ltok is not None:
                return True, ltok
            slbl, stok = _split_label_and_proof(norm, (suffix,))
            if slbl == suffix and stok is not None:
                return True, stok
            return False, None

        ok_desc, desc_token = _inspect_piece(desc)
        if not ok_desc:
            continue
        direct_tokens: list[tuple[str, int]] = []
        if name_token is not None:
            direct_tokens.append(name_token)
        if desc_token is not None:
            direct_tokens.append(desc_token)
        children_ok = True
        for ch in children:
            ok_ch, ch_tok = _inspect_piece(ch)
            if not ok_ch:
                children_ok = False
                break
            if ch_tok is not None:
                direct_tokens.append(ch_tok)
        if not children_ok:
            continue

        # menu_extra_texts 仅作负向否决（发现现金/不明文案/冲突/裸项夹带价格即拒），绝不能代替直接子树证明免费。
        extra_ok = True
        extra_tokens: list[tuple[str, int]] = []
        for ex in extra:
            ok_ex, ex_tok = _inspect_piece(ex)
            if not ok_ex:
                extra_ok = False
                break
            if ex_tok is not None:
                extra_tokens.append(ex_tok)
        if not extra_ok:
            continue

        text_norm = re.sub(r"\s+", " ", text.strip().casefold())
        if text_norm and _DOWNLOAD_FORBIDDEN_RE.search(text_norm):
            continue
        if size == "1080p" and text_norm != name_norm:
            lbl_text, ltok_text = _split_label_and_proof(text_norm, labels)
            if lbl_text == base_name:
                if ltok_text is not None:
                    direct_tokens.append(ltok_text)
            else:
                # 复合控件的占位符不能证明标签，须由该项完整子树独立还原基础标签。
                if text_norm not in ("", "\ufffc"):
                    continue
                parts = []
                for t in children:
                    tn = re.sub(r"\s+", " ", t.strip().casefold())
                    if tn in (name_norm, base_name, size, suffix) or _split_label_and_proof(tn, labels)[0] == base_name:
                        parts.append(tn)
                    elif _split_label_and_proof(tn, (suffix,))[0] == suffix:
                        parts.append(suffix)
                if parts not in ([name_norm], [base_name], [size, suffix]) and not (
                    len(parts) == 1 and _split_label_and_proof(parts[0], labels)[0] == base_name
                ):
                    continue
        else:
            ok_text, text_token = _inspect_piece(text)
            if not ok_text:
                continue
            if text_token is not None:
                direct_tokens.append(text_token)

        # 孤立分隔符仅允许伴随显式价格/免费标记出现，裸标准项绝不放行悬空分隔符。
        if saw_bare_separator and not direct_tokens:
            continue

        free_proofs = [kind for kind, _ in direct_tokens if kind != "explicit_positive_credits"]
        direct_positive = {amt for kind, amt in direct_tokens if kind == "explicit_positive_credits"}
        extra_positive = {amt for kind, amt in extra_tokens if kind == "explicit_positive_credits"}
        extra_free = [kind for kind, _ in extra_tokens if kind != "explicit_positive_credits"]
        all_positive = direct_positive | extra_positive

        # 同一选项/子树同时出现免费与收费，或出现多个不同积分价，视为冲突一律跳过。
        if all_positive and (free_proofs or extra_free):
            continue
        if len(all_positive) > 1:
            continue

        expected_hd_credits: int | None = None
        if size == "1080p":
            if free_proofs:
                if "explicit_zero_credits" in free_proofs:
                    pricing, option_code = "explicit_zero_credits", "1080p_zero_credits"
                elif "explicit_free" in free_proofs:
                    pricing, option_code = "explicit_free", "1080p_free"
                else:
                    pricing, option_code = "explicit_included", "1080p_included"
                expected_hd_credits = 0
            elif direct_positive:
                page_credits = next(iter(direct_positive))
                if hd_budget is None or page_credits > hd_budget:
                    continue
                if balance_cap is not None and page_credits > balance_cap:
                    continue
                pricing, option_code = "explicit_credits", "1080p_credits"
                expected_hd_credits = page_credits
            else:
                # 裸标准项：禁止 extra 子树夹带任何未验证的隐藏价格或免费文案；仅限已知型号与时长 + 明确授权（extend 绝不估算）。
                if extra_tokens:
                    continue
                if hd_budget is None:
                    continue
                est_duration = (
                    max(duration_seconds, source_duration_seconds)
                    if (
                        isinstance(duration_seconds, int)
                        and not isinstance(duration_seconds, bool)
                        and isinstance(source_duration_seconds, int)
                        and not isinstance(source_duration_seconds, bool)
                    )
                    else duration_seconds
                )
                estimated = _expected_flow_video_hd_credits(
                    model_id,
                    est_duration,
                    allow_edit_duration=allow_edit_duration,
                    video_mode=video_mode,
                )
                if estimated is None or estimated > hd_budget:
                    continue
                if balance_cap is not None and estimated > balance_cap:
                    continue
                pricing, option_code = "authorized_standard_estimate", "1080p_credits"
                expected_hd_credits = estimated
        else:
            if all_positive:
                continue
            pricing, option_code = "native_original", "720p_original"

        if {"enabled", "sensitive"} <= set(item.get("states", [])):
            selected = {**item, "download_option": option_code, "download_pricing": pricing}
            if expected_hd_credits is not None:
                selected["download_expected_credits"] = expected_hd_credits
            return selected, pending_hd
        if size == "1080p":
            pending_hd = True
    return None, pending_hd


# 容器内由系统 /usr/bin/python3 (含 apt python3-pyatspi) 运行的无障碍树快照与真实可见控件点击桥。
_ATSPI_HELPER_SCRIPT = r"""
from __future__ import annotations
import collections
import hashlib
import json
import math
import re
import sys
import time
import urllib.parse
import pyatspi
from gi.repository import GLib

_VIDEO_DOWNLOAD_OPTIONS = """ + repr(_VIDEO_DOWNLOAD_OPTIONS) + r"""
_FLOW_VIDEO_HD_MAX_CREDITS_BY_DURATION = """ + repr(_FLOW_VIDEO_HD_MAX_CREDITS_BY_DURATION) + r"""
_FLOW_VIDEO_HD_INCLUDED_SECONDS = """ + repr(_FLOW_VIDEO_HD_INCLUDED_SECONDS) + r"""
_FLOW_VIDEO_HD_CREDITS_PER_EXTRA_SECOND = """ + repr(_FLOW_VIDEO_HD_CREDITS_PER_EXTRA_SECOND) + r"""
_ZERO_CREDIT_PROOF_RE = re.compile(""" + repr(_ZERO_CREDIT_PROOF_RE.pattern) + r""", re.IGNORECASE)
_POSITIVE_CREDIT_PRICE_RE = re.compile(""" + repr(_POSITIVE_CREDIT_PRICE_RE.pattern) + r""", re.IGNORECASE)
_DOWNLOAD_FORBIDDEN_RE = re.compile(""" + repr(_DOWNLOAD_FORBIDDEN_RE.pattern) + r""", re.IGNORECASE)
_FREE_PROOF_TOKENS = """ + repr(_FREE_PROOF_TOKENS) + r"""
_INCLUDED_PROOF_TOKENS = """ + repr(_INCLUDED_PROOF_TOKENS) + r"""
_APPROX_BUNDLE_MARKERS = """ + repr(_APPROX_BUNDLE_MARKERS) + r"""
_BALANCE_PATTERNS = tuple(re.compile(p, re.IGNORECASE) for p in """ + repr(tuple(p.pattern for p in _BALANCE_PATTERNS)) + r""")

def _extract_live_balance(texts):
    for text in texts or ():
        if not isinstance(text, str) or any(bad in text.lower() for bad in _APPROX_BUNDLE_MARKERS):
            continue
        for pat in _BALANCE_PATTERNS:
            m = pat.search(text)
            if m:
                try:
                    val = float(m.group(1).replace(",", "").strip())
                except ValueError:
                    continue
                if math.isfinite(val) and val >= 0:
                    as_int = int(round(val))
                    return as_int if abs(val - as_int) < 1e-9 else round(val, 4)
    return None

RECEIPT_LABELS = """ + repr(_RECEIPT_LABELS) + r"""
_KNOWN_RECEIPT_PRICE = re.compile(""" + repr(_KNOWN_RECEIPT_PRICE.pattern) + r""", re.IGNORECASE)
_RECEIPT_FEE_HINT = re.compile(""" + repr(_RECEIPT_FEE_HINT.pattern) + r""", re.IGNORECASE)
""" + inspect.getsource(_receipt_has_unassigned_fee) + r"""
""" + inspect.getsource(_settings_trigger_index) + r"""
""" + inspect.getsource(_is_direct_video_command_popover) + r"""
""" + inspect.getsource(_video_duration_slider) + r"""
""" + inspect.getsource(_resolve_video_download_budget) + r"""
""" + inspect.getsource(_expected_flow_video_hd_credits) + r"""
""" + inspect.getsource(_classify_download_token) + r"""
""" + inspect.getsource(_classify_download_proof) + r"""
""" + inspect.getsource(_split_label_and_proof) + r"""
""" + inspect.getsource(_video_download_options) + r"""

INTERACTIVE_ROLES = {
    "button",
    "push button",
    "toggle button",
    "radio button",
    "check box",
    "combo box",
    "menu item",
    "list item",
    "page tab",
    "entry",
    "password text",
    "spin button",
    "slider",
    "link",
    "internal frame",
    "iframe",
}
CHROME_LEAF_SKIP_ROLES = {
    "push button",
    "button",
    "toggle button",
    "menu item",
    "page tab",
    "separator",
    "image",
    "icon",
    "label",
    "static",
    "check box",
    "combo box",
    "scroll bar",
}
TEXT_FETCH_ROLES = {"paragraph", "heading", "label", "status bar", "alert"}
JOIN_CONTAINER_ROLES = {"section", "panel", "grouping", "table cell"}
CARD_ROLES = {"article", "document frame", "section", "region", "landmark", "panel", "grouping", "list item"}
CARD_DIRECT_ATTR_ROLES = {"article", "list item"}
CARD_CONTAINER_ATTR_ROLES = {"section", "panel", "grouping", "region", "landmark", "document frame"}
ADDRESS_BAR_NAMES = ("Address and search bar", "地址和搜索栏")
TRANSLATE_BUBBLE_TAB_NAMES = {
    "chinese (simplified)",
    "chinese (traditional)",
    "english",
    "中文（简体）",
    "中文(简体)",
    "中文（繁体）",
    "中文(繁体)",
    "英语",
    "英文",
}
FLOW_VIDEO_HOME_TAB_MARKERS = (
    "打造视频",
    "creative studio",
    "ai filmmaking",
    "filmmaking tool",
)
CARD_ID_RE = re.compile(
    r"(?:(?:task|job|generation|receipt|clip|track|card)[_ -]?id\s*[:=#]?\s*|^card[:_-])([A-Za-z0-9][A-Za-z0-9._:-]{2,95})",
    re.IGNORECASE,
)

def node_states(acc):
    try:
        st = acc.getState()
        return sorted({pyatspi.stateToString(s) for s in st.getStates()})
    except Exception:
        return []

TEXT_SAMPLE_LIMIT = 4096
CHILD_SAMPLE_LIMIT = 250
RECEIPT_NODE_LIMIT = 512

def node_text(acc, full=False):
    try:
        ti = acc.queryText()
        if ti.characterCount > 0:
            return ti.getText(0, ti.characterCount if full else min(ti.characterCount, TEXT_SAMPLE_LIMIT))
    except Exception:
        pass
    return ""

def node_bbox(acc):
    try:
        ext = acc.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        return [int(ext.x), int(ext.y), int(ext.width), int(ext.height)]
    except Exception:
        return [0, 0, 0, 0]

def node_attrs(acc):
    try:
        raw = acc.getAttributes() or []
        out = {}
        for item in raw:
            if ":" in item:
                k, v = item.split(":", 1)
                out[k.strip()] = v.strip()
        return out
    except Exception:
        return {}

def find_chromium_frames():
    desktop = pyatspi.Registry.getDesktop(0)
    frames = []
    for i in range(desktop.childCount):
        try:
            app = desktop.getChildAtIndex(i)
        except Exception:
            continue
        if app is None:
            continue
        app_name = (app.name or "").lower()
        if "chrom" not in app_name and "google chrome" not in app_name:
            continue
        for j in range(app.childCount):
            try:
                win = app.getChildAtIndex(j)
            except Exception:
                continue
            if win is not None:
                frames.append(win)
    return frames

def _is_file_dialog_window(win):
    try:
        role = win.getRoleName()
    except Exception:
        role = ""
    try:
        title = (win.name or "").strip().lower()
    except Exception:
        title = ""
    if role == "file chooser":
        return True
    if role == "dialog" and any(k in title for k in ("open", "file", "upload", "choose", "select", "打开", "选择", "上传")):
        return True
    if role != "frame" and any(k in title for k in ("open file", "open files", "select file", "file upload", "打开文件", "选择文件")):
        return True
    return False

def find_file_dialog_windows(frames):
    dialogs = [w for w in frames if _is_file_dialog_window(w)]
    if dialogs:
        return dialogs
    desktop = pyatspi.Registry.getDesktop(0)
    for i in range(desktop.childCount):
        try:
            app = desktop.getChildAtIndex(i)
            if app is None:
                continue
            app_name = (app.name or "").lower()
            if not any(k in app_name for k in ("portal", "zenity", "gtk", "file")):
                continue
            for j in range(app.childCount):
                win = app.getChildAtIndex(j)
                if win is not None and _is_file_dialog_window(win):
                    dialogs.append(win)
        except Exception:
            continue
    return dialogs

def select_target_frame():
    frames = find_chromium_frames()
    if not frames:
        return None, []
    browser_frames = [w for w in frames if not _is_file_dialog_window(w)]
    pool = browser_frames or frames
    target = pool[0]
    for win in pool:
        if "active" in node_states(win):
            target = win
            break
    return target, frames

def _collect_file_dialog_controls(dialog):
    entries, open_btns, cancel_btns, errors = [], [], [], []
    live_entries, live_open, live_cancel = [], [], []

    def scan(node, depth):
        if node is None or depth > 18:
            return
        try:
            role = node.getRoleName()
        except Exception:
            return
        try:
            name = (node.name or "").strip()
        except Exception:
            name = ""
        states = node_states(node)
        n_low = name.lower()
        if role in ("entry", "text") and "editable" in states and "enabled" in states and "showing" in states:
            txt = node_text(node, full=True).strip()
            is_search = any(k in n_low for k in ("search", "搜索", "filter", "筛选"))
            is_loc = (not is_search) and (
                any(k in n_low for k in ("location", "位置", "file name", "文件名", "name", "路径", "path"))
                or not n_low
            )
            if not is_search:
                entries.append({
                    "index": len(entries),
                    "name": name,
                    "text": txt,
                    "states": states,
                    "bbox": node_bbox(node),
                    "is_location": is_loc,
                })
                live_entries.append(node)
        elif role in ("push button", "button") and "enabled" in states and "showing" in states:
            txt = node_text(node).strip()
            lbl = (name or txt).strip().lower()
            if lbl in ("open", "打开", "choose", "选择", "select", "ok", "确定"):
                open_btns.append({"index": len(open_btns), "name": name or txt, "bbox": node_bbox(node)})
                live_open.append(node)
            elif lbl in ("cancel", "取消", "close", "关闭"):
                cancel_btns.append({"index": len(cancel_btns), "name": name or txt, "bbox": node_bbox(node)})
                live_cancel.append(node)
        elif role in ("alert", "label", "static") and "showing" in states:
            txt = (name or node_text(node)).strip()
            if txt and any(k in txt.lower() for k in ("not found", "does not exist", "cannot", "permission", "找不到", "不存在", "无法打开")):
                errors.append(txt[:200])
        try:
            count = min(node.childCount, 120)
        except Exception:
            count = 0
        for i in range(count):
            try:
                child = node.getChildAtIndex(i)
            except Exception:
                continue
            scan(child, depth + 1)

    scan(dialog, 0)
    return {
        "title": (dialog.name or "").strip(),
        "role": dialog.getRoleName(),
        "bbox": node_bbox(dialog),
        "location_entries": entries,
        "open_buttons": open_btns,
        "cancel_buttons": cancel_btns,
        "error_texts": errors,
    }, live_entries, live_open, live_cancel

def extract_card_id(name, desc, attrs, texts):
    for key in ("id", "data-task-id", "data-receipt-id"):
        val = attrs.get(key, "")
        if val:
            m = CARD_ID_RE.search(val)
            if m:
                return m.group(1)
            if val.startswith("task-") or val.startswith("gen-") or val.startswith("mus-") or val.startswith("vid-"):
                return val
    for s in [name, desc, *texts]:
        if not s:
            continue
        m = CARD_ID_RE.search(s)
        if m:
            return m.group(1)
    return None

def receipt_texts(root, depth_left, nested_cards, *, menu_item=None):
    # 普通回执的动作证据按原始字符数核对；页面采样和兄弟卡不占本卡的审阅预算。
    texts = {}
    pending = [(root, depth_left)]
    visited = 0
    try:
        while pending:
            node, depth = pending.pop()
            if node is None:
                return None
            if node in nested_cards:
                continue
            visited += 1
            name = node.name or ""
            desc = node.description or ""
            if max(len(name), len(desc)) > TEXT_SAMPLE_LIMIT:
                return None
            raw_text = ""
            try:
                interface = node.queryText()
            except NotImplementedError:
                pass
            else:
                length = interface.characterCount
                if not 0 <= length <= TEXT_SAMPLE_LIMIT:
                    return None
                if length:
                    raw_text = interface.getText(0, length)
                    if raw_text is None or len(raw_text) != length:
                        return None
            if node is root and menu_item is not None:
                # 复核根节点，返回的子树证据不能包含菜单项自身的名称。
                if (name.strip(), raw_text.strip(), desc.strip()) != (
                        menu_item["name"], menu_item["text"], menu_item["description"]):
                    return None
            else:
                for value in (name, raw_text, desc):
                    piece = value.strip()
                    if piece:
                        texts[piece] = None
            count = node.childCount
            if not 0 <= count <= CHILD_SAMPLE_LIMIT or (count and depth == 0):
                return None
            if visited + len(pending) + count > RECEIPT_NODE_LIMIT:
                return None
            pending.extend((node.getChildAtIndex(i), depth - 1) for i in reversed(range(count)))
    except (GLib.Error, RuntimeError, IndexError):
        return None
    return list(texts)

def history_entry_text(root, depth_left):
    # 只在明确的条目或正文节点内按顺序读取，历史面板本身不构成一条提示。
    visited = 0

    def read(node, depth):
        nonlocal visited
        visited += 1
        if node is None or "editable" in {pyatspi.stateToString(s) for s in node.getState().getStates()}:
            return None
        role = node.getRoleName()
        if role in ("button", "push button", "image"):
            return ""
        body = role in ("static", "text", "paragraph")
        if node is not root and not body and role not in JOIN_CONTAINER_ROLES:
            return None
        count = node.childCount
        if (not 0 <= count <= CHILD_SAMPLE_LIMIT or visited + count > RECEIPT_NODE_LIMIT
                or (count and not depth)):
            return None
        if node is not root and count and node_attrs(node).get("tag") in (
                "flow-grid-tile-container", "flow-editor-history-panel"):
            return None
        parts = []
        ended = False
        for i in range(count):
            part = read(node.getChildAtIndex(i), depth - 1)
            if part is None:
                return None
            if not part:
                ended = bool(parts)
            elif ended:
                return None
            else:
                parts.append(part)
        joined = "\n".join(parts)
        if not body:
            return joined or None
        try:
            ti = node.queryText()
        except NotImplementedError:
            text = ""
        else:
            length = ti.characterCount
            text = ti.getText(0, length) if length else ""
            if text is None or len(text) != length:
                return None
        if not text and not count:
            text = node.name or ""
        if not text.strip(" \n\t\r\ufffc"):
            return joined or None
        if "\ufffc" in text or (joined and text.split() != joined.split()):
            return None
        return text

    try:
        return read(root, depth_left)
    except (GLib.Error, RuntimeError, IndexError):
        return None

def entry_has_visible_draft(entry_acc):
    try:
        ti = entry_acc.queryText()
        r_len = ti.characterCount
        if not 0 <= r_len <= TEXT_SAMPLE_LIMIT:
            return True
        raw_root = ti.getText(0, r_len) if r_len else ""
        if raw_root is None:
            return True
        root_children = entry_acc.childCount
        if not 0 <= root_children <= 120:
            return True
        pending = []
        for i in range(root_children):
            child = entry_acc.getChildAtIndex(i)
            if child is not None:
                pending.append((child, 1))
    except Exception:
        return True
    if raw_root.strip(" \n\t\r\ufffc\u200b"):
        return True
    visited = 0
    while pending:
        node, depth = pending.pop()
        visited += 1
        if visited > 120 or depth > 10:
            return True
        try:
            st = {pyatspi.stateToString(s) for s in node.getState().getStates()}
            if "showing" not in st and "visible" not in st:
                continue
            r = node.getRoleName()
            if r in ("image", "graphic", "canvas", "video", "button", "push button", "toggle button", "link", "list item"):
                return True
            n_txt = ""
            try:
                d_ti = node.queryText()
            except NotImplementedError:
                pass
            else:
                d_len = d_ti.characterCount
                if not 0 <= d_len <= TEXT_SAMPLE_LIMIT:
                    return True
                if d_len:
                    raw_d = d_ti.getText(0, d_len)
                    if raw_d is None:
                        return True
                    n_txt = raw_d.strip(" \n\t\r\ufffc\u200b")
            n_name = (node.name or "").strip(" \n\t\r\ufffc\u200b")
            if n_txt or n_name:
                return True
            c_cnt = node.childCount
            if not 0 <= c_cnt <= 120:
                return True
            for i in range(c_cnt):
                ch = node.getChildAtIndex(i)
                if ch is not None:
                    pending.append((ch, depth + 1))
        except Exception:
            return True
    return False

def entry_visible_draft_text(entry_acc):
    # 仅在提示框多行 entry 子树内按顺序读取可见正文（兼容 contenteditable 的 \ufffc 子段落）；遇非文本子节点或超限返回 None。
    visited = 0

    def read(node, depth):
        nonlocal visited
        visited += 1
        if node is None or visited > 120 or depth > 10:
            return None
        role = node.getRoleName()
        if node is not entry_acc:
            st = {pyatspi.stateToString(s) for s in node.getState().getStates()}
            if "showing" not in st and "visible" not in st:
                return ""
            if role in ("image", "graphic", "canvas", "video", "button", "push button", "toggle button", "link", "list item"):
                return None
        try:
            ti = node.queryText()
        except NotImplementedError:
            raw = ""
        else:
            length = ti.characterCount
            if not 0 <= length <= TEXT_SAMPLE_LIMIT:
                return None
            raw = ti.getText(0, length) if length else ""
            if raw is None or len(raw) != length:
                return None
        cleaned = raw.strip(" \n\t\r\ufffc\u200b")
        if cleaned and "\ufffc" not in raw:
            return raw
        count = node.childCount
        if not 0 <= count <= 120:
            return None
        if count == 0:
            if node is entry_acc:
                return ""
            n_name = node.name or ""
            return n_name if n_name.strip(" \n\t\r\ufffc\u200b") else ""
        parts = []
        for i in range(count):
            part = read(node.getChildAtIndex(i), depth + 1)
            if part is None:
                return None
            if part.strip(" \n\t\r\ufffc\u200b"):
                parts.append(part)
        if not parts:
            return ""
        sep = "" if role in ("paragraph", "heading", "label") else "\n"
        return sep.join(parts)

    try:
        return read(entry_acc, 0)
    except Exception:
        return None

def walk(acc, depth, max_depth, out_texts, out_texts_set, out_controls, out_cards, address_holder, in_doc, history="", editable=False, in_menu=False, edit_document=False, inside_grid=False, music_chat_document=False, in_prompt_box=False, skip_grid_tiles=False):
    # 后序聚合 DOM 子树并剪枝非必要 D-Bus IPC，既保障重页快照速度，又避免内层 div 抢走卡片按钮或外层合并兄弟卡片。
    if acc is None or depth > max_depth:
        return [], [], False, ""
    address_holder["walk_nodes_visited"] += 1
    try:
        role = acc.getRoleName()
    except Exception:
        return [], [], False, ""

    now_in_doc = in_doc
    if not in_doc:
        if role == "page tab":
            address_holder["tab_count"] += 1
            return [], [], False, ""
        if role in CHROME_LEAF_SKIP_ROLES:
            return [], [], False, ""
        if role == "entry":
            if not address_holder["addr_found"]:
                try:
                    entry_name = (acc.name or "").strip()
                except Exception:
                    entry_name = ""
                if entry_name in ADDRESS_BAR_NAMES:
                    address_holder["url"] = node_text(acc).strip()
                    address_holder["addr_found"] = True
                    address_holder["addr_bbox"] = node_bbox(acc)
            return [], [], False, ""
        if role == "document web":
            states = node_states(acc)
            if "showing" not in states:
                return [], [], False, ""
            now_in_doc = True
            address_holder["has_doc"] = True
            address_holder["doc_busy"] = "busy" in states
            if not address_holder.get("doc_bbox") or address_holder["doc_bbox"][2] <= 0 or address_holder["doc_bbox"][3] <= 0:
                address_holder["doc_bbox"] = node_bbox(acc)
            if not address_holder["doc_title"]:
                try:
                    doc_name = (acc.name or "").strip()
                except Exception:
                    doc_name = ""
                if doc_name:
                    address_holder["doc_title"] = doc_name
        else:
            if depth < max_depth:
                try:
                    count = min(acc.childCount, CHILD_SAMPLE_LIMIT)
                except Exception:
                    count = 0
                for i in range(count):
                    try:
                        child = acc.getChildAtIndex(i)
                    except Exception:
                        continue
                    walk(
                        child,
                        depth + 1,
                        max_depth,
                        out_texts,
                        out_texts_set,
                        out_controls,
                        out_cards,
                        address_holder,
                        False,
                        skip_grid_tiles=skip_grid_tiles,
                    )
            return [], [], False, ""
    elif role == "document web":
        states = node_states(acc)
        if "showing" not in states:
            return [], [], False, ""

    address_holder["doc_nodes_visited"] += 1
    if role == "document web":
        edit_document = not in_doc and re.fullmatch(
            r"(?:https://)?flow\.google\.com/project/[A-Za-z0-9_-]+/edit/[A-Za-z0-9_-]+/?(?:[?#][^\s]*)?",
            address_holder["url"],
        ) is not None
        music_chat_document = not in_doc and re.fullmatch(
            r"(?:https://)?(?:www\.)?flowmusic\.app/session(?:/[A-Za-z0-9_-]+)?/?(?:[?#][^\s]*)?",
            address_holder["url"],
        ) is not None
        if not in_doc:
            address_holder["edit_document"] = edit_document
            address_holder["music_chat_document"] = music_chat_document

    sub_texts = []
    sub_texts_set = set()
    sub_controls = []
    sub_controls_set = set()
    name = ""
    desc = ""
    txt = ""

    try:
        count = min(acc.childCount, CHILD_SAMPLE_LIMIT)
    except Exception:
        count = 0

    attrs = node_attrs(acc) if not inside_grid and (count or role in CARD_ROLES or role in INTERACTIVE_ROLES) else {}
    is_grid_tile = attrs.get("tag") == "flow-grid-tile-container"
    effective_skip_grid = skip_grid_tiles and not edit_document and not music_chat_document
    if (
        effective_skip_grid
        and is_grid_tile
        and not inside_grid
        and role not in ("dialog", "alertdialog", "menu", "popup menu", "document web")
    ):
        # 仅核价轻量模式跳过历史网格卡片内部昂贵遍历，保留顶栏/门禁/弹窗/提示框/设置弹层/价格全部真实控件。
        address_holder["skipped_grid_tiles"] += 1
        return [], [], True, ""
    in_grid = inside_grid or is_grid_tile
    is_prompt_box = (not in_grid and role == "section" and attrs.get("tag") == "flow-base-prompt-box")
    now_in_prompt_box = (in_prompt_box or is_prompt_box) and not in_grid
    thumbnails_before = address_holder["thumbnail_count"]
    prompt_asset_imgs_before = address_holder.get("prompt_asset_image_count", 0)
    ctrl_obj = None
    if role != "document web":
        try:
            raw_name = acc.name or ""
            name = raw_name.strip()
        except Exception:
            raw_name = name = ""
        if role in INTERACTIVE_ROLES or role in CARD_DIRECT_ATTR_ROLES:
            try:
                desc = (acc.description or "").strip()
            except Exception:
                desc = ""
        if role == "static" and name:
            txt = ""
        elif role in INTERACTIVE_ROLES or role in TEXT_FETCH_ROLES or (count == 0 and not name):
            txt = node_text(acc, full=role == "menu item").strip()
        states = node_states(acc) if role in INTERACTIVE_ROLES else []
        if role in ("dialog", "alertdialog") and "showing" in node_states(acc):
            address_holder["has_open_dialog"] = True
        elif role in ("menu", "popup menu") and count > 0 and "showing" in node_states(acc):
            address_holder["has_open_dialog"] = True

        if (role == "image" and name.casefold() in ("生成的视频缩略图", "generated video thumbnail")) or (
            inside_grid and role == "video" and name.casefold() in ("生成的视频", "generated video")
            and node_attrs(acc).get("tag") == "video"
        ):
            address_holder["thumbnail_count"] += 1
        if (
            now_in_prompt_box
            and not in_grid
            and not in_menu
            and not editable
            and role not in ("entry", "text", "list item")
            and any(
                any(mk in piece.lower() for mk in ("正在上传", "上传中", "正在处理媒体", "uploading", "processing upload", "uploading media"))
                for piece in (name, txt, desc)
                if piece
            )
        ):
            address_holder["prompt_box_uploading"] = True
        if (
            now_in_prompt_box
            and not in_grid
            and not in_menu
            and role == "image"
            and name.casefold() in ("素材图片", "asset image", "ingredient image", "reference image")
        ):
            address_holder["prompt_asset_image_count"] = address_holder.get("prompt_asset_image_count", 0) + 1
        if not in_grid and "/edit/" in address_holder["url"]:
            editable = editable or role in ("entry", "password text") or "editable" in node_states(acc)
            if not editable:
                if role in CARD_CONTAINER_ATTR_ROLES and attrs.get("tag") == "flow-editor-history-panel":
                    history = "panel"
                if history == "panel" and role == "landmark" and name.casefold() in ("历史记录", "history"):
                    history = "landmark"
                if edit_document and history == "landmark" and role in ("list item", "article", "static", "text", "paragraph"):
                    entry = history_entry_text(acc, max_depth - depth)
                    if entry:
                        address_holder["history_texts"].append(entry)
                    history = "entry"
                if edit_document and not history and role == "video" and node_attrs(acc).get("tag") == "video":
                    address_holder["player_video_count"] += 1
            in_menu = edit_document and (in_menu or role in ("menu", "popup menu"))

        if music_chat_document:
            if not editable and (role in ("entry", "password text") or "editable" in (states if role in INTERACTIVE_ROLES else node_states(acc))):
                editable = True
            # 仅在官方 Flow Music 聊天页对非可编辑正文采集规范化 SHA-256 摘要（绝不输出原文、绝不扩大 texts 512 限制）。
            if not editable and role in ("static", "paragraph", "text", "label", "section"):
                digests = address_holder["music_chat_digests"]
                seen_digests = address_holder["music_chat_digests_seen"]
                cursor = len(out_controls)
                for raw_piece in (name, txt):
                    if not raw_piece:
                        continue
                    norm_piece = " ".join(raw_piece.split())
                    if not (22 <= len(norm_piece) <= 16384):
                        continue
                    digest = hashlib.sha256(norm_piece.encode("utf-8")).hexdigest()
                    key = (digest, cursor)
                    if key not in seen_digests and len(digests) < 1024:
                        seen_digests.add(key)
                        digests.append({"sha256": digest, "control_cursor": cursor, "role": role})

        for piece in (name, txt, desc):
            if piece:
                if len(piece) <= 512 and piece not in out_texts_set:
                    out_texts_set.add(piece)
                    out_texts.append(piece)
                if piece not in sub_texts_set:
                    sub_texts_set.add(piece)
                    sub_texts.append(piece)

        if role in INTERACTIVE_ROLES:
            idx = len(out_controls)
            if address_holder.get("live_controls") is not None:
                address_holder["live_controls"].append(acc)
            ctrl_obj = {
                "in_menu": in_menu and not in_grid,
                "in_grid": in_grid,
                "index": idx,
                "role": role,
                "name": name,
                "text": txt,
                "description": desc,
                "states": states,
                "bbox": node_bbox(acc),
            }
            if now_in_prompt_box and not in_grid and not in_menu:
                ctrl_obj["in_prompt_box"] = True
            if effective_skip_grid:
                ctrl_obj["snapshot_mode"] = "quote"
            if role in ("entry", "text") and "multi line" in states:
                has_draft = entry_has_visible_draft(acc)
                ctrl_obj["has_draft"] = has_draft
                if now_in_prompt_box and not in_grid and not in_menu and has_draft:
                    draft_raw = entry_visible_draft_text(acc)
                    if isinstance(draft_raw, str) and draft_raw.strip():
                        stripped_draft = draft_raw.strip()
                        draft_sha = hashlib.sha256(stripped_draft.encode("utf-8")).hexdigest()
                        draft_norm_sha = hashlib.sha256(" ".join(stripped_draft.split()).encode("utf-8")).hexdigest()
                        ctrl_obj["draft_sha256"] = draft_sha
                        ctrl_obj["draft_norm_sha256"] = draft_norm_sha
                        ctrl_obj["draft_tile_id"] = "tile-" + draft_sha[:16] + "-1"
                        ctrl_obj["draft_char_len"] = len(stripped_draft)
            if role == "slider" and name.casefold() in ("时长", "duration") and not in_grid:
                ctrl_obj["tag"] = attrs.get("tag")
                try:
                    value = acc.queryValue()
                    offset = value.currentValue
                    if ((value.minimumValue, value.maximumValue, value.minimumIncrement) == (0, 12, 1)
                            and offset in range(13)):
                        ctrl_obj["duration_seconds"] = 3 + int(offset)
                except (AttributeError, NotImplementedError, GLib.Error):
                    ctrl_obj["duration_seconds"] = None
            out_controls.append(ctrl_obj)
            sub_controls_set.add(idx)
            sub_controls.append(idx)

    player_videos_before = address_holder["player_video_count"]
    controls_before = len(out_controls)
    first_nested_card = len(out_cards)
    child_emitted = False
    direct_static_texts = []
    if depth < max_depth:
        for i in range(count):
            try:
                child = acc.getChildAtIndex(i)
            except Exception:
                continue
            c_texts, c_ctrls, c_emit, c_leaf = walk(
                child,
                depth + 1,
                max_depth,
                out_texts,
                out_texts_set,
                out_controls,
                out_cards,
                address_holder,
                now_in_doc, history, editable, in_menu, edit_document, in_grid, music_chat_document, now_in_prompt_box, skip_grid_tiles,
            )
            if c_leaf:
                direct_static_texts.append(c_leaf)
            if c_emit:
                child_emitted = True
            else:
                for pt in c_texts:
                    if pt not in sub_texts_set:
                        sub_texts_set.add(pt)
                        sub_texts.append(pt)
                for ci in c_ctrls:
                    if ci not in sub_controls_set:
                        sub_controls_set.add(ci)
                        sub_controls.append(ci)

    if (
        ctrl_obj is not None
        and now_in_prompt_box
        and not in_grid
        and not in_menu
        and role in ("button", "push button")
        and address_holder.get("prompt_asset_image_count", 0) - prompt_asset_imgs_before == 1
    ):
        ctrl_obj["has_prompt_asset_image"] = True

    if role == "menu item" and in_menu and not in_grid:
        ctrl_obj["menu_texts"] = receipt_texts(acc, max_depth - depth, (), menu_item=ctrl_obj)
        # 首次遍历看到的额外说明也必须合规，但不能替复核时已消失的子节点作证。
        ctrl_obj["menu_extra_texts"] = [t for t in sub_texts if t not in (name, txt, desc)]

    if (
        music_chat_document
        and not editable
        and len(out_controls) == controls_before
        and role in ("paragraph", "section", "panel", "grouping")
    ):
        seen_digests = address_holder["music_chat_digests_seen"]
        digests = address_holder["music_chat_digests"]
        for parts in (direct_static_texts, sub_texts):
            if len(parts) < 2:
                continue
            norm_joined = " ".join(" ".join(parts).split())
            if 22 <= len(norm_joined) <= 16384:
                digest = hashlib.sha256(norm_joined.encode("utf-8")).hexdigest()
                key = (digest, controls_before)
                if key not in seen_digests and len(digests) < 1024:
                    seen_digests.add(key)
                    digests.append({"sha256": digest, "control_cursor": controls_before, "role": role})

    if role in JOIN_CONTAINER_ROLES and len(direct_static_texts) >= 2:
        joined = " ".join(direct_static_texts)
        if (edit_document and not history and not editable and role == "section"
                and address_holder["player_video_count"] > player_videos_before
                and "editor-area" in attrs.get("class", "").split()
                and (timeline := re.fullmatch(
                    r"(?:当前时间[：:]\s*\d{2}:\d{2}:\d{2}\s+总时长[：:]|Current time:\s*\d{2}:\d{2}:\d{2}\s+Total duration:)\s*00:(0[1-9]|[12][0-9]|30):00",
                    joined, re.I,
                ))):
            address_holder["player_durations"].append(int(timeline[1]))
        if len(joined) <= 256:
            if joined not in out_texts_set:
                out_texts_set.add(joined)
                out_texts.append(joined)
            if joined not in sub_texts_set:
                sub_texts_set.add(joined)
                sub_texts.append(joined)

    if is_grid_tile or (role in CARD_ROLES and not inside_grid):
        if is_grid_tile:
            cid = "tile-" + hashlib.sha256(name.encode("utf-8")).hexdigest()[:16]
        else:
            card_attrs = attrs if (role in CARD_DIRECT_ATTR_ROLES or (
                not child_emitted and ((role == "panel" and name) or 1 <= len(sub_controls) <= 12)
            )) else {}
            cid = extract_card_id(name, desc, card_attrs, [] if child_emitted else sub_texts)
        if cid:
            card_obj = {
                "card_id": cid,
                "name": name or cid,
                "texts": sub_texts,
                "control_indices": sub_controls,
            }
            if is_grid_tile:
                card_obj["is_grid_tile"] = True
                card_obj["video_thumbnail"] = address_holder["thumbnail_count"] > thumbnails_before
                card_obj["bbox"] = node_bbox(acc)
            else:
                reviewed = receipt_texts(acc, max_depth - depth, address_holder["card_roots"][first_nested_card:])
                if reviewed is None:
                    card_obj["receipt_incomplete"] = True
                else:
                    card_obj["texts"] = list(dict.fromkeys([*reviewed, *sub_texts]))
            address_holder["card_roots"].append(acc)
            out_cards.append(card_obj)
            return [], [], True, ""

    leaf_text = ""
    if role == "static":
        leaf_text = name or txt or (" ".join(direct_static_texts) if direct_static_texts else "")
    return sub_texts, sub_controls, child_emitted, leaf_text

def find_address_bar(acc, depth, max_depth):
    if acc is None or depth > max_depth:
        return None
    try:
        role = acc.getRoleName()
    except Exception:
        return None
    if role == "document web" or role in CHROME_LEAF_SKIP_ROLES:
        return None
    if role == "entry":
        try:
            entry_name = (acc.name or "").strip()
        except Exception:
            entry_name = ""
        if entry_name in ADDRESS_BAR_NAMES:
            return acc
        return None
    if depth >= max_depth:
        return None
    try:
        count = min(acc.childCount, 250)
    except Exception:
        count = 0
    for i in range(count):
        try:
            child = acc.getChildAtIndex(i)
        except Exception:
            continue
        found = find_address_bar(child, depth + 1, max_depth)
        if found is not None:
            return found
    return None

def find_control_by_index(acc, depth, max_depth, in_doc, target_idx, counter, require_menu=False, in_menu=False, verified_editor=False, skip_grid_tiles=False):
    if acc is None or depth > max_depth:
        return None
    try:
        role = acc.getRoleName()
    except Exception:
        return None
    now_in_doc = in_doc
    if not in_doc:
        if role in CHROME_LEAF_SKIP_ROLES or role == "entry":
            return None
        if role == "document web":
            if "showing" not in node_states(acc):
                return None
            now_in_doc = True
    elif role == "document web":
        if "showing" not in node_states(acc):
            return None

        # 嵌套文档仍参与全局索引计数，但其菜单不属于当前资产详情。
        in_menu = None
    count = None
    if skip_grid_tiles and now_in_doc and role != "document web" and role not in ("dialog", "alertdialog", "menu", "popup menu"):
        try:
            count = min(acc.childCount, CHILD_SAMPLE_LIMIT)
        except Exception:
            count = 0
        if (count or role in CARD_ROLES or role in INTERACTIVE_ROLES) and node_attrs(acc).get("tag") == "flow-grid-tile-container":
            return None
    if verified_editor and now_in_doc and in_menu is not None and node_attrs(acc).get("tag") == "flow-grid-tile-container":
        in_menu = None
    if now_in_doc and in_menu is not None and role in ("menu", "popup menu"):
        in_menu = True
    if now_in_doc and role != "document web" and role in INTERACTIVE_ROLES:
        counter[0] += 1
        if counter[0] - 1 == target_idx:
            return acc if (not verified_editor or in_menu is not None) and (not require_menu or in_menu) else None

    if depth >= max_depth:
        return None
    if count is None:
        try:
            count = min(acc.childCount, CHILD_SAMPLE_LIMIT)
        except Exception:
            count = 0
    for i in range(count):
        try:
            child = acc.getChildAtIndex(i)
        except Exception:
            continue
        found = find_control_by_index(child, depth + 1, max_depth, now_in_doc, target_idx, counter, require_menu, in_menu, verified_editor, skip_grid_tiles)
        if found is not None:
            return found
    return None

def original_receipt_label(acc, expected_name):
    if acc.name != expected_name or (acc.description or "").strip().casefold() not in ("", expected_name.casefold()):
        return False
    try:
        text = acc.queryText()
        if text.getText(0, text.characterCount).strip().casefold() not in ("", expected_name.casefold()):
            return False
    except NotImplementedError:
        pass
    if acc.childCount == 0:
        return True
    if acc.childCount != 1:
        return False
    child = acc.getChildAtIndex(0)
    return child.getRoleName() == "static" and child.childCount == 0 and original_receipt_label(child, expected_name)

def receipt_ancestor_matches(acc, card_id):
    parent = acc.parent
    while parent is not None:
        role = parent.getRoleName()
        if role == "document web":
            return False
        attrs = node_attrs(parent)
        if attrs.get("tag") == "flow-grid-tile-container":
            return False
        if role in CARD_ROLES:
            cid = extract_card_id("", "", attrs, [])
            if cid:
                return cid == card_id
            named = CARD_ID_RE.fullmatch((parent.name or "").strip())
            if named:
                return named.group(1) == card_id
        parent = parent.parent
    return False

def activate_receipt(card_id, expected_url, idx_arg, expected_role, expected_name, fmt):
    idx = int(idx_arg)
    live_controls = []
    page = collect(live_controls)
    if not page or not expected_url or page["address_url"] != expected_url:
        return False
    cards = [card for card in page["cards"] if card["card_id"] == card_id]
    if len(cards) != 1:
        return False
    card = cards[0]
    if card.get("is_grid_tile") or card.get("receipt_incomplete") or _receipt_has_unassigned_fee(card["texts"]):
        return False
    labels = RECEIPT_LABELS[fmt]
    matches = [i for i in card["control_indices"] if page["controls"][i]["name"].casefold() in labels]
    if matches != [idx] or page["controls"][idx]["in_grid"]:
        return False
    acc = live_controls[idx]
    if (expected_role not in ("button", "push button", "link", "menu item")
            or expected_name.casefold() not in labels or acc.getRoleName() != expected_role
            or not receipt_ancestor_matches(acc, card_id)
            or not {"enabled", "sensitive", "showing"} <= set(node_states(acc))
            or not original_receipt_label(acc, expected_name)):
        return False
    action = acc.queryAction()
    activation = [i for i in range(action.nActions) if action.getName(i) in ("click", "press", "activate")]
    return len(activation) == 1 and bool(action.doAction(activation[0]))

FLOW_ROOT_URL_RE = re.compile(r"(?:https://)?flow\.google\.com/?(?:[?#][^\s]*)?", re.IGNORECASE)
FLOW_MARKETING_CTA_LABELS = (
    "create with google flow",
    "使用 google flow 开启创作",
    "使用 google flow 创建",
    "使用 google flow 创作",
    "sign in",
    "log in",
    "sign in with google",
    "登录",
    "使用 google 账号登录",
)
FLOW_SIGNED_OUT_HINT_TOKENS = (
    "signed out",
    "sign in to continue",
    "log in to continue",
    "choose an account",
    "账号已退出",
    "请先登录",
)
FLOW_SIGNED_IN_WORKSPACE_LABELS = (
    "新建项目",
    "new project",
    "create project",
    "创建项目",
    "账号详情",
    "account details",
    "google 账号",
    "google account",
    "设置触发器",
    "settings trigger",
    "开始生成",
    "generate",
)

def is_google_auth_url(raw):
    val = (raw or "").strip()
    if not val:
        return False
    if "://" not in val:
        val = "https://" + val
    try:
        parsed = urllib.parse.urlsplit(val)
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    path = (parsed.path or "").lower()
    return (
        host == "accounts.google.com"
        or host.endswith(".accounts.google.com")
        or "/servicelogin" in path
        or "/signin" in path
    )

def find_showing_document(acc, depth, max_depth):
    if acc is None or depth > max_depth:
        return None
    try:
        role = acc.getRoleName()
    except Exception:
        return None
    if role == "document web":
        return acc if "showing" in node_states(acc) else None
    if role in CHROME_LEAF_SKIP_ROLES or role == "entry" or depth >= max_depth:
        return None
    try:
        count = min(acc.childCount, 250)
    except Exception:
        count = 0
    for i in range(count):
        try:
            child = acc.getChildAtIndex(i)
        except Exception:
            continue
        found = find_showing_document(child, depth + 1, max_depth)
        if found is not None:
            return found
    return None

def probe_flow_root_landing(doc_acc, max_nodes=500, max_depth=16, max_seconds=3.5):
    # 轻量有界 BFS 识别未登录营销重页（仅在 flow.google.com/ 根页触发；不读凭据/密码，有真实创作或项目入口立即放行）。
    deadline = time.monotonic() + max_seconds
    queue = collections.deque([(doc_acc, 0)])
    visited = 0
    hit_limit = False
    has_workspace = False
    marketing_ctas = []
    seen_ctas = set()
    signed_out_texts = []
    seen_texts = set()

    while queue:
        if visited >= max_nodes or time.monotonic() >= deadline:
            hit_limit = True
            break
        node, depth = queue.popleft()
        visited += 1
        try:
            role = node.getRoleName()
        except Exception:
            continue
        if role != "document web":
            try:
                name = (node.name or "").strip()
            except Exception:
                name = ""
            if not name and role in ("button", "push button", "link"):
                name = node_text(node).strip()
            name_low = " ".join(name.split()).lower()
            if role in ("entry", "password text"):
                if "editable" in node_states(node):
                    has_workspace = True
                    break
            if role in ("button", "push button", "link") and name_low:
                if any(kw in name_low for kw in FLOW_SIGNED_IN_WORKSPACE_LABELS):
                    has_workspace = True
                    break
                if any(kw in name_low for kw in FLOW_MARKETING_CTA_LABELS):
                    key = (role, name)
                    if key not in seen_ctas:
                        seen_ctas.add(key)
                        marketing_ctas.append({"role": role, "name": name})
            if name_low and any(tok in name_low for tok in FLOW_SIGNED_OUT_HINT_TOKENS):
                if name not in seen_texts:
                    seen_texts.add(name)
                    signed_out_texts.append(name)
        if depth < max_depth:
            try:
                count = min(node.childCount, 120)
            except Exception:
                count = 0
            for i in range(count):
                try:
                    child = node.getChildAtIndex(i)
                except Exception:
                    continue
                if child is not None:
                    queue.append((child, depth + 1))

    is_marketing = (not has_workspace) and bool(marketing_ctas or signed_out_texts)
    return {
        "is_marketing": is_marketing,
        "has_workspace": has_workspace,
        "hit_limit": hit_limit,
        "marketing_ctas": marketing_ctas,
        "signed_out_texts": signed_out_texts,
    }

def collect(live_controls=None, live_card_roots=None, *, skip_grid_tiles=False):
    target, frames = select_target_frame()
    if target is None:
        return None
    # 同时记录是否存在打开的文件选择对话框窗口（用于首尾帧/参考图/源视频本地文件选择）
    dialog_titles = [
        ((w.name or "").strip() or w.getRoleName())
        for w in find_file_dialog_windows(frames)
        if w is not target
    ]
    window_bbox = node_bbox(target)
    if live_controls is None:
        addr_acc = find_address_bar(target, 0, 14)
        quick_url = node_text(addr_acc).strip() if addr_acc is not None else ""
        quick_addr_bbox = node_bbox(addr_acc) if addr_acc is not None else [0, 0, 0, 0]
        if is_google_auth_url(quick_url):
            # Google 登录/账号选择页直接快速返回，绝不深度遍历账号页或触碰凭据输入控件。
            doc_acc = find_showing_document(target, 0, 14)
            doc_busy = "busy" in node_states(doc_acc) if doc_acc is not None else False
            try:
                doc_title = (doc_acc.name or "").strip() if doc_acc is not None else ""
            except Exception:
                doc_title = ""
            doc_bbox = node_bbox(doc_acc) if doc_acc is not None else [0, 0, 0, 0]
            return {
                "window_title": (target.name or "").strip(),
                "window_bbox": window_bbox,
                "doc_title": doc_title,
                "doc_bbox": doc_bbox,
                "has_document": doc_acc is not None,
                "doc_busy": doc_busy,
                "address_url": quick_url,
                "address_bbox": quick_addr_bbox,
                "file_dialogs": dialog_titles,
                "texts": [],
                "controls": [],
                "cards": [],
                "history_texts": [],
                "music_chat_digests": [],
                "video_duration_seconds": None,
                "eight_seconds": False,
                "snapshot_mode": "quote" if skip_grid_tiles else "full",
                "skipped_grid_tiles": 0,
                "walk_nodes_visited": 0,
                "doc_nodes_visited": 0,
            }
        if FLOW_ROOT_URL_RE.fullmatch(quick_url) is not None:
            doc_acc = find_showing_document(target, 0, 14)
            if doc_acc is not None:
                probe = probe_flow_root_landing(doc_acc)
                if probe["is_marketing"] and probe["hit_limit"]:
                    # 重型未登录营销首页（如 AI Creative Studio 完整遍历超 20s）：轻量探测确认无创作框且带明确入口后立即短路返回。
                    doc_busy = "busy" in node_states(doc_acc)
                    try:
                        doc_title = (doc_acc.name or "").strip()
                    except Exception:
                        doc_title = ""
                    doc_bbox = node_bbox(doc_acc)
                    cta_controls = [
                        {
                            "in_menu": False,
                            "in_grid": False,
                            "index": i,
                            "role": item["role"],
                            "name": item["name"],
                            "text": item["name"],
                            "description": "",
                            "states": ["enabled", "sensitive", "showing", "visible"],
                            "bbox": [0, 0, 0, 0],
                        }
                        for i, item in enumerate(probe["marketing_ctas"])
                    ]
                    shallow_texts = list(dict.fromkeys([
                        *[item["name"] for item in probe["marketing_ctas"]],
                        *probe["signed_out_texts"],
                    ]))
                    return {
                        "window_title": (target.name or "").strip(),
                        "window_bbox": window_bbox,
                        "doc_title": doc_title,
                        "doc_bbox": doc_bbox,
                        "has_document": True,
                        "doc_busy": doc_busy,
                        "address_url": quick_url,
                        "address_bbox": quick_addr_bbox,
                        "file_dialogs": dialog_titles,
                        "texts": shallow_texts,
                        "controls": cta_controls,
                        "cards": [],
                        "history_texts": [],
                        "music_chat_digests": [],
                        "video_duration_seconds": None,
                        "eight_seconds": False,
                        "marketing_landing": True,
                        "snapshot_mode": "quote" if skip_grid_tiles else "full",
                        "skipped_grid_tiles": 0,
                        "walk_nodes_visited": 0,
                        "doc_nodes_visited": 0,
                    }
    texts, texts_set, controls, cards = [], set(), [], []
    holder = {
        "url": "",
        "doc_title": "",
        "doc_bbox": [0, 0, 0, 0],
        "has_doc": False,
        "doc_busy": False,
        "addr_found": False,
        "addr_bbox": [0, 0, 0, 0],
    }
    holder.update(
        card_roots=[],
        live_controls=live_controls,
        thumbnail_count=0,
        prompt_asset_image_count=0,
        prompt_box_uploading=False,
        has_open_dialog=False,
        history_texts=[],
        player_durations=[],
        player_video_count=0,
        music_chat_digests=[],
        music_chat_digests_seen=set(),
        edit_document=False,
        music_chat_document=False,
        skipped_grid_tiles=0,
        walk_nodes_visited=0,
        doc_nodes_visited=0,
        tab_count=0,
    )
    walk(target, 0, 28, texts, texts_set, controls, cards, holder, False, skip_grid_tiles=skip_grid_tiles)
    if (
        skip_grid_tiles
        and live_controls is None
        and holder["skipped_grid_tiles"] > 0
        and holder["has_doc"]
        and not holder["doc_busy"]
        and not controls
        and not holder["has_open_dialog"]
    ):
        # 若跳过历史卡片后非网格区完全无交互控件，自动只读完整回退，绝不丢失有效页面证据。
        full_snap = collect(live_controls=None, live_card_roots=live_card_roots, skip_grid_tiles=False)
        if full_snap is not None:
            full_snap["fallback_from_quote"] = True
            full_snap["fallback_reason"] = "empty_non_grid_controls"
        return full_snap
    durations = holder["player_durations"]
    duration = durations[0] if len(durations) == 1 else None
    # 真实 Flow 项目网格新卡插入在顶部，倒序按同名提示词哈希分配递增序号，保证旧卡 ID 稳定不漂移且不泄露原文。
    tile_counts = {}
    for card in reversed(cards):
        if card.get("is_grid_tile"):
            prefix = card["card_id"]
            occ = tile_counts.get(prefix, 0) + 1
            tile_counts[prefix] = occ
            card["card_id"] = f"{prefix}-{occ}"
    if live_card_roots is not None:
        live_card_roots.extend(holder["card_roots"])
    effective_quote = bool(skip_grid_tiles and not holder["edit_document"] and not holder["music_chat_document"])
    return {
        "window_title": (target.name or "").strip(),
        "window_bbox": window_bbox,
        "tab_count": holder["tab_count"],
        "doc_title": holder["doc_title"],
        "doc_bbox": holder["doc_bbox"],
        "has_document": holder["has_doc"],
        "doc_busy": holder["doc_busy"],
        "address_url": holder["url"],
        "address_bbox": holder["addr_bbox"],
        "file_dialogs": dialog_titles,
        "has_open_dialog": holder["has_open_dialog"],
        "prompt_box_uploading": bool(holder.get("prompt_box_uploading", False)),
        "texts": texts,
        "controls": controls,
        "cards": cards,
        "history_texts": holder["history_texts"],
        "music_chat_digests": holder["music_chat_digests"],
        "video_duration_seconds": duration,
        "eight_seconds": duration == 8,
        "snapshot_mode": "quote" if effective_quote else "full",
        "skipped_grid_tiles": holder["skipped_grid_tiles"],
        "walk_nodes_visited": holder["walk_nodes_visited"],
        "doc_nodes_visited": holder["doc_nodes_visited"],
    }

def collect_browser_tabs(acc, depth, max_depth, tabs):
    if acc is None or depth > max_depth:
        return
    try:
        role = acc.getRoleName()
    except Exception:
        return
    if role == "document web":
        return
    if role == "page tab":
        try:
            title = (acc.name or "").strip()
        except Exception:
            title = ""
        if title and title.lower() not in TRANSLATE_BUBBLE_TAB_NAMES:
            tabs.append((acc, title, node_states(acc)))
        return
    if role in CHROME_LEAF_SKIP_ROLES:
        return
    if depth >= max_depth:
        return
    try:
        count = min(acc.childCount, 250)
    except Exception:
        count = 0
    for i in range(count):
        try:
            child = acc.getChildAtIndex(i)
        except Exception:
            continue
        collect_browser_tabs(child, depth + 1, max_depth, tabs)

def match_channel_tab_rank(channel, title):
    low = title.lower()
    if channel == "flow_music":
        if "flow music" in low or "flowmusic" in low:
            return 0
        return None
    if channel == "flow_video":
        if "music" in low:
            return None
        is_video_tab = (
            "google flow" in low
            or low == "flow"
            or low.startswith("flow -")
            or low.startswith("flow video")
        )
        if not is_video_tab:
            return None
        if any(mk in low for mk in FLOW_VIDEO_HOME_TAB_MARKERS):
            return 3
        if "google flow" in low and any(sep in title for sep in ("-", "—", "·", "|", ":")):
            return 0
        if low not in ("google flow", "flow"):
            return 1
        return 2
    return None

def _do_exact_press(acc):
    # 官方按钮实测 action 为 ['press', 'showContextMenu']，仅执行唯一的 press，绝不回退索引 0 或右键菜单。
    try:
        act = acc.queryAction()
        press_indices = [
            i for i in range(act.nActions)
            if (act.getName(i) or "").strip().lower() == "press"
        ]
    except Exception:
        return False, False
    if len(press_indices) != 1:
        return False, False
    try:
        return True, bool(act.doAction(press_indices[0]))
    except Exception:
        return True, False

def _live_ancestor_check(acc, *, want_tag, expected_name=None, expected_node=None, expected_bbox=None, forbid_tags=()):
    parent = getattr(acc, "parent", None)
    depth = 0
    while parent is not None and depth < 32:
        depth += 1
        try:
            role = parent.getRoleName()
        except Exception:
            return False
        if role in ("menu", "popup menu"):
            return False
        if role == "document web":
            return False
        attrs = node_attrs(parent)
        tag = attrs.get("tag")
        if tag in forbid_tags:
            return False
        if tag == want_tag:
            if expected_node is not None and parent != expected_node:
                return False
            if expected_bbox is not None and node_bbox(parent) != expected_bbox:
                return False
            if expected_name is None:
                return True
            try:
                return (parent.name or "").strip() == expected_name
            except Exception:
                return False
        parent = getattr(parent, "parent", None)
    return False

def _live_button_safe_label(acc, expected_name, allowed_lower):
    try:
        role = acc.getRoleName()
        name = (acc.name or "").strip()
        desc = (acc.description or "").strip()
    except Exception:
        return False
    if role not in ("button", "push button"):
        return False
    if name != expected_name or name.casefold() not in allowed_lower:
        return False
    if not {"enabled", "sensitive", "showing"} <= set(node_states(acc)):
        return False
    if desc and desc.casefold() not in allowed_lower:
        return False
    txt = node_text(acc).strip(" \n\t\r\ufffc\u200b").lower()
    dangerous = ("重试", "retry", "删除", "delete", "开始生成", "生成视频", "generate", "create", "反馈", "feedback", "发送", "send", "提交", "submit")
    if txt and any(bad in txt for bad in dangerous):
        return False
    return True

def _live_prompt_box_overview(page, live_controls):
    controls = page.get("controls", [])
    texts_low = [str(t).strip().lower() for t in page.get("texts", []) if isinstance(t, str)]
    has_blocking_overlay = (
        bool(page.get("file_dialogs"))
        or bool(page.get("has_open_dialog"))
        or bool(page.get("doc_busy"))
        or any(c.get("in_menu") for c in controls)
        or any("使用新的 flow 智能体" in t or "use the new flow agent" in t for t in texts_low)
        or any("适用于此项目的智能体设置" in t or "agent settings for this project" in t for t in texts_low)
    )
    prompt_entries = []
    other_draft_present = False
    chip_indices = []
    chip_named_indices = []
    clear_indices = []
    remove_slot_count = 0
    picker_open = False
    for ci, ctrl in enumerate(controls):
        c_role = ctrl.get("role")
        c_states = set(ctrl.get("states", []))
        if {"hidden", "invisible"} & c_states:
            continue
        c_name = str(ctrl.get("name", "")).strip()
        c_text = str(ctrl.get("text", "")).strip()
        c_desc = str(ctrl.get("description", "")).strip()
        n_low = c_name.casefold()
        full_low = f"{c_name} {c_text} {c_desc}".lower()
        if ctrl.get("in_grid") or ctrl.get("in_menu"):
            continue
        if c_role == "list item" and any(mk in full_low for mk in ("图片", "图像", "image", "photo", "视频", "video", ".png", ".jpg", ".jpeg", ".webp", ".mp4")):
            picker_open = True
        if c_role in ("entry", "text") and "sensitive" in c_states:
            if ctrl.get("in_prompt_box") is True and "multi line" in c_states:
                prompt_entries.append(ctrl)
            elif "editable" in c_states and not (
                "single line" in c_states and any(bad in n_low for bad in ("address and search bar", "地址和搜索栏", "可编辑文本", "editable text", "搜索", "search"))
            ):
                if ctrl.get("has_draft") or c_text.strip(" \n\t\r\ufffc\u200b"):
                    other_draft_present = True
        if ctrl.get("in_prompt_box") is True and c_role in ("button", "push button"):
            if n_low in ("素材", "asset", "ingredient"):
                chip_named_indices.append(ci)
                if "enabled" in c_states and ctrl.get("has_prompt_asset_image") is True:
                    chip_indices.append(ci)
            if "enabled" in c_states and n_low in ("清除提示", "clear prompt"):
                clear_indices.append(ci)
        if c_role in ("button", "push button", "toggle button") and "enabled" in c_states:
            if any(mk in full_low for mk in (
                "移除首帧", "删除首帧", "清除首帧", "替换首帧", "remove start frame", "remove first frame",
                "移除尾帧", "删除尾帧", "清除尾帧", "替换尾帧", "remove end frame", "remove last frame",
                "移除参考图", "删除参考图", "移除素材", "移除成分", "移除图片", "移除媒体", "remove reference", "remove ingredient", "remove asset",
            )):
                remove_slot_count += 1
    return {
        "has_blocking_overlay": has_blocking_overlay or picker_open,
        "prompt_entries": prompt_entries,
        "other_draft_present": other_draft_present,
        "chip_indices": chip_indices,
        "chip_named_indices": chip_named_indices,
        "clear_indices": clear_indices,
        "remove_slot_count": remove_slot_count,
    }

def main():
    cmd = sys.argv[1]
    if cmd == "inspect_file_dialog":
        frames = find_chromium_frames()
        dialogs = find_file_dialog_windows(frames)
        if not dialogs:
            print(json.dumps({"ok": True, "found": False}))
            return 0
        dlg = next((d for d in dialogs if "active" in node_states(d)), dialogs[0])
        info, _, _, _ = _collect_file_dialog_controls(dlg)
        info["ok"] = True
        info["found"] = True
        print(json.dumps(info, ensure_ascii=False))
        return 0
    if cmd == "file_dialog_act":
        op = sys.argv[2] if len(sys.argv) >= 3 else ""
        frames = find_chromium_frames()
        dialogs = find_file_dialog_windows(frames)
        if not dialogs:
            print(json.dumps({"ok": True, "found": False}))
            return 0
        dlg = next((d for d in dialogs if "active" in node_states(d)), dialogs[0])
        info, live_entries, live_open, live_cancel = _collect_file_dialog_controls(dlg)
        if op == "set_path":
            want_path = sys.argv[3] if len(sys.argv) >= 4 else ""
            chosen_idx = next((e["index"] for e in info["location_entries"] if e.get("is_location")), None)
            if chosen_idx is None and len(info["location_entries"]) == 1:
                chosen_idx = 0
            if chosen_idx is None or chosen_idx >= len(live_entries):
                print(json.dumps({"ok": True, "found": True, "has_entry": False}))
                return 0
            acc = live_entries[chosen_idx]
            focused = False
            try:
                focused = bool(acc.queryComponent().grabFocus())
            except Exception:
                focused = False
            set_ok = False
            try:
                ed = acc.queryEditableText()
                set_ok = bool(ed.setTextContents(want_path))
            except Exception:
                set_ok = False
            readback = node_text(acc, full=True).strip()
            print(json.dumps({
                "ok": True, "found": True, "has_entry": True,
                "focused": focused, "set_text": set_ok, "text": readback, "bbox": node_bbox(acc),
            }, ensure_ascii=False))
            return 0
        if op == "confirm":
            if len(live_open) != 1:
                print(json.dumps({"ok": True, "found": True, "do_action": False, "open_count": len(live_open)}))
                return 0
            acc = live_open[0]
            acted = False
            try:
                act = acc.queryAction()
                if act.nActions > 0:
                    acted = bool(act.doAction(0))
            except Exception:
                acted = False
            print(json.dumps({"ok": True, "found": True, "do_action": acted, "bbox": node_bbox(acc)}))
            return 0
        if op == "cancel":
            if not live_cancel:
                print(json.dumps({"ok": True, "found": True, "do_action": False}))
                return 0
            acc = live_cancel[0]
            acted = False
            try:
                act = acc.queryAction()
                if act.nActions > 0:
                    acted = bool(act.doAction(0))
            except Exception:
                acted = False
            print(json.dumps({"ok": True, "found": True, "do_action": acted, "bbox": node_bbox(acc)}))
            return 0
        print(json.dumps({"ok": False, "reason": "BAD_FILE_DIALOG_OP"}))
        return 1
    if cmd == "snapshot":
        snap_mode = sys.argv[2] if len(sys.argv) >= 3 else "full"
        if snap_mode in ("quote", "--skip-grid-tiles"):
            snap = collect(skip_grid_tiles=True)
        elif snap_mode == "full":
            snap = collect()
        else:
            print(json.dumps({"ok": False, "reason": "BAD_SNAPSHOT_MODE"}))
            return 1
        if snap is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        snap["ok"] = True
        print(json.dumps(snap, ensure_ascii=False))
        return 0
    if cmd == "select_channel_tab":
        channel = sys.argv[2]
        project_only = sys.argv[3:] == ["project_only"]
        target, _ = select_target_frame()
        if target is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        tabs = []
        collect_browser_tabs(target, 0, 16, tabs)
        candidates = []
        for idx_ord, (acc, title, states) in enumerate(tabs):
            if "selected" in states:
                continue
            rank = match_channel_tab_rank(channel, title)
            if project_only and (rank not in (0, 1) or not re.match(r"^(?:Google )?Flow\s*[-—·|:]\s*\S", title, re.I)):
                continue
            if rank is not None:
                candidates.append((rank, idx_ord, acc, title))
        if not candidates or (project_only and len(candidates) != 1):
            print(json.dumps({"ok": True, "matched": False}))
            return 0
        candidates.sort(key=lambda item: (item[0], item[1]))
        _, _, chosen_acc, chosen_title = candidates[0]
        bbox = node_bbox(chosen_acc)
        acted = False
        try:
            act = chosen_acc.queryAction()
            if act.nActions > 0:
                acted = bool(act.doAction(0))
        except Exception:
            acted = False
        print(
            json.dumps(
                {"ok": True, "matched": True, "do_action": acted, "bbox": bbox, "title": chosen_title},
                ensure_ascii=False,
            )
        )
        return 0
    if cmd == "focus_address":
        target, _ = select_target_frame()
        if target is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        addr = find_address_bar(target, 0, 28)
        if addr is None:
            print(json.dumps({"ok": False, "reason": "NO_ADDRESS_BAR"}))
            return 1
        bbox = node_bbox(addr)
        focused = False
        try:
            focused = bool(addr.queryComponent().grabFocus())
        except Exception:
            focused = False
        print(json.dumps({"ok": True, "focused": focused, "bbox": bbox}))
        return 0
    if cmd == "close_redundant_tabs":
        frames = find_chromium_frames()
        if find_file_dialog_windows(frames):
            print(json.dumps({"ok": True, "closed": 0, "skipped": "file_dialog"}))
            return 0
        target, _ = select_target_frame()
        if target is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        tabs = []
        collect_browser_tabs(target, 0, 16, tabs)
        auth_markers = ("sign in", "google accounts", "accounts.google", "登录", "选择账号")
        for _, title, _ in tabs:
            low_title = (title or "").lower()
            if any(marker in low_title for marker in auth_markers):
                print(json.dumps({"ok": True, "closed": 0, "skipped": "auth_tab", "tab_count": len(tabs)}))
                return 0
        keep_indices = set()
        kept_channels = set()
        for idx_ord, (_, title, states) in enumerate(tabs):
            if "selected" in states:
                keep_indices.add(idx_ord)
                for ch in ("flow_video", "flow_music"):
                    if match_channel_tab_rank(ch, title) is not None:
                        kept_channels.add(ch)
        for ch in ("flow_video", "flow_music"):
            if ch in kept_channels:
                continue
            ch_candidates = []
            for idx_ord, (_, title, _) in enumerate(tabs):
                if idx_ord in keep_indices:
                    continue
                rank = match_channel_tab_rank(ch, title)
                if rank is not None:
                    ch_candidates.append((rank, idx_ord))
            if ch_candidates:
                ch_candidates.sort(key=lambda item: (item[0], item[1]))
                keep_indices.add(ch_candidates[0][1])
                kept_channels.add(ch)
        closed = 0
        for idx_ord in range(len(tabs) - 1, -1, -1):
            if idx_ord in keep_indices:
                continue
            tab_acc = tabs[idx_ord][0]
            close_btn = None
            try:
                child_count = tab_acc.childCount
            except Exception:
                child_count = 0
            for c_idx in range(child_count):
                try:
                    child = tab_acc.getChildAtIndex(c_idx)
                    c_role = child.getRoleName()
                    c_name = (child.name or "").strip().lower()
                except Exception:
                    continue
                if c_role == "push button" and ("close" in c_name or "关闭" in c_name):
                    close_btn = child
                    break
            if close_btn is not None:
                _, acted = _do_exact_press(close_btn)
                if acted:
                    closed += 1
        print(
            json.dumps(
                {"ok": True, "closed": closed, "kept": len(keep_indices), "tab_count": len(tabs)},
                ensure_ascii=False,
            )
        )
        return 0
    if cmd == "download_receipt":
        print(json.dumps({"ok": True, "do_action": activate_receipt(*sys.argv[2:])}))
        return 0
    if cmd == "reuse_failed_card_prompt":
        if len(sys.argv) != 7:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        expected_pid, expected_cid, expected_card_name, idx_arg, expected_btn_name = sys.argv[2:]
        try:
            idx = int(idx_arg)
        except ValueError:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        live_controls = []
        live_card_roots = []
        page = collect(live_controls, live_card_roots)
        if page is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        route = re.fullmatch(
            r"(?:https://)?flow\.google\.com/project/([A-Za-z0-9_-]+)/?(?:[?#][^\s]*)?",
            page["address_url"],
        )
        if route is None or route[1] != expected_pid:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "ROUTE_MISMATCH"}))
            return 0
        box = _live_prompt_box_overview(page, live_controls)
        if box["has_blocking_overlay"]:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "OVERLAY_OPEN"}))
            return 0
        if (
            len(box["prompt_entries"]) != 1
            or box["other_draft_present"]
            or box["chip_indices"]
            or box["chip_named_indices"]
            or box["clear_indices"]
            or box["remove_slot_count"] > 0
        ):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "COMPOSER_NOT_BLANK"}))
            return 0
        entry_ctrl = box["prompt_entries"][0]
        entry_acc = live_controls[entry_ctrl["index"]]
        if (
            entry_ctrl.get("has_draft") is not False
            or entry_ctrl.get("text", "").strip(" \n\t\r\ufffc\u200b")
            or entry_has_visible_draft(entry_acc)
        ):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "DRAFT_NOT_EMPTY"}))
            return 0
        cards = page.get("cards", [])
        all_ids = [c.get("card_id") for c in cards]
        if len(set(all_ids)) != len(all_ids) or len(cards) != len(live_card_roots):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "DUPLICATE_CARD_IDS"}))
            return 0
        # 严格锁定顶部第 0 张网格卡；允许下方旧同名已成功视频卡共存（连续编号 -1..-(k-1) 且均有缩略图、非失败）。
        grid_pairs = [(c, r) for c, r in zip(cards, live_card_roots) if c.get("is_grid_tile") is True]
        if not grid_pairs:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "CARD_MISMATCH"}))
            return 0
        card, target_card_root = grid_pairs[0]
        same_title_pairs = [(c, r) for c, r in grid_pairs if (c.get("name") or "").strip() == expected_card_name]
        same_k = len(same_title_pairs)
        title_prefix = "tile-" + hashlib.sha256(expected_card_name.encode("utf-8")).hexdigest()[:16] + "-"
        expected_older_ids = {f"{title_prefix}{n}" for n in range(1, same_k)}
        if (
            card.get("card_id") != expected_cid
            or (card.get("name") or "").strip() != expected_card_name
            or card.get("video_thumbnail") is not False
            or same_k < 1
            or expected_cid != f"{title_prefix}{same_k}"
            or {c.get("card_id") for c, _ in same_title_pairs[1:]} != expected_older_ids
        ):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "CARD_MISMATCH"}))
            return 0
        older_fail_markers = ("失败", "failed", "生成失败", "generation failed", "退还本次生成的费用", "prominent person", "异常活动")
        for older_c, _ in same_title_pairs[1:]:
            older_status = [
                str(t).strip().lower() for t in older_c.get("texts", ())
                if isinstance(t, str) and str(t).strip() and str(t).strip() != expected_card_name
            ]
            if older_c.get("video_thumbnail") is not True or any(
                t in ("失败", "failed", "生成失败", "generation failed") or any(m in t for m in older_fail_markers[4:])
                for t in older_status
            ):
                print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "OLDER_SAME_TITLE_UNSAFE"}))
                return 0
        status_texts = [
            str(t).strip() for t in card.get("texts", ())
            if isinstance(t, str) and str(t).strip() and str(t).strip() != expected_card_name
        ]
        status_low = "\n".join(status_texts).lower()
        transient_load = ("视频加载失败", "加载视频失败", "无法加载视频", "failed to load video", "video failed to load", "unable to load video", "could not load video", "couldn't load video")
        if any(m in status_low for m in transient_load) or not any(t.lower() in ("失败", "failed", "生成失败", "generation failed") for t in status_texts):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "CARD_NOT_FAILED"}))
            return 0
        allowed_reuse = ("重复使用提示", "reuse prompt")
        reuse_idxs = [
            i for i in card.get("control_indices", ())
            if 0 <= i < len(page["controls"])
            and page["controls"][i].get("in_grid") is True
            and not page["controls"][i].get("in_menu")
            and page["controls"][i].get("role") in ("button", "push button")
            and str(page["controls"][i].get("name", "")).strip().casefold() in allowed_reuse
            and {"enabled", "sensitive", "showing"} <= set(page["controls"][i].get("states", ()))
        ]
        if reuse_idxs != [idx] or not (0 <= idx < len(live_controls)):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "BUTTON_DRIFT"}))
            return 0
        acc = live_controls[idx]
        if (
            not _live_button_safe_label(acc, expected_btn_name, allowed_reuse)
            or not _live_ancestor_check(
                acc,
                want_tag="flow-grid-tile-container",
                expected_name=expected_card_name,
                expected_node=target_card_root,
                expected_bbox=card.get("bbox"),
            )
        ):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "NODE_MISMATCH"}))
            return 0
        attempted, acted = _do_exact_press(acc)
        print(json.dumps({"ok": True, "do_action": acted, "action_attempted": attempted, "reason": "OK" if acted else "PRESS_FAILED"}))
        return 0
    if cmd == "clear_reused_prompt":
        if len(sys.argv) != 6:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        expected_pid, expected_sha, expected_chips_arg, expected_clear_name = sys.argv[2:]
        try:
            expected_chips = int(expected_chips_arg)
        except ValueError:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        allowed_clear = ("清除提示", "clear prompt")
        if expected_chips < 0 or expected_clear_name.strip().casefold() not in allowed_clear:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        live_controls = []
        page = collect(live_controls)
        if page is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        route = re.fullmatch(
            r"(?:https://)?flow\.google\.com/project/([A-Za-z0-9_-]+)/?(?:[?#][^\s]*)?",
            page["address_url"],
        )
        if route is None or route[1] != expected_pid:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "ROUTE_MISMATCH"}))
            return 0
        box = _live_prompt_box_overview(page, live_controls)
        if box["has_blocking_overlay"]:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "OVERLAY_OPEN"}))
            return 0
        if len(box["prompt_entries"]) != 1 or box["other_draft_present"]:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "PROMPT_ENTRY_CHANGED"}))
            return 0
        entry_idx = box["prompt_entries"][0]["index"]
        if not (0 <= entry_idx < len(live_controls)):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "PROMPT_ENTRY_CHANGED"}))
            return 0
        entry_acc = live_controls[entry_idx]
        if not _live_ancestor_check(entry_acc, want_tag="flow-base-prompt-box", forbid_tags=("flow-grid-tile-container",)):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "PROMPT_ENTRY_CHANGED"}))
            return 0
        live_draft = entry_visible_draft_text(entry_acc)
        if not isinstance(live_draft, str) or not live_draft.strip():
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "DRAFT_EMPTY_OR_UNREADABLE"}))
            return 0
        live_sha = hashlib.sha256(live_draft.strip().encode("utf-8")).hexdigest()
        if live_sha != expected_sha:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "DRAFT_CHANGED"}))
            return 0
        if (
            len(box["chip_indices"]) != expected_chips
            or len(box["chip_named_indices"]) != expected_chips
            or box["remove_slot_count"] > 0
            or any(
                not (0 <= ci < len(live_controls))
                or not _live_ancestor_check(
                    live_controls[ci],
                    want_tag="flow-base-prompt-box",
                    forbid_tags=("flow-grid-tile-container",),
                )
                for ci in box["chip_indices"]
            )
        ):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "CHIP_COUNT_CHANGED"}))
            return 0
        # 在本次同帧 collect 内严格按 flow-base-prompt-box 唯一 clear_indices 定位按钮，不依赖上一帧全局下标（防止上方悬停按钮增减造成下标漂移）。
        if len(box["clear_indices"]) != 1:
            reason = "CLEAR_BUTTON_MISSING" if not box["clear_indices"] else "CLEAR_BUTTON_AMBIGUOUS"
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": reason}))
            return 0
        clear_idx = box["clear_indices"][0]
        if not (0 <= clear_idx < len(live_controls)):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "CLEAR_BUTTON_MISSING"}))
            return 0
        acc = live_controls[clear_idx]
        if (
            not _live_button_safe_label(acc, expected_clear_name, allowed_clear)
            or not _live_ancestor_check(acc, want_tag="flow-base-prompt-box", forbid_tags=("flow-grid-tile-container",))
        ):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "NODE_MISMATCH"}))
            return 0
        attempted, acted = _do_exact_press(acc)
        print(json.dumps({"ok": True, "do_action": acted, "action_attempted": attempted, "reason": "OK" if acted else "PRESS_FAILED"}))
        return 0
    if cmd == "set_video_duration":
        raw_dur_args = list(sys.argv[2:])
        skip_grid_tiles = bool(raw_dur_args and raw_dur_args[-1] == "--skip-grid-tiles")
        if skip_grid_tiles:
            raw_dur_args.pop()
        if len(raw_dur_args) != 5:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        expected_url, index, current, requested, count = raw_dur_args
        live = []
        page = collect(live, skip_grid_tiles=True) if skip_grid_tiles else collect(live)
        slider = _video_duration_slider(page["controls"], int(count)) if page else None
        if (not slider or page["address_url"] != expected_url
                or not re.fullmatch(r"(?:https://)?flow\.google\.com/project/[A-Za-z0-9_-]+/?(?:[?#][^\s]*)?", expected_url)
                or slider["index"] != int(index) or slider.get("duration_seconds") != int(current)
                or requested not in ("15", "8")):
            print(json.dumps({"ok": True, "do_action": False}))
            return 0
        # 官方滑块的值为从 3 秒起算的偏移量。页面异步更新，调用方另取快照核实正文及费用。
        live[int(index)].queryValue().currentValue = int(requested) - 3
        print(json.dumps({"ok": True, "do_action": True}))
        return 0
    if cmd == "recover_flow_video_panel":
        raw_rec_args = list(sys.argv[2:])
        skip_grid_tiles = bool(raw_rec_args and raw_rec_args[-1] == "--skip-grid-tiles")
        if skip_grid_tiles:
            raw_rec_args.pop()
        if len(raw_rec_args) != 3:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        step_kind = raw_rec_args[0].strip()
        idx = int(raw_rec_args[1])
        expected_pid = raw_rec_args[2].strip()
        live_controls = []
        page = collect(live_controls, skip_grid_tiles=True) if skip_grid_tiles else collect(live_controls)
        if page is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        route = re.fullmatch(
            r"(?:https://)?flow\.google\.com/project/([A-Za-z0-9_-]+)/?(?:[?#][^\s]*)?",
            page["address_url"],
        )
        if route is None or route[1] != expected_pid:
            print(json.dumps({"ok": True, "do_action": False, "reason": "ROUTE_MISMATCH"}))
            return 0
        controls = page["controls"]
        texts_low = [str(t).strip().lower() for t in page["texts"] if isinstance(t, str)]
        acct_close_idxs, back_idxs, sidebar_close_idxs, exact_toggle_idxs = [], [], [], []
        radio_count = 0
        has_history_btn = False
        for ci, ctrl in enumerate(controls):
            c_role = ctrl.get("role")
            if c_role == "radio button":
                radio_count += 1
            c_states = set(ctrl.get("states", []))
            c_name = str(ctrl.get("name", "")).strip()
            c_text = str(ctrl.get("text", "")).strip()
            c_desc = str(ctrl.get("description", "")).strip()
            n_low, t_low, d_low = c_name.lower(), c_text.lower(), c_desc.lower()
            full_low = f"{n_low} {t_low} {d_low}"
            if c_role in ("entry", "text") and "editable" in c_states:
                if not ("single line" in c_states and any(
                    bad in n_low for bad in ("address and search bar", "地址和搜索栏", "可编辑文本", "搜索", "search")
                )):
                    if ctrl.get("has_draft") or c_text.strip(" \n\t\r\ufffc\u200b"):
                        print(json.dumps({"ok": True, "do_action": False, "reason": "DRAFT_NOT_EMPTY"}))
                        return 0
            if c_role in ("button", "push button"):
                if any(k in full_low for k in ("打开会话历史记录", "open session history", "open chat history")):
                    has_history_btn = True
                if "enabled" in c_states:
                    if any(kw in full_low for kw in ("关闭账号面板", "close account panel", "close account", "关闭账号")):
                        acct_close_idxs.append(ci)
                    if not any(
                        bad in full_low
                        for bad in ("生成", "开始生成", "发送", "提交", "generate", "create", "send", "submit", "feedback", "playback", "反馈", "回放", "倒退")
                    ) and (
                        n_low in ("返回", "返回按钮", "返回上一级", "back", "go back")
                        or t_low in ("返回", "back")
                        or d_low in ("返回", "返回上一级", "back", "go back")
                    ):
                        back_idxs.append(ci)
                    if not any(
                        bad in full_low
                        for bad in ("账号", "account", "标签页", "窗口", "tab", "window", "生成", "开始生成", "发送", "提交", "generate", "create", "send", "submit")
                    ) and (
                        n_low in ("关闭", "关闭侧栏", "关闭侧边栏", "关闭智能体", "close", "close sidebar", "close panel")
                        or (not n_low and d_low in ("关闭", "关闭侧栏", "关闭侧边栏", "关闭智能体", "close", "close sidebar"))
                    ):
                        sidebar_close_idxs.append(ci)
            elif (
                c_role == "toggle button"
                and c_name in ("Flow 智能体", "Flow Agent")
                and c_desc in ("关闭 Flow 智能体", "Close Flow Agent", "Turn off Flow Agent")
                and {"pressed", "enabled", "showing", "visible"} <= c_states
            ):
                exact_toggle_idxs.append(ci)

        has_parent_marker = any(
            "适用于此项目的智能体设置" in t or "agent settings for this project" in t for t in texts_low
        ) or (
            any("图片默认设置" in t or "default image settings" in t for t in texts_low)
            and any("视频默认设置" in t or "default video settings" in t for t in texts_low)
            and radio_count < 2
        )
        has_default_subpanel = (
            not has_parent_marker
            and bool(back_idxs)
            and radio_count >= 2
            and any(mk in t for t in texts_low for mk in ("视频默认设置", "图片默认设置", "default video settings", "default image settings"))
        )
        has_parent_settings = bool(back_idxs) and has_parent_marker
        has_sidebar = has_history_btn or any("调整智能体面板大小" in t or "resize agent panel" in t for t in texts_low)

        if not (0 <= idx < len(live_controls)):
            print(json.dumps({"ok": True, "do_action": False, "reason": "INDEX_OUT_OF_RANGE"}))
            return 0
        acc = live_controls[idx]
        click_targets = {
            "close_account": acct_close_idxs,
            "back_default_settings": back_idxs if (not acct_close_idxs and has_default_subpanel) else [],
            "back_agent_settings": back_idxs if (not acct_close_idxs and not has_default_subpanel and has_parent_settings) else [],
            "close_agent_sidebar": sidebar_close_idxs if (not acct_close_idxs and not has_default_subpanel and not has_parent_settings and has_sidebar) else [],
        }
        if step_kind in click_targets:
            if click_targets[step_kind] != [idx] or acc.getRoleName() not in ("button", "push button"):
                print(json.dumps({"ok": True, "do_action": False, "reason": "INDEX_DRIFT"}))
                return 0
            act = acc.queryAction()
            cand = [i for i in range(act.nActions) if (act.getName(i) or "").strip().lower() in ("click", "press", "activate")]
            acted = bool(act.doAction(cand[0])) if len(cand) == 1 else (
                bool(act.doAction(0)) if not cand and act.nActions == 1 and not (act.getName(0) or "").strip() else False
            )
            print(json.dumps({"ok": True, "do_action": acted, "step": step_kind}))
            return 0
        if step_kind == "uncheck_flow_agent":
            if (
                acct_close_idxs
                or has_default_subpanel
                or has_parent_settings
                or (has_sidebar and sidebar_close_idxs)
                or exact_toggle_idxs != [idx]
            ):
                print(json.dumps({"ok": True, "do_action": False, "reason": "INDEX_DRIFT"}))
                return 0
            if (
                acc.getRoleName() != "toggle button"
                or (acc.name or "").strip() not in ("Flow 智能体", "Flow Agent")
                or (acc.description or "").strip() not in ("关闭 Flow 智能体", "Close Flow Agent", "Turn off Flow Agent")
                or not {"pressed", "enabled", "showing", "visible"} <= set(node_states(acc))
            ):
                print(json.dumps({"ok": True, "do_action": False, "reason": "NODE_MISMATCH"}))
                return 0
            acted = False
            try:
                act = acc.queryAction()
                uncheck_indices = [i for i in range(act.nActions) if (act.getName(i) or "").strip().lower() == "uncheck"]
                if len(uncheck_indices) == 1:
                    acted = bool(act.doAction(uncheck_indices[0]))
            except Exception:
                acted = False
            print(json.dumps({"ok": True, "do_action": acted, "step": step_kind, "action": "uncheck"}))
            return 0
        print(json.dumps({"ok": False, "reason": "BAD_STEP_KIND"}))
        return 1
    if cmd in ("picker_select_image_row", "picker_click_add_to_prompt"):
        want_project = sys.argv[2] if len(sys.argv) >= 3 else ""
        want_filename = (sys.argv[3] if len(sys.argv) >= 4 else "").strip()
        want_stem = (sys.argv[4] if len(sys.argv) >= 5 else "").strip()
        select_mode = sys.argv[5] if (cmd == "picker_select_image_row" and len(sys.argv) >= 6) else "action"
        if not want_filename or not want_stem:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "BAD_ARGS"}))
            return 0
        live = []
        page = collect(live)
        if page is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        if page.get("file_dialogs"):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "ready_for_bbox_click": False, "reason": "FILE_DIALOG_OPEN"}))
            return 0
        addr_clean = re.split(r"[?#]", page.get("address_url", ""), maxsplit=1)[0].strip()
        rm = re.match(r"^(?:https?://)?flow\.google\.com/project/([A-Za-z0-9._-]+)(?:/edit/([A-Za-z0-9._-]+))?/?$", addr_clean, re.I)
        cur_route = (rm.group(1), rm.group(2)) if rm else None
        same_proj = (
            (cur_route is None or cur_route[1] is None)
            and (not want_project or cur_route == (want_project, None))
        )
        if not same_proj:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "ready_for_bbox_click": False, "reason": "PROJECT_MISMATCH"}))
            return 0

        img_pat = re.compile(
            r"(?<![A-Za-z0-9_.-])(?:" + re.escape(want_filename) + r"|" + re.escape(want_stem) + r")(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9])",
            re.I,
        )
        img_type_mks = ("图片", "image", "photo", "picture")
        non_img_mks = ("视频", "video", "音频", "audio", "clip", "sound")
        up_mks = ("正在上传", "上传中", "正在处理媒体", "uploading", "processing upload", "uploading media")
        add_mks = ("添加到提示", "添加到提示词", "添加到提示框", "add to prompt", "add to prompt box")
        fn_token_re = re.compile(r"\b[a-z0-9][a-z0-9_.-]{0,120}\.(?:png|jpe?g|webp|mp4|webm)\b", re.I)

        ready_rows = []
        uploading_rows = []
        other_rows = []
        all_items = []
        add_btns = []
        for ctrl in page.get("controls", []):
            if ctrl.get("in_grid") or ctrl.get("in_menu"):
                continue
            states = set(ctrl.get("states", ()))
            if {"hidden", "invisible"} & states:
                continue
            role = ctrl.get("role")
            if role in ("button", "push button") and not ctrl.get("has_prompt_asset_image") and "enabled" in states:
                nm_low = " ".join(str(ctrl.get("name") or "").strip().split()).lower()
                if nm_low in add_mks:
                    add_btns.append(ctrl)
            if role != "list item":
                continue
            all_items.append(ctrl)
            matched_rem = None
            for k in ("name", "text"):
                val = ctrl.get(k)
                if isinstance(val, str) and val.strip():
                    cleaned = " ".join(val.replace("\ufffc", " ").split())
                    m = img_pat.search(cleaned)
                    if m is not None:
                        matched_rem = " ".join((cleaned[: m.start()] + " " + cleaned[m.end() :]).split()).lower()
                        break
            if matched_rem is None:
                continue
            if any(bad in matched_rem for bad in non_img_mks) or not any(mk in matched_rem for mk in img_type_mks):
                continue
            if any(mk in matched_rem for mk in up_mks) or "enabled" not in states:
                uploading_rows.append(ctrl)
            elif "selectable" in states or "focusable" in states:
                ready_rows.append(ctrl)
            else:
                other_rows.append(ctrl)

        total_matches = len(ready_rows) + len(uploading_rows) + len(other_rows)
        if total_matches != 1 or len(ready_rows) != 1 or uploading_rows or other_rows:
            print(json.dumps({
                "ok": True, "do_action": False, "action_attempted": False,
                "ready_for_bbox_click": False, "reason": "AMBIGUOUS_OR_NOT_READY",
                "ready_count": len(ready_rows), "total_matches": total_matches,
            }))
            return 0
        picked = ready_rows[0]
        picked_idx = picked["index"]
        picked_states = set(picked.get("states", ()))

        def _bbox_in_vp(bb):
            if not isinstance(bb, list) or len(bb) != 4 or bb[2] <= 0 or bb[3] <= 0 or bb[0] < 0 or bb[1] < 0:
                return False
            vps = [page.get(k) for k in ("doc_bbox", "window_bbox") if isinstance(page.get(k), list) and len(page.get(k)) == 4 and page.get(k)[2] > 0 and page.get(k)[3] > 0]
            if not vps:
                return True
            left = max(v[0] for v in vps)
            top = max(v[1] for v in vps)
            right = min(v[0] + v[2] for v in vps)
            bottom = min(v[1] + v[3] for v in vps)
            if left >= right or top >= bottom:
                return False
            cx, cy = bb[0] + bb[2] // 2, bb[1] + bb[3] // 2
            return left <= cx < right and top <= cy < bottom

        if cmd == "picker_select_image_row":
            acc = live[picked_idx] if 0 <= picked_idx < len(live) else None
            if acc is None:
                print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "ready_for_bbox_click": False, "reason": "INDEX_OUT_OF_RANGE"}))
                return 0
            bbox = node_bbox(acc)
            in_vp = _bbox_in_vp(bbox)
            if select_mode == "bbox":
                if {"focused", "selected"} & picked_states:
                    print(json.dumps({"ok": True, "ready_for_bbox_click": False, "reason": "ALREADY_FOCUSED", "bbox": bbox, "in_viewport": in_vp}))
                    return 0
                if not in_vp:
                    print(json.dumps({"ok": True, "ready_for_bbox_click": False, "reason": "OUT_OF_VIEWPORT", "bbox": bbox, "in_viewport": False}))
                    return 0
                print(json.dumps({"ok": True, "ready_for_bbox_click": True, "bbox": bbox, "in_viewport": True, "live_index": picked_idx}))
                return 0
            acted = False
            attempted = False
            try:
                act = acc.queryAction()
                if act.nActions > 0:
                    attempted = True
                    acted = bool(act.doAction(0))
            except Exception:
                acted = False
            print(json.dumps({"ok": True, "do_action": acted, "action_attempted": attempted, "bbox": bbox, "in_viewport": in_vp, "live_index": picked_idx}))
            return 0

        # picker_click_add_to_prompt：现场再次核验唯一目标行已获焦点、无其他歧义行、且“添加到提示”唯一可用
        if not ({"focused", "selected"} & picked_states):
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "NOT_FOCUSED"}))
            return 0
        for other in all_items:
            if other["index"] == picked_idx:
                continue
            ost = set(other.get("states", ()))
            if "focused" in ost:
                print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "AMBIGUOUS_FOCUS"}))
                return 0
            other_raw = f"{other.get('name') or ''} {other.get('text') or ''}".replace("\ufffc", " ").lower()
            looks_media = any(mk in other_raw for mk in (*img_type_mks, *non_img_mks)) or fn_token_re.search(other_raw) is not None
            if "selected" in ost and ("selectable" in ost or looks_media):
                print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "AMBIGUOUS_SELECTED"}))
                return 0
        if len(add_btns) != 1:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "ADD_BUTTON_UNAVAILABLE"}))
            return 0
        add_ctrl = add_btns[0]
        add_acc = live[add_ctrl["index"]] if 0 <= add_ctrl["index"] < len(live) else None
        if add_acc is None:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False, "reason": "INDEX_OUT_OF_RANGE"}))
            return 0
        bbox = node_bbox(add_acc)
        in_vp = _bbox_in_vp(bbox)
        acted = False
        attempted = False
        try:
            act = add_acc.queryAction()
            if act.nActions > 0:
                attempted = True
                acted = bool(act.doAction(0))
        except Exception:
            acted = False
        print(json.dumps({"ok": True, "do_action": acted, "action_attempted": attempted, "bbox": bbox, "in_viewport": in_vp}))
        return 0
    if cmd == "act":
        idx = int(sys.argv[2])
        mode = sys.argv[3]
        target, _ = select_target_frame()
        if target is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        verified_editor = mode == "click" and len(sys.argv) in (7, 8, 9)
        music_menu = (verified_editor and sys.argv[4] == "menu item" and sys.argv[5] in ("Download", "MP3", "WAV")
                      and re.fullmatch(r"(?:www\.)?flowmusic\.app/session/[\w-]+", sys.argv[6]))
        video_menu = verified_editor and sys.argv[4] == "menu item" and not music_menu
        if video_menu:
            live = []
            page = collect(live)
            hd_policy = {}
            expected_option = None
            expected_credits = None
            policy_valid = page is not None
            if policy_valid and len(sys.argv) == 9:
                try:
                    raw_policy = json.loads(sys.argv[8])
                except Exception:
                    raw_policy = None
                allowed_keys = {
                    "hd_max_credits",
                    "model_id",
                    "duration_seconds",
                    "available_balance",
                    "download_option",
                    "expected_credits",
                    "native_720p_only",
                    "allow_edit_duration",
                    "video_mode",
                    "source_duration_seconds",
                }
                if not isinstance(raw_policy, dict) or not set(raw_policy.keys()).issubset(allowed_keys):
                    policy_valid = False
                else:
                    raw_allow_edit = raw_policy.get("allow_edit_duration")
                    allow_edit_dur = False
                    if raw_allow_edit is not None:
                        if not isinstance(raw_allow_edit, bool):
                            policy_valid = False
                        else:
                            allow_edit_dur = raw_allow_edit
                            if allow_edit_dur:
                                hd_policy["allow_edit_duration"] = True
                    raw_video_mode = raw_policy.get("video_mode")
                    pol_video_mode = None
                    if raw_video_mode is not None:
                        if not isinstance(raw_video_mode, str) or raw_video_mode not in ("edit", "extend"):
                            policy_valid = False
                        else:
                            pol_video_mode = raw_video_mode
                            hd_policy["video_mode"] = pol_video_mode
                    raw_src_dur = raw_policy.get("source_duration_seconds")
                    pol_src_dur = None
                    if raw_src_dur is not None:
                        if isinstance(raw_src_dur, bool) or not isinstance(raw_src_dur, int) or not (1 <= raw_src_dur <= 15):
                            policy_valid = False
                        else:
                            pol_src_dur = raw_src_dur
                            hd_policy["source_duration_seconds"] = pol_src_dur
                    raw_dur = raw_policy.get("duration_seconds")
                    if raw_dur is not None:
                        if isinstance(raw_dur, bool) or not isinstance(raw_dur, int) or str(raw_dur) != sys.argv[7] or page.get("video_duration_seconds") != raw_dur:
                            policy_valid = False
                        else:
                            hd_policy["duration_seconds"] = raw_dur
                    elif page.get("video_duration_seconds") is not None and str(page.get("video_duration_seconds")) == sys.argv[7]:
                        hd_policy["duration_seconds"] = page["video_duration_seconds"]
                    pol_dur = hd_policy.get("duration_seconds")
                    if "hd_max_credits" in raw_policy and raw_policy.get("hd_max_credits") is None:
                        policy_valid = False
                    raw_budget = raw_policy.get("hd_max_credits")
                    duration_hd_cap, resolved_budget, dur_ok = _resolve_video_download_budget(
                        hd_max_credits=raw_budget,
                        duration_seconds=pol_dur,
                        allow_edit_duration=allow_edit_dur,
                        video_mode=pol_video_mode,
                        source_duration_seconds=pol_src_dur,
                    )
                    if not dur_ok:
                        policy_valid = False
                    elif resolved_budget is not None:
                        hd_policy["hd_max_credits"] = resolved_budget
                    raw_model = raw_policy.get("model_id")
                    if raw_model is not None:
                        if not isinstance(raw_model, str) or not raw_model.strip():
                            policy_valid = False
                        else:
                            hd_policy["model_id"] = raw_model
                    raw_bal = raw_policy.get("available_balance")
                    if raw_bal is not None:
                        if isinstance(raw_bal, bool) or not isinstance(raw_bal, (int, float)) or not math.isfinite(raw_bal) or raw_bal < 0:
                            policy_valid = False
                        else:
                            hd_policy["available_balance"] = raw_bal
                    raw_opt = raw_policy.get("download_option")
                    if raw_opt is not None:
                        if not isinstance(raw_opt, str) or not raw_opt:
                            policy_valid = False
                        else:
                            expected_option = raw_opt
                    raw_exp = raw_policy.get("expected_credits")
                    if raw_exp is not None:
                        if (
                            duration_hd_cap is None
                            or isinstance(raw_exp, bool)
                            or not isinstance(raw_exp, int)
                            or raw_exp < 0
                            or raw_exp > duration_hd_cap
                            or (
                                "hd_max_credits" in hd_policy
                                and raw_exp > hd_policy["hd_max_credits"]
                            )
                            or (
                                raw_exp > 0
                                and "hd_max_credits" not in hd_policy
                            )
                        ):
                            policy_valid = False
                        else:
                            expected_credits = raw_exp
                    raw_720_only = raw_policy.get("native_720p_only")
                    if raw_720_only is not None:
                        if not isinstance(raw_720_only, bool):
                            policy_valid = False
                        elif raw_720_only:
                            if "hd_max_credits" in raw_policy or expected_option != "720p_original" or expected_credits is not None:
                                policy_valid = False
                            else:
                                hd_policy["native_720p_only"] = True
            if policy_valid:
                live_bal = _extract_live_balance(page.get("texts", ()))
                if live_bal is not None:
                    cur_bal = hd_policy.get("available_balance")
                    hd_policy["available_balance"] = min(live_bal, cur_bal) if cur_bal is not None else live_bal
            choice, _ = _video_download_options(page["controls"], **hd_policy) if policy_valid else (None, False)
            editor = re.split(r"[?#]", page["address_url"], maxsplit=1)[0].removeprefix("https://").rstrip("/") if page else ""
            # 级联弹出子菜单常伴随 DOM/坐标重排导致旧 index 漂移；现场 collect(live) 已按完整策略重选唯一合规项，故按现场 choice["index"] 定位。
            live_choice_idx = choice.get("index") if choice else None
            acc = live[live_choice_idx] if (
                choice
                and isinstance(live_choice_idx, int)
                and 0 <= live_choice_idx < len(live)
                and choice["name"] == sys.argv[5]
                and editor == sys.argv[6]
                and (len(sys.argv) == 7 or str(page["video_duration_seconds"]) == sys.argv[7])
                and (expected_option is None or choice.get("download_option") == expected_option)
                and (expected_credits is None or choice.get("download_expected_credits") == expected_credits)
            ) else None
        else:
            skip_grid_tiles = (not verified_editor) and len(sys.argv) >= 5 and sys.argv[-1] == "--skip-grid-tiles"
            acc = (
                None
                if idx < 0
                else find_control_by_index(
                    target, 0, 28, False, idx, [0], verified_editor=verified_editor, skip_grid_tiles=skip_grid_tiles
                )
            )
        if verified_editor and acc is None:
            print(json.dumps({"ok": True, "do_action": False, "action_attempted": False}))
            return 0
        if acc is None:
            print(json.dumps({"ok": False, "reason": "INDEX_OUT_OF_RANGE"}))
            return 1
        bbox = node_bbox(acc)
        if mode == "focus":
            require_blank = len(sys.argv) >= 5 and sys.argv[4] == "require_blank"
            if require_blank:
                if acc.getRoleName() not in ("entry", "text"):
                    print(json.dumps({"ok": True, "focused": False, "reason": "ROLE_MISMATCH", "bbox": bbox}))
                    return 0
                if entry_has_visible_draft(acc):
                    print(json.dumps({"ok": True, "focused": False, "has_draft": True, "reason": "DRAFT_NOT_EMPTY", "bbox": bbox}))
                    return 0
            focused = False
            try:
                focused = bool(acc.queryComponent().grabFocus())
            except Exception:
                focused = False
            out = {"ok": True, "focused": focused, "bbox": bbox}
            if require_blank:
                out["has_draft"] = entry_has_visible_draft(acc)
                out["name"] = (acc.name or "").strip()
            print(json.dumps(out))
            return 0
        if mode == "click":
            if verified_editor:
                addr = find_address_bar(target, 0, 28)
                url = node_text(addr).strip() if addr is not None else ""
                page = re.split(r"[?#]", url, maxsplit=1)[0].removeprefix("https://").rstrip("/")
                if page != sys.argv[6] or (acc.getRoleName(), (acc.name or "").strip()) != tuple(sys.argv[4:6]):
                    print(json.dumps({"ok": True, "do_action": False, "action_attempted": False}))
                    return 0
            if music_menu and (not {"enabled", "sensitive"} <= set(node_states(acc))
                               or acc.description or node_text(acc, full=True) not in ("", "\ufffc", acc.name)):
                print(json.dumps({"ok": True, "do_action": False}))
                return 0
            acted = False
            action_attempted = False
            try:
                act = acc.queryAction()
                if act.nActions > 0:
                    action_attempted = True
                    acted = bool(act.doAction(0))
            except Exception:
                acted = False
            print(json.dumps({"ok": True, "do_action": acted, "action_attempted": action_attempted, "bbox": bbox}))
            return 0
    print(json.dumps({"ok": False, "reason": "UNKNOWN_CMD"}))
    return 1

if __name__ == "__main__":
    raise SystemExit(main())
"""


def _normalize_number(value: float) -> int | float:
    if not math.isfinite(value) or value < 0:
        raise ValueError(f"Invalid credit value: {value}")
    as_int = int(round(value))
    if abs(value - as_int) < 1e-9:
        return as_int
    return round(value, 4)


def _parse_credit_number(raw: str) -> int | float:
    return _normalize_number(float(raw.replace(",", "").strip()))


def _is_disallowed_model_label(label: str) -> bool:
    low = label.lower()
    return any(bad in low for bad in _DISALLOWED_MODEL_LABEL_MARKERS)


def _find_matching_prompt_entries(controls: list[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    matched: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if ctrl.get("role") != "entry":
            continue
        if "sensitive" not in ctrl.get("states", []):
            continue
        name = str(ctrl.get("name", "")).strip()
        name_low = name.lower()
        if name_low in _EXCLUDED_ENTRY_NAMES or any(bad in name_low for bad in ("可编辑文本", "搜索", "search bar")):
            continue
        label = f"{name} {ctrl.get('description', '')}".strip().lower()
        if any(kw in label for kw in _PROMPT_ENTRY_KEYWORDS):
            matched.append(ctrl)
    # 真实 Flow 主提示词框带 multi line；项目名/搜索框为 single line
    matched.sort(key=lambda c: 0 if "multi line" in c.get("states", []) else 1)
    return matched


def _find_model_family_button(controls: list[Mapping[str, Any]]) -> Mapping[str, Any] | None:
    for ctrl in controls:
        if ctrl.get("role") not in ("button", "push button", "combo box"):
            continue
        if "enabled" not in ctrl.get("states", []):
            continue
        label = f"{ctrl.get('name', '')} {ctrl.get('text', '')} {ctrl.get('description', '')}".strip().lower()
        if any(kw in label for kw in ("选择模型系列", "select model", "model family", "choose model")):
            return ctrl
    return None


def _agent_back_buttons(controls: list[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    out: list[Mapping[str, Any]] = []
    for c in controls:
        if c.get("role") not in ("button", "push button") or "enabled" not in c.get("states", []):
            continue
        name_low = str(c.get("name", "")).strip().lower()
        text_low = str(c.get("text", "")).strip().lower()
        desc_low = str(c.get("description", "")).strip().lower()
        full_low = f"{name_low} {text_low} {desc_low}"
        if any(
            bad in full_low
            for bad in ("生成", "开始生成", "发送", "提交", "generate", "create", "send", "submit", "feedback", "playback", "反馈", "回放", "倒退")
        ):
            continue
        if (
            name_low in ("返回", "返回按钮", "返回上一级", "back", "go back")
            or text_low in ("返回", "back")
            or desc_low in ("返回", "返回上一级", "back", "go back")
        ):
            out.append(c)
    return out


def _classify_flow_agent_layers(snap: Mapping[str, Any]) -> dict[str, bool]:
    """区分 Flow 智能体真实三层面板（①视频/图片默认设置页 ②上级智能体设置 ③智能体侧边栏）。

    注意：关闭侧边栏后的普通智能体输入区仍常驻「智能体设置」按钮与同名 texts，绝不可仅凭「智能体设置」判定设置面板已展开。
    """
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    texts_low = [
        str(t).strip().lower()
        for t in snap.get("texts", [])
        if isinstance(t, str) and str(t).strip()
    ]
    for c in controls:
        lbl = f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".strip().lower()
        if lbl:
            texts_low.append(lbl)
    back_btns = _agent_back_buttons(controls)
    radio_count = sum(1 for c in controls if c.get("role") == "radio button")
    has_parent_marker = any(
        any(mk in t for mk in _AGENT_PARENT_SETTINGS_MARKERS) for t in texts_low
    ) or (
        any("图片默认设置" in t or "default image settings" in t for t in texts_low)
        and any("视频默认设置" in t or "default video settings" in t for t in texts_low)
        and radio_count < 2
    )
    default_subpanel = (
        not has_parent_marker
        and bool(back_btns)
        and radio_count >= 2
        and any(any(mk in t for mk in _AGENT_DEFAULT_SUBPANEL_MARKERS) for t in texts_low)
    )
    parent_settings = bool(back_btns) and has_parent_marker
    sidebar = any(any(mk in t for mk in _AGENT_SIDEBAR_RESIZE_MARKERS) for t in texts_low) or any(
        c.get("role") in ("button", "push button")
        and any(mk in f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".lower() for mk in _AGENT_SIDEBAR_HISTORY_MARKERS)
        for c in controls
    )
    return {
        "default_subpanel": default_subpanel,
        "parent_settings": parent_settings,
        "sidebar": sidebar,
    }


def _has_flow_agent_settings_panel(snap: Mapping[str, Any]) -> bool:
    layers = _classify_flow_agent_layers(snap)
    return layers["default_subpanel"] or layers["parent_settings"]


def _find_pressed_flow_agent_toggles(controls: list[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    matched: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if ctrl.get("role") != "toggle button":
            continue
        name = str(ctrl.get("name", "")).strip()
        desc = str(ctrl.get("description", "")).strip()
        states = set(ctrl.get("states", []))
        if name in ("Flow 智能体", "Flow Agent") and (
            "pressed" in states or desc in ("关闭 Flow 智能体", "Close Flow Agent", "Turn off Flow Agent")
        ):
            matched.append(ctrl)
    return matched


def _has_unpressed_flow_agent_toggle(controls: list[Mapping[str, Any]]) -> bool:
    for ctrl in controls:
        if ctrl.get("role") != "toggle button":
            continue
        name = str(ctrl.get("name", "")).strip()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        states = set(ctrl.get("states", []))
        if (
            name in ("Flow 智能体", "Flow Agent")
            and "pressed" not in states
            and "enabled" in states
            and (
                not desc_low
                or any(kw in desc_low for kw in ("开启 flow 智能体", "开启", "open flow agent", "turn on flow agent", "enable flow agent"))
            )
        ):
            return True
    return False


def _is_excluded_header_entry(ctrl: Mapping[str, Any]) -> bool:
    states = set(ctrl.get("states", []))
    name_low = str(ctrl.get("name", "")).strip().lower()
    return "single line" in states and (
        name_low in _EXCLUDED_ENTRY_NAMES
        or any(bad in name_low for bad in ("可编辑文本", "搜索", "search bar"))
    )


def _is_editable_entry_verified_blank(ctrl: Mapping[str, Any]) -> bool:
    raw_text = ctrl.get("text")
    if not isinstance(raw_text, str):
        return False
    if ctrl.get("has_draft") is True:
        return False
    if "\ufffc" in raw_text and ctrl.get("has_draft") is not False:
        return False
    return not raw_text.strip(" \n\t\r\ufffc\u200b")


def _has_non_empty_user_draft(
    snap: Mapping[str, Any],
    *,
    allow_music_title: str | None = None,
) -> bool:
    if snap.get("has_document") is False or not isinstance(snap.get("controls"), list):
        return True
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping) or ctrl.get("role") not in ("entry", "text"):
            continue
        states = set(ctrl.get("states", []))
        is_prompt_like = bool(_find_matching_prompt_entries([ctrl]))
        if "editable" not in states and not is_prompt_like:
            continue
        if _is_excluded_header_entry(ctrl):
            continue
        if (
            allow_music_title
            and not str(ctrl.get("name", "")).strip()
            and "multi line" not in states
            and ctrl.get("text") == allow_music_title
        ):
            continue
        if not _is_editable_entry_verified_blank(ctrl):
            return True
    return False


def _has_flow_music_producer_entry(controls: list[Mapping[str, Any]]) -> bool:
    return any(
        c.get("role") in ("button", "push button", "toggle button")
        and "enabled" in c.get("states", [])
        and str(c.get("name", "")).strip().lower() in ("chat settings", "toggle compose panel")
        for c in controls
    )


def _has_flow_music_attached_draft(snap: Mapping[str, Any]) -> bool:
    """检测 flowmusic.app 已挂载的风格/歌词草稿芯片（Remove style / Remove lyrics），绝不自动清除或点击。"""
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        if any(
            tok in (name_low, text_low, desc_low)
            for tok in ("remove style", "remove lyrics", "移除风格", "移除歌词", "删除风格", "删除歌词")
        ):
            return True
    return False


def _is_flow_music_side_chat_view(snap: Mapping[str, Any]) -> bool:
    """识别 flowmusic.app 的 Side chat 视图或已展开的 Rename/Delete 会话菜单，强制零点击退出。"""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    if _has_flow_music_producer_entry(controls):
        return False
    has_send_message = False
    has_generate = False
    has_rename = False
    has_delete = False
    for ctrl in controls:
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        full_low = f"{name_low} {text_low} {desc_low}"
        if "side chat" in full_low or name_low in ("side chat options", "new side chat"):
            return True
        if name_low == "send message" or text_low == "send message":
            has_send_message = True
        if name_low == "generate" or name_low.startswith("generate ") or name_low.startswith("generate -"):
            has_generate = True
        if ctrl.get("role") in ("menu item", "button", "push button") and name_low == "rename":
            has_rename = True
        if ctrl.get("role") in ("menu item", "button", "push button") and name_low == "delete":
            has_delete = True
    if has_send_message and not has_generate:
        return True
    if has_rename and has_delete and not has_generate:
        return True
    return False


# --- Flow Music Producer · Side chat 独立辅助函数（不影响视频与旧 Producer 路径） ---------

_MUSIC_SIDE_CHAT_ATTACHED_TOKENS: tuple[str, ...] = (
    "remove style",
    "remove lyrics",
    "open style",
    "open lyrics",
    "remove audio",
    "remove image",
    "remove attachment",
    "remove file",
    "remove track",
    "移除风格",
    "移除歌词",
    "删除风格",
    "删除歌词",
    "移除音频",
    "移除图片",
    "移除附件",
)
_MUSIC_SIDE_CHAT_FORBIDDEN_CLICK_TOKENS: tuple[str, ...] = (
    "make another",
    "remove style",
    "remove lyrics",
    "remove audio",
    "remove image",
    "remove attachment",
    "download video",
    "get stems",
    "delete",
    "rename",
    "upgrade",
    "subscribe",
    "buy credits",
    "top up",
    "add payment",
)
_MUSIC_SIDE_CHAT_INSUFFICIENT_MARKERS: tuple[str, ...] = (
    "out of credits",
    "no credits left",
    "no credits remaining",
    "not enough credits",
    "insufficient credits",
    "credit limit reached",
    "0 credits remaining",
    "积分不足",
    "余额不足",
    "点数不足",
)
_MUSIC_SIDE_CHAT_CASH_UPGRADE_MARKERS: tuple[str, ...] = (
    "upgrade to generate",
    "upgrade to continue",
    "upgrade your plan",
    "subscribe to generate",
    "subscribe to continue",
    "buy more credits",
    "buy credits",
    "purchase credits",
    "top up credits",
    "add payment method",
    "start free trial",
    "pay with card",
    "升级以继续",
    "升级套餐",
    "购买积分",
    "充值积分",
    "订阅以继续",
    "添加付款方式",
)
_MUSIC_SIDE_CHAT_BENIGN_MARKERS: tuple[str, ...] = (
    *_BENIGN_DISCLAIMER_MARKERS,
    "can make mistakes",
    "producer is ai",
)
_MUSIC_SIDE_CHAT_PROGRESS_MARKERS: tuple[str, ...] = (
    "generating",
    "creating",
    "composing",
    "producing",
    "working on",
    "thinking",
    "生成中",
    "创作中",
)
_MUSIC_SIDE_CHAT_STOP_BUTTON_NAMES: tuple[str, ...] = (
    "stop",
    "stop generating",
    "stop generation",
    "cancel generation",
    "停止生成",
)


def _parse_flow_music_url(raw_url: Any) -> tuple[bool, str | None, str | None]:
    """严格解析官方 flowmusic.app Side chat 会话 URL，拒绝 http/用户口令/任意端口/错域与异常 URL。

    返回 `(is_side_chat_session_url, canonical_page, session_id)`：
    - 空白新会话入口（必须带 `side=1`，不误进普通 `/session`）：`flowmusic.app/session?side=1` -> `(True, None, None)`
    - 具名会话：`flowmusic.app/session/<id>` 或 `flowmusic.app/session/<id>?side=1` -> `(True, "<host>/session/<id>", "<id>")`
    - 其余全部 -> `(False, None, None)`
    """
    if not isinstance(raw_url, str):
        return False, None, None
    cleaned = raw_url.strip()
    if not cleaned or any(ch in cleaned for ch in (" ", "\t", "\r", "\n", "\\")) or any(ord(ch) < 0x20 for ch in cleaned):
        return False, None, None
    if "://" in cleaned:
        try:
            parsed = urllib.parse.urlsplit(cleaned)
        except ValueError:
            return False, None, None
        if parsed.scheme.lower() != "https":
            return False, None, None
    else:
        # 拒绝 `http:flowmusic.app/...`、`javascript:...` 或自带 scheme 冒号等异常形态
        head = cleaned.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
        if ":" in head or "@" in head:
            return False, None, None
        try:
            parsed = urllib.parse.urlsplit(f"https://{cleaned}")
        except ValueError:
            return False, None, None
    if parsed.username is not None or parsed.password is not None or ":" in parsed.netloc:
        return False, None, None
    try:
        if parsed.port is not None:
            return False, None, None
    except ValueError:
        return False, None, None
    host = (parsed.hostname or "").lower()
    if host not in ("flowmusic.app", "www.flowmusic.app"):
        return False, None, None
    path = parsed.path.rstrip("/")
    if path == "/session":
        qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        if qs.get("side") == ["1"]:
            return True, None, None
        return False, None, None
    m = re.fullmatch(r"/session/([A-Za-z0-9_-]+)", path)
    if m:
        sid = m.group(1)
        return True, f"{host}/session/{sid}", sid
    return False, None, None


def _music_session_id(snap: Mapping[str, Any]) -> str | None:
    _, _, sid = _parse_flow_music_url(snap.get("address_url"))
    return sid


def _is_music_blank_new_session_url(snap: Mapping[str, Any]) -> bool:
    is_session, _, sid = _parse_flow_music_url(snap.get("address_url"))
    return is_session and sid is None


def _has_music_rename_or_delete_menu(snap: Mapping[str, Any]) -> bool:
    has_rename = False
    has_delete = False
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping):
            continue
        if ctrl.get("role") not in ("menu item", "button", "push button"):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        if name_low == "rename":
            has_rename = True
        elif name_low == "delete":
            has_delete = True
    return has_rename and has_delete


def _has_music_side_chat_attachment(snap: Mapping[str, Any]) -> bool:
    if _has_flow_music_attached_draft(snap):
        return True
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        if any(tok in (name_low, text_low, desc_low) for tok in _MUSIC_SIDE_CHAT_ATTACHED_TOKENS):
            return True
    return False


def _find_music_chat_entry(snap: Mapping[str, Any]) -> Mapping[str, Any] | None:
    matched: list[Mapping[str, Any]] = []
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping) or ctrl.get("role") not in ("entry", "text"):
            continue
        states = set(ctrl.get("states", []))
        if "sensitive" not in states or "disabled" in states:
            continue
        if "editable" not in states and "enabled" not in states:
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        if name_low in _EXCLUDED_ENTRY_NAMES:
            continue
        if name_low == "chat message":
            matched.append(ctrl)
    return matched[0] if len(matched) == 1 else None


def _find_music_chat_send_button(
    snap: Mapping[str, Any], *, allow_disabled: bool = False
) -> Mapping[str, Any] | None:
    card_controls = {i for card in snap.get("cards", []) if isinstance(card, Mapping) for i in card.get("control_indices", [])}
    matched: list[Mapping[str, Any]] = []
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping) or ctrl.get("role") not in ("button", "push button"):
            continue
        if ctrl.get("index") in card_controls:
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        if not (name_low == "send message" or (not name_low and text_low == "send message")):
            continue
        states = set(ctrl.get("states", []))
        is_enabled = {"enabled", "sensitive"} <= states and "disabled" not in states
        if not allow_disabled and not is_enabled:
            continue
        matched.append(ctrl)
    return matched[0] if len(matched) == 1 else None


def _find_music_new_side_chat_button(snap: Mapping[str, Any]) -> Mapping[str, Any] | None:
    matched: list[Mapping[str, Any]] = []
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping) or ctrl.get("role") not in ("button", "push button", "link"):
            continue
        states = set(ctrl.get("states", []))
        if not ({"enabled", "sensitive"} <= states) or "disabled" in states:
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        if name_low == "new side chat" or (not name_low and text_low == "new side chat"):
            matched.append(ctrl)
    return matched[0] if len(matched) == 1 else None


def _has_music_producer_side_chat_marker(snap: Mapping[str, Any]) -> bool:
    texts = [str(t).strip().lower() for t in snap.get("texts", []) if isinstance(t, str) and t.strip()]
    has_producer = False
    has_side_chat = False
    for line in texts:
        normalized = re.sub(r"\s+", " ", line)
        if re.search(r"\bproducer\s*[·•\-/|]\s*side\s+chat\b", normalized):
            return True
        if normalized == "producer":
            has_producer = True
        if normalized == "side chat" or "side chat" in normalized:
            has_side_chat = True
    if has_producer and has_side_chat:
        return True
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping):
            continue
        label = f"{ctrl.get('name', '')} {ctrl.get('text', '')}".strip().lower()
        if re.search(r"\bproducer\s*[·•\-/|]\s*side\s+chat\b", label):
            return True
    return False


def _is_flow_music_official_side_chat_view(snap: Mapping[str, Any]) -> bool:
    """识别官方 Flow Music `Producer · Side chat` 聊天视图。

    - 空白新会话（`/session?side=1`）：要求存在唯一 `Chat message` 与 `Send message`。
    - 已有旧会话（`/session/<id>`，如刚生成完新曲时右侧为 `Make another with your last prompt` 而无 `Send message`）：
      要求存在唯一 `Chat message` 与可安全新建空白会话的 `New side chat`（或 `Send message`），绝不点击 `Make another`。
    """
    is_session_url, _, sid = _parse_flow_music_url(snap.get("address_url"))
    if not is_session_url:
        return False
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    if _has_flow_music_producer_entry(controls):
        return False
    if _has_music_rename_or_delete_menu(snap):
        return False
    if not _has_music_producer_side_chat_marker(snap):
        return False
    if _find_music_chat_entry(snap) is None:
        return False
    has_send = _find_music_chat_send_button(snap, allow_disabled=True) is not None
    if sid is None:
        return has_send
    return has_send or _find_music_new_side_chat_button(snap) is not None


def _check_music_side_chat_model_and_paywall(
    snap: Mapping[str, Any], *, model_id: str, not_submitted: bool
) -> None:
    """校验请求模型合法且页面无 Lite/退役模型冒充、无现金升级或充值付费门；绝不伪造 Lyria 版本。"""
    resolve_target_model_labels("flow_music", model_id)
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]

    for ctrl in controls:
        states = set(ctrl.get("states", []))
        if not ({"selected", "checked", "pressed"} & states):
            continue
        label_low = f"{ctrl.get('name', '')} {ctrl.get('text', '')}".strip().lower()
        if any(k in label_low for k in ("lyria", "omni", "veo")) and _is_disallowed_model_label(label_low):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

    for raw in texts:
        low = raw.strip().lower()
        if not low or any(b in low for b in _MUSIC_SIDE_CHAT_BENIGN_MARKERS):
            continue
        if any(
            m in low for m in ("active model", "current model", "selected model", "model:", "模型:", "模型：")
        ) and _is_disallowed_model_label(low):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
        if any(tok in low for tok in _MUSIC_SIDE_CHAT_INSUFFICIENT_MARKERS):
            raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=not_submitted)
        if any(tok in low for tok in _MUSIC_SIDE_CHAT_CASH_UPGRADE_MARKERS):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

    for ctrl in controls:
        if ctrl.get("role") not in ("button", "push button"):
            continue
        label_low = f"{ctrl.get('name', '')} {ctrl.get('text', '')} {ctrl.get('description', '')}".strip().lower()
        if any(tok in label_low for tok in _MUSIC_SIDE_CHAT_CASH_UPGRADE_MARKERS):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)


def _collect_music_side_chat_track_rows(
    snap: Mapping[str, Any], *, title: str | None = None
) -> list[dict[str, Any]]:
    """按真机实证连续控件顺序识别会话内歌曲行，彻底排除底部常驻播放器与无关控件。

    实证歌曲行结构：
      `[Play|Pause <title>]` -> `link <title>` -> `button Remix <title>`
      -> `toggle button Like <title>` -> `button More options for <title>`
    底部常驻播放器即使存在同名 `More options for <title>`，也不具备紧接的 `link -> Remix -> Like -> More` 四连结构。
    """
    raw_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    controls = sorted(
        raw_controls,
        key=lambda c: int(c["index"]) if isinstance(c.get("index"), int) else 0,
    )
    chat_entry = _find_music_chat_entry(snap)
    chat_entry_idx = (
        int(chat_entry["index"])
        if chat_entry is not None and isinstance(chat_entry.get("index"), int)
        else None
    )
    rows: list[dict[str, Any]] = []
    for pos, ctrl in enumerate(controls):
        if ctrl.get("role") != "link":
            continue
        track_title = str(ctrl.get("name", "")).strip()
        if not track_title:
            continue
        if title is not None and track_title != title:
            continue
        link_idx = int(ctrl["index"]) if isinstance(ctrl.get("index"), int) else pos
        remix_name = f"Remix {track_title}"
        like_name = f"Like {track_title}"
        more_name = f"More options for {track_title}"
        play_names = (f"Play {track_title}", f"Pause {track_title}")

        # 检查紧后连续窗口（最多跨 10 个控件，不允许越过输入区、Make another 或其他曲目行）
        remix_ctrl: Mapping[str, Any] | None = None
        like_ctrl: Mapping[str, Any] | None = None
        more_ctrl: Mapping[str, Any] | None = None
        remix_pos = -1
        like_pos = -1
        broken = False
        for nxt_pos in range(pos + 1, min(len(controls), pos + 11)):
            cand = controls[nxt_pos]
            c_role = cand.get("role")
            c_name = str(cand.get("name", "")).strip()
            c_name_low = c_name.lower()
            c_states = set(cand.get("states", []))
            c_enabled = {"enabled", "sensitive"} <= c_states and "disabled" not in c_states
            if c_role in ("entry", "text") or c_name_low in ("chat message", "send message") or "make another" in c_name_low:
                broken = True
                break
            if c_role == "link" and c_name and c_name != track_title:
                broken = True
                break
            if c_name.startswith("More options for ") and c_name != more_name:
                broken = True
                break
            if remix_ctrl is None:
                if c_role in ("button", "push button") and c_name == remix_name and c_enabled:
                    remix_ctrl = cand
                    remix_pos = nxt_pos
            elif like_ctrl is None:
                if c_role in ("toggle button", "button", "push button") and c_name == like_name and c_enabled:
                    like_ctrl = cand
                    like_pos = nxt_pos
            else:
                if c_role in ("button", "push button") and c_name == more_name and c_enabled:
                    more_ctrl = cand
                    break
        if broken or remix_ctrl is None or like_ctrl is None or more_ctrl is None:
            continue
        if not (pos < remix_pos < like_pos):
            continue
        more_idx = int(more_ctrl["index"]) if isinstance(more_ctrl.get("index"), int) else 0
        if more_idx - link_idx > 14:
            continue
        if chat_entry_idx is not None and more_idx >= chat_entry_idx:
            continue

        # 核验紧前播放/暂停控件（新曲自动播放时为 Pause <title>，未播时为 Play <title>），若紧前出现他曲名播放控件则判为错行
        has_play_control = False
        foreign_play = False
        for prev_pos in range(max(0, pos - 4), pos):
            prev = controls[prev_pos]
            p_name = str(prev.get("name", "")).strip()
            if p_name in play_names:
                has_play_control = True
            elif p_name.startswith(("Play ", "Pause ")):
                foreign_play = True
        if foreign_play and not has_play_control:
            continue

        rows.append(
            {
                "title": track_title,
                "link": ctrl,
                "remix": remix_ctrl,
                "like": like_ctrl,
                "more": more_ctrl,
                "has_play_control": has_play_control,
            }
        )
    return rows


def _music_message_sha256(text: str) -> str:
    """与 AT-SPI 端严格一致的聊天消息规范化 SHA-256 摘要（不含原文）。"""
    return hashlib.sha256(" ".join(text.split()).encode("utf-8")).hexdigest()


def _music_chat_expected_sha256(meta_record: Mapping[str, Any]) -> str | None:
    title = str(meta_record.get("music_title", "")).strip()
    if not re.fullmatch(r"Frame [a-f0-9]{16}", title):
        return None
    chat_prompt = str(meta_record.get("music_chat_prompt", "")).strip()
    if not chat_prompt or title not in chat_prompt:
        return None
    return _music_message_sha256(chat_prompt)


def _music_chat_copy_buttons(snap: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    return sorted(
        (
            c
            for c in snap.get("controls", [])
            if isinstance(c, Mapping)
            and c.get("role") in ("button", "push button")
            and str(c.get("name", "")).strip().lower() == "copy message"
        ),
        key=lambda c: int(c["index"]) if isinstance(c.get("index"), int) else 0,
    )


def _find_music_chat_prompt_digest_matches(
    snap: Mapping[str, Any], meta_record: Mapping[str, Any]
) -> list[dict[str, Any]]:
    """基于规范化全文 SHA-256 精确匹配本次发送消息（仅匹配标题字符串不够）。"""
    expected_sha = _music_chat_expected_sha256(meta_record)
    if expected_sha is None:
        return []
    if "music_chat_digests" in snap and isinstance(snap.get("music_chat_digests"), list):
        seen: set[tuple[str, int | None]] = set()
        matches: list[dict[str, Any]] = []
        for item in snap["music_chat_digests"]:
            if not isinstance(item, Mapping) or item.get("sha256") != expected_sha:
                continue
            raw_cursor = item.get("control_cursor")
            cursor = raw_cursor if isinstance(raw_cursor, int) and not isinstance(raw_cursor, bool) and raw_cursor >= 0 else None
            key = (expected_sha, cursor)
            if key in seen:
                continue
            seen.add(key)
            matches.append({"sha256": expected_sha, "control_cursor": cursor, "role": item.get("role")})
        return matches
    # 兼容未携带 music_chat_digests 的短文本快照：仍强制整条发送正文 SHA-256 精确一致，绝不降级为标题子串匹配。
    exact_hits = [
        t
        for t in snap.get("texts", [])
        if isinstance(t, str) and t.strip() and _music_message_sha256(t) == expected_sha
    ]
    if exact_hits:
        return [{"sha256": expected_sha, "control_cursor": None, "role": "text"}]
    return []


def _find_verified_music_chat_user_message(
    snap: Mapping[str, Any], meta_record: Mapping[str, Any]
) -> dict[str, Any] | None:
    """核验同会话唯一用户发送证据：会话 ID 非旧 + 唯一 Copy message + 本次完整正文含随机标志且紧邻 Copy message 之前。"""
    sid = _music_session_id(snap)
    if not sid:
        return None
    prev_sid = meta_record.get("music_prev_session_id")
    if isinstance(prev_sid, str) and prev_sid and sid == prev_sid:
        return None
    bound_sid = meta_record.get("music_session_id")
    if isinstance(bound_sid, str) and bound_sid and sid != bound_sid:
        return None
    copy_btns = _music_chat_copy_buttons(snap)
    if len(copy_btns) != 1:
        return None
    copy_idx = int(copy_btns[0]["index"])
    matches = _find_music_chat_prompt_digest_matches(snap, meta_record)
    if len(matches) != 1:
        return None
    cursor = matches[0]["control_cursor"]
    if cursor is not None:
        if not (0 <= copy_idx - cursor <= 2):
            return None
        for ctrl in snap.get("controls", []):
            if not isinstance(ctrl, Mapping) or not isinstance(ctrl.get("index"), int):
                continue
            c_idx = int(ctrl["index"])
            if not (cursor <= c_idx < copy_idx):
                continue
            c_name = str(ctrl.get("name", "")).strip()
            c_low = c_name.lower()
            if (
                ctrl.get("role") in ("link", "entry", "text")
                or c_name.startswith("More options for ")
                or c_low in ("chat message", "send message", "copy message")
                or "make another" in c_low
            ):
                return None
    return {
        "sha256": matches[0]["sha256"],
        "copy_index": copy_idx,
        "control_cursor": cursor,
        "session_id": sid,
    }


def _has_music_side_chat_session_evidence(
    snap: Mapping[str, Any], meta_record: Mapping[str, Any]
) -> bool:
    """校验当前会话确为本单发送目标：要求完整正文 SHA-256 唯一命中且非多消息会话（只匹配标题字符串不够）。"""
    if _find_verified_music_chat_user_message(snap, meta_record) is not None:
        return True
    sid = _music_session_id(snap)
    if not sid:
        return False
    prev_sid = meta_record.get("music_prev_session_id")
    if isinstance(prev_sid, str) and prev_sid and sid == prev_sid:
        return False
    bound_sid = meta_record.get("music_session_id")
    if isinstance(bound_sid, str) and bound_sid and sid != bound_sid:
        return False
    # 发送刚跳页尚未渲染 Copy message 时的短暂窗口：仍要求 Copy message 数量 <= 1 且完整正文摘要唯一匹配。
    if len(_music_chat_copy_buttons(snap)) > 1:
        return False
    return len(_find_music_chat_prompt_digest_matches(snap, meta_record)) == 1


def _resolve_music_side_chat_bound_track(
    snap: Mapping[str, Any], meta_record: Mapping[str, Any]
) -> tuple[str, Mapping[str, Any]] | None:
    """在已核验的唯一用户发送会话内认领唯一新增歌曲行（支持官方改名，严拒多曲/多消息/底栏/回复文字/旧卡/歧义）。"""
    sid = _music_session_id(snap)
    bound_sid = meta_record.get("music_session_id")
    if not sid or not isinstance(bound_sid, str) or sid != bound_sid:
        return None
    prev_sid = meta_record.get("music_prev_session_id")
    if isinstance(prev_sid, str) and prev_sid and sid == prev_sid:
        return None
    orig_title = str(meta_record.get("music_title", "")).strip()
    if _music_chat_expected_sha256(meta_record) is None:
        return None

    all_rows = _collect_music_side_chat_track_rows(snap)
    if len(all_rows) != 1:
        return None
    row = all_rows[0]
    resolved_title = str(row["title"]).strip()
    if not resolved_title or len(resolved_title) > 160:
        return None
    link_idx = int(row["link"]["index"])
    more_idx = int(row["more"]["index"])

    # 歌曲行必须位于当前聊天输入框与底部常驻播放器之前。
    chat_entry = _find_music_chat_entry(snap)
    if chat_entry is not None and isinstance(chat_entry.get("index"), int) and more_idx >= int(chat_entry["index"]):
        return None

    # 若跨轮已锁定改名后的曲名，必须保持一致，绝不漂移到他曲。
    prev_resolved = meta_record.get("music_resolved_title")
    if isinstance(prev_resolved, str) and prev_resolved and resolved_title != prev_resolved:
        return None

    user_msg = _find_verified_music_chat_user_message(snap, meta_record)
    if user_msg is not None:
        if user_msg["copy_index"] >= link_idx:
            return None
        if user_msg["control_cursor"] is not None and user_msg["control_cursor"] >= link_idx:
            return None
        if resolved_title != orig_title:
            if user_msg["control_cursor"] is None or not row.get("has_play_control"):
                return None
            pre_texts = {
                str(t).strip().lower()
                for t in meta_record.get("pre_click_texts", [])
                if isinstance(t, str) and t.strip()
            }
            prior_markers = {
                f"more options for {resolved_title}".lower(),
                f"play {resolved_title}".lower(),
                f"pause {resolved_title}".lower(),
            }
            if prior_markers & pre_texts:
                return None
        return resolved_title, row["more"]

    # 缺少 Copy message 时绝不允许改名；仅在“无多 Copy message + 完整正文摘要唯一命中在卡前 + 精确原随机标题”下放行。
    if resolved_title != orig_title:
        return None
    if len(_music_chat_copy_buttons(snap)) != 0:
        return None
    matches = _find_music_chat_prompt_digest_matches(snap, meta_record)
    if len(matches) != 1:
        return None
    cursor = matches[0]["control_cursor"]
    if cursor is not None and cursor >= link_idx:
        return None
    return resolved_title, row["more"]


def _find_music_side_chat_track_more_button(
    snap: Mapping[str, Any], title: str
) -> Mapping[str, Any] | None:
    if not re.fullmatch(r"Frame [a-f0-9]{16}", title):
        return None
    rows = _collect_music_side_chat_track_rows(snap, title=title)
    if len(rows) != 1:
        return None
    return rows[0]["more"]


def _is_music_side_chat_blank_new_session(snap: Mapping[str, Any]) -> bool:
    """严格核验当前页面为干净的空白 Producer · Side chat 新会话，绝不覆盖旧草稿或旧会话。"""
    if not _is_music_blank_new_session_url(snap):
        return False
    if not _is_flow_music_official_side_chat_view(snap):
        return False
    entry = _find_music_chat_entry(snap)
    if entry is None or not _is_editable_entry_verified_blank(entry):
        return False
    if _has_non_empty_user_draft(snap):
        return False
    if _has_music_side_chat_attachment(snap):
        return False
    # 空白新会话的 Send message 初始必须 disabled，且无任何会话内旧曲行（允许底部常驻旧播放器存在）。
    if _find_music_chat_send_button(snap, allow_disabled=False) is not None:
        return False
    if _find_music_chat_send_button(snap, allow_disabled=True) is None:
        return False
    if _collect_music_side_chat_track_rows(snap):
        return False
    return True


def _build_music_side_chat_prompt(
    prompt: str, *, title: str, parameters: Mapping[str, Any]
) -> str:
    """构造发送给 Producer · Side chat 的确定性指令，确保随机唯一曲名、纯音乐、时长与用户提示词完整传递。"""
    body = prompt.strip()
    if not body or not re.fullmatch(r"Frame [a-f0-9]{16}", title):
        raise UiDriverError("INVALID_INPUT", not_submitted=True)
    instrumental = parameters.get("instrumental")
    if instrumental is True:
        cue_kind = "ONE original instrumental music cue"
    elif instrumental is False:
        cue_kind = "ONE original vocal music cue"
    else:
        cue_kind = "ONE original music cue"
    parts: list[str] = [
        f'Please generate the finished audio now for {cue_kind} titled "{title}".',
    ]
    duration = parameters.get("durationSeconds")
    if isinstance(duration, int) and not isinstance(duration, bool) and duration > 0:
        parts.append(f"Target duration: {duration} seconds.")
    if instrumental is True:
        parts.append("Instrumental only, strictly no vocals, singing, or lyrics.")
    parts.append(body)
    parts.append("Please create a playable track here in this chat.")
    return " ".join(parts)


_PENDING_PROBE_META_KEYS: tuple[str, ...] = (
    "pending_probe_media_path",
    "pending_probe_content_type",
    "pending_probe_sha256",
)


def _allowed_pending_probe_exts(
    channel: str, parameters: Mapping[str, Any], meta_record: Mapping[str, Any]
) -> tuple[str, ...] | None:
    if channel == "flow_music":
        saved_fmt = str(meta_record.get("requested_format") or "").strip().lower()
        param_fmt = str(parameters.get("format") or "").strip().lower()
        if saved_fmt and saved_fmt not in ("mp3", "wav"):
            return None
        if param_fmt and param_fmt not in ("mp3", "wav"):
            return None
        if saved_fmt and param_fmt and saved_fmt != param_fmt:
            return None
        fmt = saved_fmt or param_fmt
        if fmt not in ("mp3", "wav"):
            return None
        return (f".{fmt}",)
    if channel == "flow_video":
        return (".mp4", ".webm")
    return None


def _has_music_side_chat_dirty_state(snap: Mapping[str, Any]) -> bool:
    """判断当前音乐页是否存在未保存草稿、已挂载附件、弹出菜单或进行中生成，任何一项命中均不得原地跳转或覆盖。"""
    if _has_non_empty_user_draft(snap) or _has_music_side_chat_attachment(snap) or _has_flow_music_attached_draft(snap):
        return True
    entry = _find_music_chat_entry(snap)
    if entry is not None and not _is_editable_entry_verified_blank(entry):
        return True
    for ctrl in snap.get("controls", []):
        if not isinstance(ctrl, Mapping):
            continue
        role = ctrl.get("role")
        if role in ("menu item", "progress bar"):
            return True
        if role in ("button", "push button"):
            name_low = str(ctrl.get("name", "")).strip().lower()
            if name_low in _MUSIC_SIDE_CHAT_STOP_BUTTON_NAMES and "enabled" in ctrl.get("states", []):
                return True
    return False


def _can_reuse_music_side_chat_tab_in_place(snap: Mapping[str, Any]) -> bool:
    """仅当前台标签确为官方 Flow Music Side chat 且完全干净（无草稿/附件/菜单/生成中）时才允许原地定位目标会话。"""
    if not _is_flow_music_official_side_chat_view(snap):
        return False
    if _has_music_side_chat_dirty_state(snap):
        return False
    if _is_music_blank_new_session_url(snap) and _find_music_chat_send_button(snap, allow_disabled=False) is not None:
        return False
    return True


def _verify_flow_music_audio(
    path: pathlib.Path, *, probe_timeout_s: float | None = FLOW_FFPROBE_TIMEOUT_S
) -> None:
    """运行现有混音音频质检（Flow 专用有界超时），兼容 `ultra_media_common` 与 `scripts.ultra_media_common` 双模块导入。"""
    try:
        verify_mix_ready_audio(path, probe_timeout_s=probe_timeout_s)
    except Exception as exc:
        if isinstance(exc, MediaProbeTimeoutError) or type(exc).__name__ == "MediaProbeTimeoutError":
            raise MediaProbeTimeoutError(str(exc)) from exc
        if isinstance(exc, MediaValidationError) or type(exc).__name__ == "MediaValidationError":
            raise MediaValidationError(str(exc)) from exc
        raise


def _assert_safe_music_side_chat_click(ctrl: Mapping[str, Any], *, not_submitted: bool) -> None:
    """防御性拦截：严禁在音乐 Side chat 中误点 Make another / Remove / Delete / Rename / Download video / Get stems / M4A / 升级按钮。"""
    name_low = str(ctrl.get("name", "")).strip().lower()
    text_low = str(ctrl.get("text", "")).strip().lower()
    # 已验真会话歌曲行的 `More options for <改名后曲名>` 按钮允许打开下载菜单（避免曲名本身偶含普通英文词触发误杀）。
    if ctrl.get("role") in ("button", "push button") and name_low.startswith("more options for "):
        return
    if name_low == "m4a" or text_low == "m4a":
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
    combined = f"{name_low} {text_low}"
    if any(tok in combined for tok in _MUSIC_SIDE_CHAT_FORBIDDEN_CLICK_TOKENS):
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)


def _detect_music_side_chat_failure(
    snap: Mapping[str, Any], meta_record: Mapping[str, Any]
) -> str | None:
    """仅考察点击后新增文本中的真实失败信号，忽略 `Producer is AI and can make mistakes.` 等良性免责文案。"""
    pre_texts = {
        str(t).strip().lower()
        for t in meta_record.get("pre_click_texts", [])
        if isinstance(t, str) and t.strip()
    }
    chat_prompt_low = str(meta_record.get("music_chat_prompt", "")).strip().lower()
    new_texts: list[str] = []
    for raw in snap.get("texts", []):
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if not cleaned:
            continue
        low = cleaned.lower()
        if low in pre_texts:
            continue
        if chat_prompt_low and (low == chat_prompt_low or chat_prompt_low in low or (len(low) >= 8 and low in chat_prompt_low)):
            continue
        if any(benign in low for benign in _MUSIC_SIDE_CHAT_BENIGN_MARKERS):
            continue
        if any(tok in low for tok in _MUSIC_SIDE_CHAT_INSUFFICIENT_MARKERS):
            return "INSUFFICIENT_CREDITS"
        if any(tok in low for tok in _MUSIC_SIDE_CHAT_CASH_UPGRADE_MARKERS):
            return "CAPABILITY_UNAVAILABLE"
        new_texts.append(cleaned)
    if not new_texts:
        return None
    exclude_unreachable = bool(meta_record.get("recaptcha_service_unreachable"))
    return _classify_failure_code(new_texts, exclude_unreachable_banner=exclude_unreachable)


def _is_music_side_chat_in_progress(
    snap: Mapping[str, Any], meta_record: Mapping[str, Any]
) -> bool:
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    for ctrl in controls:
        if ctrl.get("role") in ("button", "push button"):
            name_low = str(ctrl.get("name", "")).strip().lower()
            if name_low in _MUSIC_SIDE_CHAT_STOP_BUTTON_NAMES and "enabled" in ctrl.get("states", []):
                return True
        if ctrl.get("role") == "progress bar":
            return True
    pre_texts = {
        str(t).strip().lower()
        for t in meta_record.get("pre_click_texts", [])
        if isinstance(t, str) and t.strip()
    }
    title = str(meta_record.get("music_title", "")).strip()
    for raw in snap.get("texts", []):
        if not isinstance(raw, str):
            continue
        low = raw.strip().lower()
        if not low or low in pre_texts:
            continue
        if title and title.lower() in low and any(tok in low for tok in ("generating", "creating", "composing", "生成中", "创作中")):
            return True
        if any(low == tok or low.startswith(f"{tok}...") or low.startswith(f"{tok} ") for tok in _MUSIC_SIDE_CHAT_PROGRESS_MARKERS):
            return True
    # 若已落入绑定新会话且页面存有本次输入摘要/文本，且尚未出现回复完成控件（Reply to message / Make another），仍视为生成中。
    has_reply_tail = any(
        c.get("role") in ("button", "push button")
        and str(c.get("name", "")).strip().lower() in ("reply to message", "make another with your last prompt")
        for c in controls
    )
    if not has_reply_tail and (
        _has_music_side_chat_session_evidence(snap, meta_record)
        or (title and any(isinstance(t, str) and title in t for t in snap.get("texts", [])))
    ):
        return True
    return False


def _valid_bbox(bbox: Any) -> bool:
    return isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0


def _is_global_flow_settings_open(snap: Mapping[str, Any]) -> bool:
    """识别 Flow 全局设置（含「使用新的 Flow 智能体」），严禁操作其中任何开关。"""
    if any(isinstance(t, str) and any(mk in t.lower() for mk in _GLOBAL_FLOW_SETTINGS_MARKERS) for t in snap.get("texts", [])):
        return True
    return any(
        isinstance(c, Mapping)
        and any(mk in f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".lower() for mk in _GLOBAL_FLOW_SETTINGS_MARKERS)
        for c in snap.get("controls", [])
    )


def _is_new_agent_entry(ctrl: Mapping[str, Any]) -> bool:
    name = " ".join(str(ctrl.get("name", "")).strip().split())
    name_low = name.lower()
    if not (
        ctrl.get("role") == "entry"
        and {"enabled", "sensitive", "editable"} <= set(ctrl.get("states", []))
    ):
        return False
    is_zh = "描述您的目标" in name and ("输入 /" in name or "输入/" in name) and "提示词" in name
    is_en = (
        "describe your goal" in name_low
        and ("type /" in name_low or "enter /" in name_low)
        and "prompt" in name_low
    )
    return is_zh or is_en


def _is_new_agent_settings_btn(ctrl: Mapping[str, Any]) -> bool:
    if ctrl.get("role") not in ("button", "push button") or "enabled" not in ctrl.get("states", []):
        return False
    name_low = str(ctrl.get("name", "")).strip().lower()
    desc_low = str(ctrl.get("description", "")).strip().lower()
    return (
        desc_low in ("智能体设置", "agent settings")
        or name_low in ("智能体设置", "agent settings")
        or name_low.startswith(("agent settings,", "agent settings ", "智能体设置，", "智能体设置,", "智能体设置 "))
    )


def _is_exact_slash_video_item(ctrl: Mapping[str, Any]) -> bool:
    """仅精确匹配 enabled `list item` 官方 `/video` 英文/中文白名单项，拒绝前缀伪装与跨字段篡改。"""
    states = set(ctrl.get("states", []))
    if ctrl.get("role") != "list item" or ctrl.get("in_grid") or "enabled" not in states or ({"hidden", "invisible"} & states):
        return False
    name_norm = " ".join(str(ctrl.get("name", "")).strip().split()).lower()
    text_norm = " ".join(str(ctrl.get("text", "")).strip().split()).lower()
    desc_norm = " ".join(str(ctrl.get("description", "")).strip().split()).lower()
    if name_norm in _SLASH_VIDEO_EN_LABELS:
        allowed = _SLASH_VIDEO_EN_LABELS
    elif name_norm in _SLASH_VIDEO_ZH_LABELS:
        allowed = _SLASH_VIDEO_ZH_LABELS
    else:
        return False
    return text_norm in ("", *allowed) and desc_norm in ("", *allowed)


def _has_slash_command_menu(controls: list[Mapping[str, Any]]) -> bool:
    return any(
        ctrl.get("role") == "list item"
        and not ctrl.get("in_grid")
        and not ({"hidden", "invisible"} & set(ctrl.get("states", [])))
        and _SLASH_ANY_CMD_RE.match(" ".join(str(ctrl.get("name") or ctrl.get("text") or "").strip().split()))
        for ctrl in controls
    )


def _inspect_flow_feature_tour(snap: Mapping[str, Any]) -> tuple[bool, Mapping[str, Any] | None]:
    """返回 `(has_tour, unique_safe_skip_btn)`：严格仅在无编辑草稿、无登录/条款/交易提示的项目导览中返回唯一「跳过」。"""
    raw_texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]
    has_tour = any("flow 的新功能" in t.lower() or "flow的新功能" in t.lower() for t in raw_texts) and any(
        (m := _FLOW_TOUR_STEP_RE.search(t)) is not None and 1 <= int(m.group(1)) <= int(m.group(2)) and int(m.group(2)) >= 2
        for t in raw_texts
    )
    if not has_tour:
        return False, None
    route = _project_route(snap)
    if (
        route is None
        or route[1] is not None
        or snap.get("has_document") is False
        or snap.get("doc_busy") is True
        or snap.get("file_dialogs")
        or _is_global_flow_settings_open(snap)
        or _has_non_empty_user_draft(snap)
    ):
        return True, None

    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    has_recaptcha_footer = any(_STATIC_RECAPTCHA_DISCLAIMER_RE.search(t) for t in raw_texts)
    if any(_FLOW_TOUR_FORBIDDEN_RE.search(_STATIC_RECAPTCHA_DISCLAIMER_RE.sub("", t)) for t in raw_texts):
        return True, None

    footer_links = frozenset({"隐私权政策", "隐私政策", "服务条款", "privacy policy", "terms of service"})
    skip_btns: list[Mapping[str, Any]] = []
    next_btns: list[Mapping[str, Any]] = []
    for ctrl in controls:
        role, states = ctrl.get("role"), set(ctrl.get("states", []))
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        if not (has_recaptcha_footer and role == "link" and name_low in footer_links and text_low in ("", name_low) and not desc_low):
            if _FLOW_TOUR_FORBIDDEN_RE.search(f"{name_low} {text_low} {desc_low}"):
                return True, None
        if role not in ("button", "push button") or "enabled" not in states or ({"hidden", "invisible"} & states):
            continue
        label = name_low or text_low
        if label == "跳过" and text_low in ("", "跳过"):
            skip_btns.append(ctrl)
        elif label == "下一步" and text_low in ("", "下一步"):
            next_btns.append(ctrl)
    return True, (skip_btns[0] if len(skip_btns) == 1 and len(next_btns) == 1 else None)


def _find_settings_trigger_button(
    controls: list[Mapping[str, Any]],
    *,
    official_flow_project: bool = False,
) -> tuple[Mapping[str, Any] | None, bool]:
    # 1) 优先匹配主提示框设置弹层触发器，排除顶栏“设置/查看设置”、账号入口和智能体设置
    for ctrl in controls:
        if ctrl.get("role") not in ("button", "push button", "toggle button"):
            continue
        states = set(ctrl.get("states", []))
        if "enabled" not in states:
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_raw = str(ctrl.get("text", "")).strip()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        label_low = f"{name_low} {text_raw.lower()}"
        full_low = f"{label_low} {desc_low}"
        if any(bad in desc_low for bad in ("查看设置", "view settings", "account", "账号", "全局设置", "global settings")):
            continue
        if any(
            bad in full_low
            for bad in (
                "智能体",
                "agent",
                "默认设置",
                "default video settings",
                "default image settings",
                "default settings",
                *_GLOBAL_FLOW_SETTINGS_MARKERS,
            )
        ):
            continue
        if any(bad in label_low for bad in ("generate", "create", "download", "chrome", "开始生成")):
            continue
        if "设置触发器" in name_low or "settings trigger" in name_low:
            return ctrl, True
        if ({"has popup", "expandable"} & states) and _TRIGGER_MODE_SUMMARY_RE.search(text_raw):
            return ctrl, True

    # 官方 Flow 项目页只允许明确的弹层触发器，绝不回退匹配顶栏普通「设置 / Settings」按钮。
    if official_flow_project:
        return None, False

    has_agent_controls = bool(
        any(_is_new_agent_settings_btn(c) or _is_new_agent_entry(c) for c in controls)
        or _find_pressed_flow_agent_toggles(controls)
    )

    # 2) 兼容内联合成页的 Settings 展开按钮（严禁误点顶栏「设置」、智能体设置、视频默认设置或会话菜单）
    for ctrl in controls:
        if ctrl.get("role") not in ("button", "push button", "toggle button"):
            continue
        if "enabled" not in ctrl.get("states", []):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        label_low = f"{name_low} {text_low} {desc_low}"
        if name_low == "设置" and text_low in ("", "设置"):
            continue
        if has_agent_controls and name_low == "settings" and text_low in ("", "settings"):
            continue
        if any(bad in desc_low for bad in ("查看设置", "view settings", "account", "账号", "添加素材", "更多选项", "全局设置", "global settings")):
            continue
        if any(
            bad in label_low
            for bad in (
                "智能体",
                "agent",
                "默认设置",
                "default video settings",
                "default image settings",
                "default settings",
                "全局设置",
                "应用设置",
                "global settings",
                "app settings",
                "general settings",
                "side chat",
                "chat options",
                "more options",
                "song options",
                "track options",
                "session options",
                *_GLOBAL_FLOW_SETTINGS_MARKERS,
            )
        ):
            continue
        if any(
            bad in f"{name_low} {text_low}"
            for bad in (
                "generate",
                "create",
                "download",
                "chrome",
                "开始生成",
                "过滤",
                "排序",
                "更多",
                "添加",
                "账号",
                "选择模型系列",
                "settings menu",
                "account settings",
                "chat settings",
                "rename",
                "delete",
                "remove style",
                "remove lyrics",
                "open style",
                "send message",
                "new side chat",
            )
        ):
            continue
        if any(kw in label_low for kw in ("settings", "model", "tune", "generation options", "model options", "设置", "参数", "模型")):
            return ctrl, False
    return None, False


def _is_settings_popover_open(snap: Mapping[str, Any]) -> bool:
    # 智能体设置 -> 视频默认设置 或全局设置内部可能带有模型与画幅/数量单选，绝不可误判为原生提示框设置弹层。
    if _has_flow_agent_settings_panel(snap) or _is_global_flow_settings_open(snap):
        return False
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    if _find_pressed_flow_agent_toggles(controls) or any(_is_new_agent_settings_btn(c) for c in controls):
        return False
    if _find_model_family_button(controls) is not None:
        return True
    return any(
        c.get("role") in ("radio button", "toggle button")
        and _EXACT_OUTPUT_X_RE.match(str(c.get("name", "")).strip()) is not None
        for c in controls
    )


def _extract_observed_video_duration_seconds(snap: Mapping[str, Any]) -> int | None:
    # 设置触发器在弹层打开时仍可能显示旧值；只采信选中的时长或弹层正文。
    selected = {
        int(m[1]) for c in snap.get("controls", []) if isinstance(c, Mapping)
        and c.get("role") in ("radio button", "toggle button") and not c.get("in_grid")
        and {"checked", "pressed", "selected"} & set(c.get("states", []))
        for key in ("name", "text") if (m := _DURATION_TEXT_RE.fullmatch(str(c.get(key, "")).strip()))
    }
    if selected:
        return next(iter(selected)) if len(selected) == 1 else None
    observed = {
        int(m[1]) for t in snap.get("texts", [])
        if isinstance(t, str) and (m := _DURATION_TEXT_RE.fullmatch(t.strip()))
    }
    return next(iter(observed)) if len(observed) == 1 else None


def _matches_omni_12_flash_popover_signature(snap: Mapping[str, Any]) -> bool:
    """Omni 1.2 Flash 有 720p、时长正文和可选的 3–15 秒滑块，无时长单选组。"""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    has_720p_radio = False
    for ctrl in controls:
        if ctrl.get("role") not in ("radio button", "toggle button"):
            continue
        name_raw = str(ctrl.get("name", "")).strip()
        text_raw = str(ctrl.get("text", "")).strip()
        name_low = name_raw.lower()
        if name_low == "720p" or name_low.startswith("720p "):
            has_720p_radio = True
        for cand in (name_raw, text_raw):
            if cand and _DURATION_RADIO_NAME_RE.match(cand):
                return False
    if not has_720p_radio:
        return False

    duration = _extract_observed_video_duration_seconds(snap)
    has_slider = any(c.get("role") == "slider" and not c.get("in_grid") for c in controls)
    return duration in (range(3, 16) if has_slider else (8, 15)) and any(
        isinstance(t, str) and _OMNI12_DURATION_LABEL_RE.match(t.strip()) for t in snap.get("texts", [])
    )


def has_recaptcha_service_unreachable(snapshot: Mapping[str, Any]) -> bool:
    texts = [str(t) for t in snapshot.get("texts", []) if isinstance(t, str)]
    joined_lower = "\n".join(texts).lower()
    return any(tok in joined_lower for tok in _RECAPTCHA_UNREACHABLE_MARKERS)


def _project_route(snap: Mapping[str, Any]) -> tuple[str, str | None] | None:
    # Chromium 的地址栏会省略 HTTPS，显式 HTTP 与非官方路径均不能作为归属证据。
    route = re.fullmatch(
        r"(?:https://)?flow\.google\.com/project/([A-Za-z0-9_-]+)(?:/edit/([A-Za-z0-9_-]+))?/?(?:[?#][^\s]*)?",
        snap.get("address_url", ""),
    )
    return (route[1], route[2]) if route else None


def _editor_duration_matches(
    snap: Mapping[str, Any],
    duration: int,
    *,
    allow_edit_duration: bool = False,
    video_mode: str | None = None,
    source_duration_ms: int | None = None,
) -> bool:
    # 老版快照只有八秒布尔证据，不能把缺少证据解释成十五秒。
    observed = snap.get("video_duration_seconds", 8 if snap.get("eight_seconds") is True else None)
    if isinstance(observed, bool) or not isinstance(observed, int):
        return False
    if video_mode == "extend":
        if isinstance(duration, bool) or not isinstance(duration, int) or not (1 <= duration <= 15):
            return False
        min_source_sec = (
            max(duration, (source_duration_ms + 500) // 1000)
            if isinstance(source_duration_ms, int)
            and not isinstance(source_duration_ms, bool)
            and source_duration_ms > 0
            else duration
        )
        return min_source_sec < observed <= 30
    if allow_edit_duration or video_mode == "edit":
        if isinstance(duration, bool) or not isinstance(duration, int) or not (1 <= duration <= 15):
            return False
        if not (1 <= observed <= 15):
            return False
        if (
            isinstance(source_duration_ms, int)
            and not isinstance(source_duration_ms, bool)
            and 1 <= source_duration_ms <= MAX_SOURCE_VIDEO_DURATION_MS
        ):
            # 播放器总时长为整秒显示（截断或四舍五入），非整秒源片允许落在对应整秒读数区间内。
            lo = max(1, (source_duration_ms - 250) // 1000)
            hi = min(15, (source_duration_ms + 750) // 1000)
            return lo <= observed <= hi
        return observed == duration
    return duration in (8, 15) and observed == duration and not (duration == 15 and snap.get("eight_seconds"))


def _editor_history_matches(snap: Mapping[str, Any], prompt: str) -> bool:
    entries = snap.get("history_texts")
    if not isinstance(entries, list) or not all(isinstance(entry, str) for entry in entries):
        return False
    if prompt in entries:
        return True
    # 网页可能折叠换行。只比较单条完整正文，不合并相邻历史，也不删除词间空白。
    words = prompt.split()
    return bool(words) and sum(entry.split() == words for entry in entries) == 1


def _video_tile_id(prompt: str) -> str:
    return f"tile-{hashlib.sha256(prompt.encode()).hexdigest()[:16]}-1"


def _checked_pre_click_card_ids(snap: Mapping[str, Any], expected_tile_id: str | None, prompt: str) -> list[str]:
    ids = [c["card_id"] for c in snap["cards"] if isinstance(c, Mapping) and isinstance(c.get("card_id"), str)]
    # 同名卡的序号取决于网格顺序，无法用序号证明哪张是本次新片。
    if expected_tile_id:
        words = prompt.split()
        if any(cid.startswith(expected_tile_id[:-1]) for cid in ids) or any(
            isinstance(c, Mapping) and c.get("is_grid_tile") and isinstance(c.get("name"), str)
            and c["name"].split() == words for c in snap["cards"]
        ):
            raise UiDriverError("CONFLICT", not_submitted=True)
    return ids


def _video_receipt_matches(meta: Mapping[str, Any], prompt: str) -> bool:
    expected = _video_tile_id(prompt)
    bound = meta.get("task_id")
    return bool(bound and (bound == expected or (
        meta.get("expected_tile_id") == expected and meta.get("verified_asset_id") and bound == meta.get("verified_tile_id")
    )))


def _url_matches_channel(current_url: str, target_url: str) -> bool:
    raw = current_url.strip()
    if not raw:
        return False
    if "://" not in raw:
        raw = f"https://{raw}"
    cur = urllib.parse.urlsplit(raw)
    tgt = urllib.parse.urlsplit(target_url)
    # Chromium 地址栏会省略前导 https:// 与 www.（例如 https://www.flowmusic.app/ 在无障碍树里显示为 flowmusic.app）。
    if cur.netloc.lower().removeprefix("www.") != tgt.netloc.lower().removeprefix("www."):
        return False
    tgt_path = tgt.path.rstrip("/")
    if not tgt_path:
        return True
    return cur.path == tgt_path or cur.path.startswith(f"{tgt_path}/")


def _is_google_auth_url(current_url: str) -> bool:
    raw = current_url.strip()
    if not raw:
        return False
    if "://" not in raw:
        raw = f"https://{raw}"
    parsed = urllib.parse.urlsplit(raw)
    host = (parsed.hostname or parsed.netloc).lower()
    path = parsed.path.lower()
    return (
        host == "accounts.google.com"
        or host.endswith(".accounts.google.com")
        or "/servicelogin" in path
        or "/signin" in path
    )


def _is_flow_marketing_or_signed_out_home(
    snap: Mapping[str, Any],
    *,
    channel: str,
    base_url: str,
) -> bool:
    """Detect Flow official signed-out marketing landing page without mistaking real logged-in Flow home."""
    if channel != "flow_video" or base_url != FLOW_VIDEO_URL:
        return False
    raw_url = str(snap.get("address_url") or "").strip()
    if not re.fullmatch(r"(?:https://)?flow\.google\.com/?(?:[?#][^\s]*)?", raw_url):
        return False
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    # 有真实创作框、设置触发器、生成按钮、项目卡或已登录入口时，绝不误判为营销未登录首页。
    if (
        _find_matching_prompt_entries(controls)
        or _find_settings_trigger_button(controls)[1]
        or _is_settings_popover_open(snap)
        or _find_generate_control(snap, allow_disabled=True) is not None
        or int(snap.get("skipped_grid_tiles") or 0) > 0
        or any(isinstance(c, Mapping) and c.get("is_grid_tile") for c in snap.get("cards", []))
    ):
        return False
    if any(
        c.get("role") in ("button", "push button", "link")
        and any(
            kw in f"{c.get('name', '')} {c.get('text', '')}".strip().lower()
            for kw in ("新建项目", "new project", "create project", "创建项目", "账号详情", "account details", "google 账号", "google account")
        )
        for c in controls
    ):
        return False
    if snap.get("marketing_landing") is True:
        return True
    texts_lower = "\n".join(str(t) for t in snap.get("texts", []) if isinstance(t, str)).lower()
    has_explicit_cta = any(
        c.get("role") in ("button", "push button", "link")
        and any(
            kw in f"{c.get('name', '')} {c.get('text', '')}".strip().lower()
            for kw in (
                "create with google flow",
                "使用 google flow 开启创作",
                "使用 google flow 创建",
                "使用 google flow 创作",
                "sign in",
                "log in",
                "sign in with google",
                "登录",
                "使用 google 账号登录",
            )
        )
        for c in controls
    )
    has_signed_out_hint = any(
        tok in texts_lower
        for tok in ("signed out", "sign in to continue", "log in to continue", "choose an account", "账号已退出", "请先登录")
    )
    return has_explicit_cta or has_signed_out_hint


def resolve_target_model_labels(channel: str, model_id: str) -> tuple[str, ...]:
    """Validate requested `model_id` against retired models and return required visible UI labels."""
    norm = model_id.strip().lower()
    if not norm:
        raise UiDriverError("INVALID_INPUT", not_submitted=True)
    if any(ret in norm for ret in _RETIRED_MODEL_PATTERNS):
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
    if "lite" in norm:
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    if channel == "flow_video":
        if norm not in FLOW_VIDEO_MODEL_IDS:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        return _VIDEO_MODEL_DISPLAY_TARGETS[norm]
    if channel == "flow_music":
        if norm not in FLOW_MUSIC_MODEL_IDS:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        return _MUSIC_MODEL_DISPLAY_TARGETS[norm]
    raise UiDriverError("INVALID_INPUT", not_submitted=True)


def verify_active_model_in_snapshot(
    snapshot: Mapping[str, Any],
    *,
    channel: str,
    model_id: str,
) -> str:
    """Verify the visible Settings / composer active model matches `model_id` and is NEVER a `Lite` substitute."""
    acceptable = resolve_target_model_labels(channel, model_id)
    controls = [c for c in snapshot.get("controls", []) if isinstance(c, Mapping)]
    texts = [str(t) for t in snapshot.get("texts", []) if isinstance(t, str)]

    # 1) 检查处于选中态的模型选项控件：若当前选中的是 Lite 或已退役/即将停用模型，立即拦截
    for ctrl in controls:
        states = set(ctrl.get("states", []))
        if not ({"selected", "checked", "pressed"} & states):
            continue
        label = f"{ctrl.get('name', '')} {ctrl.get('text', '')}".strip()
        low = label.lower()
        if any(k in low for k in ("omni", "veo", "lyria")):
            if _is_disallowed_model_label(low):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            for want in acceptable:
                if want in low:
                    return label

    # 2) 检查提示框 / Settings 按钮或状态栏上的当前活动模型标识（如 "Model: Omni 1.2 Flash"）
    candidates = [
        *[f"{c.get('name', '')} {c.get('text', '')}".strip() for c in controls if c.get("role") in ("button", "push button", "combo box")],
        *texts,
    ]
    for line in candidates:
        low = line.lower()
        if not any(k in low for k in ("omni", "veo", "lyria", "model")):
            continue
        if any(
            marker in low
            for marker in ("active model", "current model", "selected model", "model:", "模型:", "模型：")
        ):
            if _is_disallowed_model_label(low):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        if channel == "flow_music" and not re.match(
            r"^(?:(?:(?:active|current|selected)\s+)?model|(?:当前|已选)?模型)(?:\s*[:：]\s*|\s+)lyria\b", low
        ):
            continue
        for want in acceptable:
            if want in low and not _is_disallowed_model_label(low):
                return line

    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)


def check_auth_and_region_gates(snapshot: Mapping[str, Any], *, not_submitted: bool) -> None:
    """Fail-fast on Google sign-in walls, account chooser, interactive CAPTCHAs, Google One opt-in, or region blocks."""
    address_url = str(snapshot.get("address_url") or "")
    if _is_google_auth_url(address_url):
        raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)

    texts = [str(t) for t in snapshot.get("texts", []) if isinstance(t, str)]
    controls = [c for c in snapshot.get("controls", []) if isinstance(c, Mapping)]
    joined_lower = "\n".join(texts).lower()

    auth_triggers = (
        "signed out",
        "choose an account",
        "verify it's you",
        "confirm you're not a robot",
        "i'm not a robot",
        "complete the captcha",
        "solve the captcha",
        "security check",
        "enable google one benefits",
        "opt in to google one benefits",
        "sign in to continue",
        "log in to continue",
        "complete the recaptcha",
        "solve the recaptcha",
        "账号已退出",
        "请先登录",
        "进行人机身份验证",
        "验证您不是机器人",
        "请完成 recaptcha",
        "完成 recaptcha",
    )
    if any(tok in joined_lower for tok in auth_triggers):
        raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)

    has_interactive_recaptcha_control = any(
        c.get("role") in ("check box", "internal frame", "iframe")
        and not ({"invisible", "hidden"} & set(c.get("states", [])))
        and "recaptcha" in f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".lower()
        for c in controls
    )
    if has_interactive_recaptcha_control:
        raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)

    has_prompt_entry = bool(_find_matching_prompt_entries(controls)) or (
        _parse_flow_music_url(address_url)[0] and _find_music_chat_entry(snapshot) is not None
    )
    non_disclaimer_lower = _STATIC_RECAPTCHA_DISCLAIMER_RE.sub("", joined_lower)
    if "recaptcha" in non_disclaimer_lower and not has_prompt_entry:
        raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)

    has_login_cta = any(
        c.get("role") in ("button", "push button", "link")
        and any(
            kw in f"{c.get('name', '')} {c.get('text', '')}".lower()
            for kw in (
                "sign in",
                "log in",
                "sign in with google",
                "get started",
                "create with google flow",
                "使用 google flow 开启创作",
                "使用 google flow 创建",
                "使用 google flow 创作",
                "登录",
            )
        )
        for c in controls
    )
    if has_login_cta and not has_prompt_entry:
        raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)

    region_triggers = (
        "not available in your country",
        "isn't available in your country",
        "not available in your region",
        "unsupported region",
        "当前地区不支持",
        "所在地区暂不可用",
    )
    if any(tok in joined_lower for tok in region_triggers):
        raise UiDriverError("REGION_UNSUPPORTED", not_submitted=not_submitted)


def _find_generate_control(snapshot: Mapping[str, Any], *, allow_disabled: bool = False) -> Mapping[str, Any] | None:
    card_controls = {i for card in snapshot.get("cards", []) for i in card.get("control_indices", [])}
    fallback = None
    for ctrl in snapshot.get("controls", []):
        if not isinstance(ctrl, Mapping) or ctrl.get("role") not in ("button", "push button"):
            continue
        if ctrl.get("index") in card_controls:
            continue
        if not allow_disabled and not {"enabled", "sensitive"}.issubset(ctrl.get("states", [])):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        label = f"{name_low} {ctrl.get('text', '')}".strip().lower()
        if any(bad in label for bad in ("download", "创建集合", "创建工具", "create with google flow", "设置触发器")):
            continue
        if name_low == "开始生成":
            return ctrl
        if fallback is None and any(kw in label for kw in ("generate", "create", "生成", "制作")):
            fallback = ctrl
    return fallback


def _unpriced_music_button(snapshot: Mapping[str, Any], button: Mapping[str, Any] | None) -> bool:
    # 只接受会员 Compose 页明确的空价按钮。套餐、下载价和无法识别的价格不能退化成免核价。
    return bool(
        button and str(button.get("name", "")).strip() == "Generate"
        and str(button.get("text", "")).strip() in ("", "Generate")
        and not str(button.get("description", "")).strip()
        and any(str(t).strip() == "MEMBER" for t in snapshot.get("texts", ()))
        and any(c.get("role") == "entry" and c.get("name") == "Sound description"
                and "enabled" in c.get("states", ()) for c in snapshot.get("controls", ()))
    )


def _music_generation_credits(button: Mapping[str, Any]) -> int | float | None:
    prices = set()
    generation_action = False
    excluded_markers = (*_MUSIC_NON_OPERATION_MARKERS, "download price", "download cost", "download fee",
                        "下载价格", "下载费用", "下载成本", "下载消耗")
    for field in ("name", "text", "description"):
        label = str(button.get(field, "")).strip().lower()
        if any(marker in label for marker in excluded_markers):
            return None
        action = _MUSIC_GENERATE_ACTION_RE.match(label)
        cost_text = label[action.end():] if action else label
        cost_text = cost_text.strip().removeprefix("- ").strip(" \t\n:：·—–|()（）")
        cost = _MUSIC_OPERATION_COST_RE.fullmatch(cost_text)
        if field != "description" and action and (not cost_text or cost):
            generation_action = True
        if cost and (action or cost["label"]):
            prices.add(_parse_credit_number(cost["credits"]))
    return prices.pop() if generation_action and len(prices) == 1 else None


def _video_generation_credits(
    texts: list[str], controls: list[Mapping[str, Any]], observed_balance: int | float | None,
) -> int | float | None:
    has_cost_context = any(any(mk in t.lower() for mk in _COST_CONTEXT_MARKERS) for t in texts)

    credits: int | float | None = None
    for ctrl in controls:
        if ctrl.get("role") not in ("button", "push button"):
            continue
        label = f"{ctrl.get('name', '')} {ctrl.get('text', '')} {ctrl.get('description', '')}".strip()
        low = label.lower()
        if any(bad in low for bad in _APPROX_BUNDLE_MARKERS) or any(bal in low for bal in _BALANCE_EXCLUDE_MARKERS):
            continue
        for pat in _GENERATE_COST_PATTERNS:
            m = pat.search(label)
            if m:
                credits = _parse_credit_number(m.group(1))
                break
        if credits is not None:
            break

    # 真实 Flow 设置弹层：在「生成将消耗」/「This generation will cost」语境下读取 link/button 的点数标签（如 `24 个点数`）
    if credits is None and has_cost_context:
        for ctrl in controls:
            if ctrl.get("role") not in ("link", "button", "push button"):
                continue
            for cand in (str(ctrl.get("name", "")).strip(), str(ctrl.get("text", "")).strip()):
                if not cand:
                    continue
                low = cand.lower()
                if any(bad in low for bad in _APPROX_BUNDLE_MARKERS) or any(bal in low for bal in _BALANCE_EXCLUDE_MARKERS):
                    continue
                m = _CONTEXT_COST_CHIP_RE.match(cand)
                if m:
                    val = _parse_credit_number(m.group(1))
                    if observed_balance is None or val != observed_balance:
                        credits = val
                        break
            if credits is not None:
                break

    if credits is None:
        for text in texts:
            low = text.lower()
            if any(bad in low for bad in _APPROX_BUNDLE_MARKERS):
                continue
            if any(bal_kw in low for bal_kw in _BALANCE_EXCLUDE_MARKERS):
                continue
            for pat in _GENERATE_COST_PATTERNS:
                m = pat.search(text)
                if m:
                    credits = _parse_credit_number(m.group(1))
                    break
            if credits is not None:
                break

    if credits is None:
        chip_re = _CONTEXT_COST_CHIP_RE if has_cost_context else _STANDALONE_CREDIT_CHIP_RE
        for text in texts:
            low = text.lower()
            if any(bad in low for bad in _APPROX_BUNDLE_MARKERS) or any(bal in low for bal in _BALANCE_EXCLUDE_MARKERS):
                continue
            m = chip_re.match(text)
            if m:
                val = _parse_credit_number(m.group(1))
                if observed_balance is None or val != observed_balance:
                    credits = val
                    break

    return credits


def extract_verifiable_quote(
    snapshot: Mapping[str, Any],
    *,
    channel: str,
    model_id: str,
    verified_model_label: str | None = None,
) -> dict[str, Any]:
    """Parse real total operation credits, active model, balance, and output count from visible UI.

    Strictly rejects approximate/monthly plan strings (e.g. "~6000 songs") and Lite/retired model spoofing.
    """
    check_auth_and_region_gates(snapshot, not_submitted=True)
    texts = [str(t) for t in snapshot.get("texts", []) if isinstance(t, str)]
    controls = [c for c in snapshot.get("controls", []) if isinstance(c, Mapping)]

    if verified_model_label is None:
        verified_model = verify_active_model_in_snapshot(snapshot, channel=channel, model_id=model_id)
    else:
        resolve_target_model_labels(channel, model_id)
        if _is_disallowed_model_label(verified_model_label):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        for ctrl in controls:
            states = set(ctrl.get("states", []))
            if not ({"selected", "checked", "pressed"} & states):
                continue
            label = f"{ctrl.get('name', '')} {ctrl.get('text', '')}".strip()
            low = label.lower()
            if any(k in low for k in ("omni", "veo", "lyria")) and _is_disallowed_model_label(low):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        verified_model = verified_model_label

    observed_balance = _extract_observed_balance(snapshot)
    if channel == "flow_music":
        button = _find_generate_control(snapshot)
        if button is None:
            # 空提示框的生成按钮可能尚未启用，但按钮上的明确总价仍可用于报价。
            button = _find_generate_control(snapshot, allow_disabled=True)
        credits = _music_generation_credits(button) if button is not None else None
    else:
        credits = _video_generation_credits(texts, controls, observed_balance)
    if credits is None and not (channel == "flow_music" and _unpriced_music_button(snapshot, button)):
        raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)

    observed_outputs: int | None = None
    for ctrl in controls:
        states = set(ctrl.get("states", []))
        if ({"selected", "checked", "pressed"} & states) and ctrl.get("role") in (
            "radio button",
            "toggle button",
            "menu item",
            "list item",
            "page tab",
            "button",
            "push button",
        ):
            name_str = str(ctrl.get("name", "")).strip()
            text_str = str(ctrl.get("text", "")).strip()
            for cand in (name_str, text_str):
                xm = _EXACT_OUTPUT_X_RE.match(cand)
                if xm:
                    observed_outputs = int(xm.group(1))
                    break
            if observed_outputs is not None:
                break
            label = f"{name_str} {text_str}"
            for pat in _OUTPUT_COUNT_PATTERNS:
                m = pat.search(label)
                if m:
                    observed_outputs = int(m.group(1))
                    break
        if observed_outputs is not None:
            break

    # 兜底：从设置触发器摘要 `(\d+\s*秒|\d+s)\s*x([1-8])` 读取当前输出份数
    if observed_outputs is None:
        for ctrl in controls:
            name_low = str(ctrl.get("name", "")).strip().lower()
            if "设置触发器" in name_low or "settings trigger" in name_low:
                m = _TRIGGER_SUMMARY_OUTPUT_RE.search(str(ctrl.get("text", "")))
                if m:
                    observed_outputs = int(m.group(1))
                    break

    if observed_outputs is None:
        for text in texts:
            tm = _TRIGGER_SUMMARY_OUTPUT_RE.search(text)
            if tm:
                observed_outputs = int(tm.group(1))
                break
            for pat in _OUTPUT_COUNT_PATTERNS:
                m = pat.search(text)
                if m:
                    observed_outputs = int(m.group(1))
                    break
            if observed_outputs is not None:
                break

    return {
        "credits": credits,
        "observed_balance": observed_balance,
        "observed_output_count": observed_outputs,
        "verified_model_label": verified_model,
    }


def _classify_failure_code(texts: list[str], *, exclude_unreachable_banner: bool = False) -> str | None:
    filtered: list[str] = []
    for raw in texts:
        low = raw.strip().lower()
        if not low:
            continue
        if any(benign in low for benign in _BENIGN_DISCLAIMER_MARKERS):
            continue
        if any(marker in low for marker in _TRANSIENT_MEDIA_LOAD_FAILURE_MARKERS):
            continue
        if exclude_unreachable_banner and any(banner in low for banner in _RECAPTCHA_UNREACHABLE_MARKERS):
            continue
        filtered.append(low)
    if not filtered:
        return None
    joined_lower = "\n".join(filtered)
    if any(tok in joined_lower for tok in _POLICY_BLOCKED_MARKERS):
        return "POLICY_BLOCKED"
    if any(tok in joined_lower for tok in _RATE_LIMITED_MARKERS):
        return "RATE_LIMITED"
    if any(tok in joined_lower for tok in _VERIFICATION_REJECTED_MARKERS):
        return "PROVIDER_REJECTED"
    if any(tok in joined_lower for tok in _GENERATION_FAILED_MARKERS):
        return "GENERATION_FAILED"
    return None


def _classify_strong_failed_grid_tile(card: Mapping[str, Any]) -> str | None:
    """Strictly identify a terminal Flow video failed grid tile with explicit failure + policy/refund signals.

    Excludes the tile's own short auto-title so prompt wording never triggers false positives, and strictly
    rejects transient preview load errors ('视频加载失败'), in-progress tiles, or cards with video thumbnails.
    """
    if card.get("is_grid_tile") is not True or card.get("video_thumbnail") is not False:
        return None
    card_name = str(card.get("name") or "").strip()
    status_texts: list[str] = []
    skipped_title = False
    for raw in card.get("texts", ()):
        if not isinstance(raw, str):
            continue
        piece = raw.strip()
        if not piece:
            continue
        if card_name and not skipped_title and piece == card_name:
            skipped_title = True
            continue
        status_texts.append(piece)
    if not status_texts:
        return None
    joined_lower = "\n".join(status_texts).lower()
    if any(marker in joined_lower for marker in _TRANSIENT_MEDIA_LOAD_FAILURE_MARKERS):
        return None
    if any(tok in joined_lower for tok in _IN_PROGRESS_TILE_MARKERS) or any(
        _PERCENT_PROGRESS_RE.fullmatch(t) for t in status_texts
    ):
        return None
    if not any(t.lower() in _EXPLICIT_FAILED_TILE_HEADINGS for t in status_texts):
        return None
    fail_code = _classify_failure_code(status_texts, exclude_unreachable_banner=False)
    if fail_code == "POLICY_BLOCKED":
        return "POLICY_BLOCKED"
    if fail_code == "PROVIDER_REJECTED" and any(mk in joined_lower for mk in _REFUND_NOTICE_MARKERS):
        return "PROVIDER_REJECTED"
    return None


def _inspect_prompt_box_state(snap: Mapping[str, Any]) -> dict[str, Any]:
    """Inspect prompt box draft, chips, clear button, and blocking overlays strictly within `flow-base-prompt-box`."""
    controls = [c for c in snap.get("controls", ()) if isinstance(c, Mapping)]
    prompt_entries: list[Mapping[str, Any]] = []
    other_draft_present = False
    chip_buttons: list[Mapping[str, Any]] = []
    chip_named_buttons: list[Mapping[str, Any]] = []
    clear_buttons: list[Mapping[str, Any]] = []
    picker_open = False

    for ctrl in controls:
        if ctrl.get("in_grid") or ctrl.get("in_menu"):
            continue
        states = set(ctrl.get("states", ()))
        if {"hidden", "invisible"} & states:
            continue
        role = ctrl.get("role")
        name = str(ctrl.get("name") or "").strip()
        name_low = name.casefold()
        text = str(ctrl.get("text") or "").strip()
        desc = str(ctrl.get("description") or "").strip()
        if role == "list item" and _looks_like_media_picker_list_item(ctrl):
            picker_open = True
        if role in ("entry", "text") and "sensitive" in states:
            if ctrl.get("in_prompt_box") is True and "multi line" in states:
                prompt_entries.append(ctrl)
            elif "editable" in states and not (
                "single line" in states
                and any(bad in name_low for bad in ("address and search bar", "地址和搜索栏", "可编辑文本", "editable text", "搜索", "search"))
            ):
                if ctrl.get("has_draft") or text.strip(" \n\t\r\ufffc\u200b"):
                    other_draft_present = True
        if ctrl.get("in_prompt_box") is True and role in ("button", "push button"):
            if name_low in _PROMPT_BOX_ASSET_CHIP_NAMES:
                chip_named_buttons.append(ctrl)
                if "enabled" in states and ctrl.get("has_prompt_asset_image") is True:
                    chip_buttons.append(ctrl)
            if (
                "enabled" in states
                and name_low in _CLEAR_PROMPT_MARKERS
                and "sensitive" in states
                and (not desc or desc.casefold() in _CLEAR_PROMPT_MARKERS)
                and not any(bad in text.strip(" \n\t\r\ufffc\u200b").lower() for bad in _DANGEROUS_TILE_ACTION_MARKERS)
            ):
                clear_buttons.append(ctrl)

    slots = _inspect_composer_media_slots(snap)
    remove_slot_count = len(slots["first_frame_slots"]) + len(slots["last_frame_slots"]) + len(slots["reference_slots"])
    has_blocking_overlay = (
        bool(snap.get("doc_busy"))
        or bool(snap.get("file_dialogs"))
        or bool(snap.get("has_open_dialog"))
        or _is_global_flow_settings_open(snap)
        or _has_flow_agent_settings_panel(snap)
        or any(c.get("in_menu") for c in controls)
        or picker_open
    )
    entry = prompt_entries[0] if len(prompt_entries) == 1 else None
    is_blank = (
        not has_blocking_overlay
        and entry is not None
        and not other_draft_present
        and entry.get("has_draft") is False
        and not str(entry.get("text") or "").strip(" \n\t\r\ufffc\u200b")
        and not entry.get("draft_sha256")
        and len(chip_buttons) == 0
        and len(chip_named_buttons) == 0
        and len(clear_buttons) == 0
        and remove_slot_count == 0
    )
    return {
        "has_blocking_overlay": has_blocking_overlay,
        "entry": entry,
        "prompt_entry_count": len(prompt_entries),
        "other_draft_present": other_draft_present,
        "chip_count": len(chip_buttons),
        "chip_named_count": len(chip_named_buttons),
        "clear_buttons": clear_buttons,
        "remove_slot_count": remove_slot_count,
        "is_blank": is_blank,
    }


def _load_verified_failure(
    meta_record: Mapping[str, Any] | None,
    *,
    attempt_id: str,
    explicit_task_id: str | None,
    prompt: str | None,
) -> dict[str, Any] | None:
    """Validate persisted verified-failure evidence before reusing it in `query` or `cancel`."""
    if not isinstance(meta_record, Mapping) or meta_record.get("submitted") is not True:
        return None
    vf = meta_record.get("verified_failure")
    if not isinstance(vf, Mapping):
        return None
    if vf.get("attempt_id") != attempt_id or vf.get("verified_via") != "reuse_prompt":
        return None
    project_id = vf.get("project_id")
    card_id = vf.get("card_id")
    code = vf.get("code")
    prompt_sha256 = vf.get("prompt_sha256")
    expected_tile_id = vf.get("expected_tile_id")
    if (
        not isinstance(project_id, str)
        or not project_id
        or meta_record.get("project_id") != project_id
        or not isinstance(card_id, str)
        or OPAQUE_ID_RE.fullmatch(card_id) is None
        or meta_record.get("task_id") != card_id
        or explicit_task_id not in (None, card_id)
        or not isinstance(code, str)
        or code not in ("POLICY_BLOCKED", "PROVIDER_REJECTED")
        or not isinstance(prompt_sha256, str)
        or SHA256_HEX_RE.fullmatch(prompt_sha256) is None
        or not isinstance(expected_tile_id, str)
        or meta_record.get("expected_tile_id") != expected_tile_id
    ):
        return None
    if prompt is not None:
        stripped = prompt.strip()
        if (
            not stripped
            or _video_tile_id(prompt) != expected_tile_id
            or hashlib.sha256(stripped.encode("utf-8")).hexdigest() != prompt_sha256
        ):
            return None
    return dict(vf)


def _detect_post_click_page_failure(
    snap: Mapping[str, Any],
    meta_record: Mapping[str, Any] | None,
) -> str | None:
    """Detect newly appeared page-level failure toast/alert after click when no receipt card exists.

    Strictly compares against local `pre_click_texts` and excludes the persistent reCAPTCHA-unreachable
    banner so slow card rendering or the pre-existing banner alone never false-fails a submitted attempt.
    """
    if meta_record is None:
        return None
    pre_raw = meta_record.get("pre_click_texts")
    if not isinstance(pre_raw, list):
        return None
    pre_set = {str(t).strip() for t in pre_raw if isinstance(t, str) and t.strip()}
    if not pre_set:
        return None
    card_texts = {
        t.strip() for card in snap.get("cards", [])
        for t in (card.get("name", ""), *card.get("texts", [])) if isinstance(t, str)
    }
    prompt_raw = meta_record.get("prompt_snippet")
    prompt_snippet = prompt_raw.strip() if isinstance(prompt_raw, str) else ""
    new_texts = [
        t.strip()
        for t in snap.get("texts", [])
        if isinstance(t, str)
        and t.strip()
        and t.strip() not in pre_set
        and t.strip() not in card_texts
        and (not prompt_snippet or t.strip() != prompt_snippet)
    ]
    return _classify_failure_code(new_texts, exclude_unreachable_banner=True)


def _has_post_click_bind_ambiguity(snap: Mapping[str, Any], meta_record: Mapping[str, Any]) -> bool:
    """判断点击后快照是否存在多张新卡或同前缀冲突歧义，存在歧义时禁止追加慢页补扫。"""
    before = meta_record.get("pre_click_card_ids")
    if not isinstance(before, list) or not all(
        isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in before
    ):
        return False
    pre_ids = set(before)
    cards = [c for c in snap.get("cards", []) if isinstance(c, Mapping) and isinstance(c.get("card_id"), str)]
    expected = meta_record.get("expected_tile_id")
    if expected and meta_record.get("project_id") and any(c.get("is_grid_tile") for c in cards):
        prefix = expected[:-1]
        if any(cid.startswith(prefix) for cid in pre_ids):
            return True
        matches = [c for c in cards if c.get("is_grid_tile") and c["card_id"].startswith(prefix)]
        return len(matches) > 1 or (len(matches) == 1 and matches[0]["card_id"] != expected)
    new_cards = [c for c in cards if OPAQUE_ID_RE.fullmatch(c["card_id"]) and c["card_id"] not in pre_ids]
    return len(new_cards) > 1


def inspect_card_status(
    card: Mapping[str, Any],
    all_controls: list[Mapping[str, Any]],
    *,
    formats: tuple[str, ...] = (),
    page_url: str = "",
) -> dict[str, Any]:
    """Classify status strictly within ONE bound receipt card (never mixing across unrelated cards)."""
    if card.get("receipt_incomplete"):
        return {"state": "unknown", "code": None, "download_controls": []}
    texts = [str(t) for t in card.get("texts", []) if isinstance(t, str)]
    joined_lower = "\n".join(texts).lower()
    indices = [int(i) for i in card.get("control_indices", []) if isinstance(i, int) and 0 <= int(i) < len(all_controls)]
    card_controls = [all_controls[i] for i in indices]

    fail_code = _classify_failure_code(texts, exclude_unreachable_banner=False)
    if fail_code is None and any(t.strip().lower() in ("失败", "failed") for t in texts):
        fail_code = "GENERATION_FAILED"
    if fail_code is not None:
        return {"state": "failed", "code": fail_code, "download_controls": []}

    if _receipt_has_unassigned_fee(texts):
        return {"state": "unknown", "code": None, "download_controls": []}

    dl_controls = []
    if not card.get("is_grid_tile") and page_url:
        for ctrl in card_controls:
            name = ctrl.get("name", "").casefold()
            for fmt in formats:
                if (name in _RECEIPT_LABELS[fmt] and not ctrl.get("in_grid")
                        and ctrl.get("role") in ("button", "push button", "link", "menu item")
                        and {"enabled", "sensitive"} <= set(ctrl["states"])
                        and all(ctrl.get(key, "").strip().casefold() in ("", name) for key in ("text", "description"))):
                    dl_controls.append({**ctrl, "receipt_id": card["card_id"], "receipt_url": page_url, "format": fmt})
    if len(dl_controls) == 1:
        return {"state": "succeeded", "code": None, "download_controls": dl_controls}

    if any(
        tok in joined_lower
        for tok in ("generating", "creating", "queued", "rendering", "in progress", "submitted", "生成中", "排队中", "渲染中")
    ):
        return {"state": "submitted", "code": None, "download_controls": []}

    return {"state": "unknown", "code": None, "download_controls": []}


def _card_matches_prompt(card: Mapping[str, Any], snippet: str) -> bool:
    name = card.get("name", "")
    labels = (name, *card.get("texts", []))
    if card.get("is_grid_tile"):
        labels = (name,)  # 网格卡的名称就是该卡的提示，卡内错误和按钮文案不属于提示。
    wanted = snippet.strip().casefold()
    for label in labels:
        prompt = re.sub(r"^(?:prompt|提示词)\s*[:：]\s*", "", label.strip().casefold())
        if prompt == wanted or (len(snippet) == _PROMPT_SNIPPET_LENGTH and prompt.startswith(wanted)):
            return True
    return False


def _extract_observed_balance(snapshot: Mapping[str, Any]) -> int | float | None:
    for text in snapshot.get("texts", []):
        if not isinstance(text, str) or any(bad in text.lower() for bad in _APPROX_BUNDLE_MARKERS):
            continue
        for pat in _BALANCE_PATTERNS:
            m = pat.search(text)
            if m:
                return _parse_credit_number(m.group(1))
    return None


_STDERR_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_STDERR_SECRET_RE = re.compile(
    r"(?:cookie|token|secret|password|authorization|signature)\s*[:=]\s*\S+",
    re.IGNORECASE,
)


def _sanitize_stderr_snippet(raw: str, limit: int = 240) -> str:
    cleaned = _STDERR_URL_RE.sub("<redacted-url>", raw)
    cleaned = _STDERR_SECRET_RE.sub("<redacted>", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > limit:
        return cleaned[:limit] + "..."
    return cleaned


# --- 官方可见媒体挂载（参考图 / 首尾帧）与视频编辑器（编辑 / 延伸）控件识别 -------------------

_MEDIA_CONTROL_EXCLUDED_MARKERS: tuple[str, ...] = (
    "开始生成",
    "生成视频",
    "generate",
    "create",
    "下载",
    "download",
    "删除项目",
    "delete project",
    "账号详情",
    "account",
    "设置触发器",
    "settings trigger",
    "使用新的 flow 智能体",
    "完成场景编辑",
    "save snapshot",
    "保存快照",
    "隐藏历史记录",
    "显示历史记录",
    "hide history",
    "show history",
)
_FRAMES_MODE_MARKERS: tuple[str, ...] = ("首尾帧", "帧转视频", "frames to video", "frames")
_REFERENCE_MODE_MARKERS: tuple[str, ...] = ("参考图", "素材转视频", "成分转视频", "ingredients to video", "ingredients", "reference images")
_FIRST_FRAME_TRIGGER_MARKERS: tuple[str, ...] = (
    "添加首帧", "上传首帧", "选择首帧", "首帧", "起始帧", "开始帧",
    "add start frame", "upload start frame", "start frame", "first frame", "add first frame",
)
_LAST_FRAME_TRIGGER_MARKERS: tuple[str, ...] = (
    "添加尾帧", "上传尾帧", "选择尾帧", "尾帧", "结束帧", "末帧",
    "add end frame", "upload end frame", "end frame", "last frame", "add last frame",
)
_REFERENCE_TRIGGER_MARKERS: tuple[str, ...] = (
    "在提示框中添加素材", "添加参考图", "上传参考图", "添加素材", "添加成分", "添加图片", "上传图片", "添加媒体",
    "add assets to prompt", "add media to prompt", "add ingredients to prompt",
    "add reference", "upload reference", "add ingredient", "add asset", "add image", "upload image", "add media",
)
_UPLOAD_ACTION_MARKERS: tuple[str, ...] = (
    "从设备上传", "从电脑上传", "上传图片", "上传视频", "上传文件", "上传素材", "上传",
    "upload from device", "upload from computer", "upload image", "upload video", "upload file", "upload asset", "upload",
)
_FIRST_FRAME_REMOVE_MARKERS: tuple[str, ...] = (
    "移除首帧", "删除首帧", "清除首帧", "替换首帧", "移除起始帧", "移除开始帧",
    "remove start frame", "remove first frame", "clear start frame", "clear first frame", "replace start frame",
)
_LAST_FRAME_REMOVE_MARKERS: tuple[str, ...] = (
    "移除尾帧", "删除尾帧", "清除尾帧", "替换尾帧", "移除结束帧", "移除末帧",
    "remove end frame", "remove last frame", "clear end frame", "clear last frame", "replace end frame",
)
_REFERENCE_REMOVE_MARKERS: tuple[str, ...] = (
    "移除参考图", "删除参考图", "移除素材", "移除成分", "移除图片", "移除媒体", "移除附件",
    "remove reference", "delete reference", "remove ingredient", "remove asset", "remove image", "remove media",
)
_UPLOAD_IN_PROGRESS_MARKERS: tuple[str, ...] = (
    "正在上传", "上传中", "正在处理媒体", "uploading", "processing upload", "uploading media",
)
_UPLOAD_ERROR_MARKERS: tuple[str, ...] = (
    "上传失败", "不支持的文件", "不支持的格式", "文件过大", "无法上传",
    "upload failed", "failed to upload", "unsupported file", "unsupported format", "file too large", "invalid file",
)
_VIDEO_UPLOAD_TRIGGER_MARKERS: tuple[str, ...] = (
    "上传视频", "导入视频", "在提示框中添加素材", "添加媒体", "添加素材", "上传素材", "上传文件", "上传",
    "upload video", "import video", "add assets to prompt", "add media to prompt", "add media", "upload media", "upload",
)
_VIDEO_EDITOR_CHROME_MARKERS: tuple[str, ...] = (
    "完成场景编辑", "保存快照", "隐藏历史记录", "显示历史记录", "添加片段", "描述如何编辑此视频",
    "finish scene editing", "done editing scene", "save snapshot", "hide history", "show history", "add clip",
    "describe how to edit this video",
)
_VIDEO_EDITOR_EDIT_ENTRY_MARKERS: tuple[str, ...] = (
    "描述如何编辑此视频", "describe how to edit this video", "describe how to edit", "编辑此视频",
)
_VIDEO_EDITOR_EDIT_MODE_MARKERS: tuple[str, ...] = (
    "编辑视频", "编辑片段", "编辑", "edit video", "edit clip", "edit",
)
_VIDEO_EDITOR_EXTEND_TRIGGER_MARKERS: tuple[str, ...] = (
    "添加片段", "延伸此视频", "延伸视频", "延长视频", "延伸", "延长", "扩展视频",
    "add clip", "add shot", "extend video", "extend scene", "extend clip", "extend",
)
_VIDEO_EDITOR_EXTEND_ENTRY_MARKERS: tuple[str, ...] = (
    "描述如何延伸此视频", "描述下一片段", "描述新片段", "请描述视频内容", "描述如何编辑此视频",
    "describe how to extend", "describe the next clip", "describe next scene", "describe the video",
)
_STAGED_FILENAME_RE = re.compile(
    r"\b(?:0[0-2]_(?:reference|first_frame|last_frame)_[0-9a-f]{8}(?:_[0-9a-f]{8})?|source_(?:edit|extend)_[0-9a-f]{8})\b",
    re.IGNORECASE,
)
_IMAGE_FILENAME_TOKEN_RE = re.compile(r"\b[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(?:png|jpe?g|webp)\b", re.IGNORECASE)
_PROMPT_BOX_ASSET_CHIP_NAMES: tuple[str, ...] = ("素材", "asset", "ingredient")
_PICKER_ADD_TO_PROMPT_MARKERS: tuple[str, ...] = ("添加到提示", "添加到提示词", "添加到提示框", "add to prompt")
_PICKER_IMAGE_TYPE_MARKERS: tuple[str, ...] = ("图片", "图像", "image", "photo")
_PICKER_NON_IMAGE_TYPE_MARKERS: tuple[str, ...] = ("视频", "video", "音频", "audio", "音乐", "music")
_CLEAR_PROMPT_MARKERS: tuple[str, ...] = ("清除提示", "clear prompt")
_COMPOSER_SLOT_EXCLUDED_MARKERS: tuple[str, ...] = (
    *_MEDIA_CONTROL_EXCLUDED_MARKERS,
    "remove style", "remove lyrics", "移除风格", "移除歌词", "删除风格", "删除歌词",
    "delete project", "删除项目", "删除视频", "delete video", "delete clip", "删除片段",
    *_CLEAR_PROMPT_MARKERS,
)


def _extract_slot_file_tokens(ctrl: Mapping[str, Any]) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Extract filename and staged-stem tokens strictly from one composer slot control (never global texts)."""
    parts: list[str] = []
    for key in ("name", "text", "description"):
        val = ctrl.get(key)
        if isinstance(val, str) and val.strip():
            parts.append(val.strip())
    children = ctrl.get("children_texts")
    if isinstance(children, (list, tuple)):
        for ch in children:
            if isinstance(ch, str) and ch.strip():
                parts.append(ch.strip())
    joined = " ".join(parts)
    filenames: list[str] = []
    seen_fn: set[str] = set()
    for m in _IMAGE_FILENAME_TOKEN_RE.finditer(joined):
        tok = m.group(0).lower()
        if tok not in seen_fn:
            seen_fn.add(tok)
            filenames.append(tok)
    stems: list[str] = []
    seen_st: set[str] = set()
    for m in _STAGED_FILENAME_RE.finditer(joined):
        stem = m.group(0).lower()
        if stem not in seen_st:
            seen_st.add(stem)
            stems.append(stem)
    return tuple(filenames), tuple(stems)


def _slot_file_identity_matches(
    slot: Mapping[str, Any],
    *,
    expected_role: str,
    expected_filename: str | None = None,
    expected_stem: str | None = None,
    expected_sha8: str | None = None,
) -> bool:
    """Require concrete, non-conflicting file identity on the actual composer slot control."""
    if slot.get("role") != expected_role:
        return False
    filenames = tuple(str(x).lower() for x in (slot.get("filenames") or ()) if isinstance(x, str) and x)
    stems = tuple(str(x).lower() for x in (slot.get("staged_stems") or ()) if isinstance(x, str) and x)
    if not filenames and not stems:
        # 槽位控件没有任何文件名/标识证据，无法证明具体挂入哪个文件，严格拒点。
        return False
    if expected_filename is not None or expected_stem is not None:
        want_name = expected_filename.lower() if expected_filename else None
        want_stem = expected_stem.lower() if expected_stem else (
            pathlib.Path(want_name).stem.lower() if want_name else None
        )
        matched = False
        for fn in filenames:
            fn_stem = pathlib.Path(fn).stem.lower()
            if (want_name is not None and fn == want_name) or (want_stem is not None and fn_stem == want_stem):
                matched = True
            else:
                return False
        for st in stems:
            if want_stem is not None and st == want_stem:
                matched = True
            else:
                return False
        return matched

    if not expected_sha8:
        return False
    sha8 = expected_sha8.lower()
    role_suffix = f"_{expected_role}_{sha8}"
    matched = False
    for fn in filenames:
        fn_stem = pathlib.Path(fn).stem.lower()
        if role_suffix in fn_stem or fn_stem == sha8 or fn_stem.endswith(f"_{sha8}"):
            matched = True
        else:
            return False
    for st in stems:
        if role_suffix in st:
            matched = True
        else:
            return False
    return matched


def _ctrl_label_low(ctrl: Mapping[str, Any]) -> str:
    return " ".join(
        str(ctrl.get(k, "")).strip()
        for k in ("name", "text", "description")
        if isinstance(ctrl.get(k), str) and str(ctrl.get(k)).strip()
    ).lower()


def _is_enabled_non_grid_control(ctrl: Mapping[str, Any], roles: tuple[str, ...]) -> bool:
    if ctrl.get("in_grid") or ctrl.get("role") not in roles:
        return False
    states = set(ctrl.get("states", ()))
    if "enabled" not in states:
        return False
    if "showing" in states or "visible" in states:
        return True
    return "enabled" in states


def _classify_upload_error(texts: list[str], controls: list[Mapping[str, Any]]) -> str | None:
    combined = [t for t in texts if isinstance(t, str)]
    combined.extend(_ctrl_label_low(c) for c in controls if not c.get("in_grid"))
    for raw in combined:
        low = raw.lower()
        if any(mk in low for mk in _POLICY_BLOCKED_MARKERS):
            return "POLICY_BLOCKED"
        if any(mk in low for mk in _UPLOAD_ERROR_MARKERS):
            return "INVALID_INPUT"
    return None


def _valid_positive_bbox(raw: Any) -> tuple[int, int, int, int] | None:
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        return None
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in raw):
        return None
    x, y, w, h = int(raw[0]), int(raw[1]), int(raw[2]), int(raw[3])
    if w <= 0 or h <= 0:
        return None
    return (x, y, w, h)


def _snapshot_viewport_bbox(snap: Mapping[str, Any]) -> tuple[int, int, int, int] | None:
    """Compute real visible browser/document viewport bounds from snapshot (never hardcoded)."""
    boxes: list[tuple[int, int, int, int]] = []
    for key in ("doc_bbox", "window_bbox"):
        box = _valid_positive_bbox(snap.get(key))
        if box is not None:
            boxes.append(box)
    if not boxes:
        return None
    left = max(b[0] for b in boxes)
    top = max(b[1] for b in boxes)
    right = min(b[0] + b[2] for b in boxes)
    bottom = min(b[1] + b[3] for b in boxes)
    if left >= right or top >= bottom:
        return (0, 0, 0, 0)
    return (left, top, right - left, bottom - top)


def _card_center_within_viewport(bbox: Any, snap: Mapping[str, Any]) -> bool:
    """Reject degenerate or off-screen candidate centers using real `doc_bbox`/`window_bbox` bounds."""
    valid = _valid_positive_bbox(bbox)
    if valid is None:
        return False
    x, y, w, h = valid
    if x < 0 or y < 0:
        return False
    viewport = _snapshot_viewport_bbox(snap)
    if viewport is None:
        return True
    vx, vy, vw, vh = viewport
    if vw <= 0 or vh <= 0:
        return False
    cx = x + w // 2
    cy = y + h // 2
    return vx <= cx < vx + vw and vy <= cy < vy + vh


def _find_prompt_box_entry_bbox(snap: Mapping[str, Any]) -> tuple[int, int, int, int] | None:
    """Return the bbox of the unique visible prompt entry inside `flow-base-prompt-box` if present."""
    controls = [
        c for c in snap.get("controls", [])
        if isinstance(c, Mapping) and c.get("in_prompt_box") is True and not c.get("in_grid") and not c.get("in_menu")
    ]
    matched = _find_matching_prompt_entries(controls)
    if len(matched) != 1:
        return None
    return _valid_positive_bbox(matched[0].get("bbox"))


def _chip_is_valid_in_prompt_box(
    chip: Mapping[str, Any],
    entry_bbox: tuple[int, int, int, int] | None,
) -> bool:
    if chip.get("slot_kind") != "prompt_box_asset_chip":
        return False
    bbox = _valid_positive_bbox(chip.get("bbox"))
    if bbox is None:
        return False
    if entry_bbox is not None:
        _, cy, _, _ = bbox
        _, ey, _, _ = entry_bbox
        # 实测已挂“素材”chip 始终位于 flow-base-prompt-box 输入框上方；填词撑高提示框会一起平移 y，但 cy < ey 恒成立。
        if cy >= ey:
            return False
    return True


def _matches_picker_image_filename(raw: str, *, filename: str, stem: str) -> tuple[bool, str]:
    """Require exact boundary-delimited filename or bare stem (rejecting wrong extension or prefix/suffix)."""
    fn = filename.strip()
    st = stem.strip()
    if not fn or not st or not isinstance(raw, str):
        return False, ""
    cleaned = " ".join(raw.replace("\ufffc", " ").split())
    if not cleaned:
        return False, ""
    pattern = rf"(?<![A-Za-z0-9_.-])(?:{re.escape(fn)}|{re.escape(st)})(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9])"
    match = re.search(pattern, cleaned, re.IGNORECASE)
    if match is None:
        return False, ""
    remainder = (cleaned[: match.start()] + " " + cleaned[match.end() :]).strip()
    return True, " ".join(remainder.split()).lower()


def _looks_like_media_picker_list_item(ctrl: Mapping[str, Any]) -> bool:
    raw = f"{ctrl.get('name') or ''} {ctrl.get('text') or ''}".replace("\ufffc", " ").lower()
    if any(mk in raw for mk in (*_PICKER_IMAGE_TYPE_MARKERS, *_PICKER_NON_IMAGE_TYPE_MARKERS)):
        return True
    return _IMAGE_FILENAME_TOKEN_RE.search(raw) is not None or ".mp4" in raw or ".webm" in raw


def _inspect_reference_picker_rows(
    snap: Mapping[str, Any],
    *,
    filename: str,
    stem: str,
) -> dict[str, Any]:
    """Inspect non-grid/non-menu asset-picker `list item` rows for an exact uploaded image."""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    uploading_rows: list[Mapping[str, Any]] = []
    ready_rows: list[Mapping[str, Any]] = []
    other_matching_rows: list[Mapping[str, Any]] = []
    all_picker_list_items: list[Mapping[str, Any]] = []

    for ctrl in controls:
        if ctrl.get("in_grid") or ctrl.get("in_menu") or ctrl.get("role") != "list item":
            continue
        states = set(ctrl.get("states", ()))
        if {"hidden", "invisible"} & states:
            continue
        all_picker_list_items.append(ctrl)

        matched_rem: str | None = None
        for key in ("name", "text"):
            val = ctrl.get(key)
            if isinstance(val, str) and val.strip():
                ok, rem = _matches_picker_image_filename(val, filename=filename, stem=stem)
                if ok:
                    matched_rem = rem
                    break
        if matched_rem is None:
            continue

        # 剥离文件名后的行文案必须明确标注图片类型且绝不能带视频/音频类型，防止同名不同类型误选。
        if any(bad in matched_rem for bad in _PICKER_NON_IMAGE_TYPE_MARKERS):
            continue
        if not any(mk in matched_rem for mk in _PICKER_IMAGE_TYPE_MARKERS):
            continue

        is_uploading = any(mk in matched_rem for mk in _UPLOAD_IN_PROGRESS_MARKERS)
        if is_uploading or "enabled" not in states:
            uploading_rows.append(ctrl)
        elif "selectable" in states or "focusable" in states:
            ready_rows.append(ctrl)
        else:
            other_matching_rows.append(ctrl)

    return {
        "uploading_rows": uploading_rows,
        "ready_rows": ready_rows,
        "other_matching_rows": other_matching_rows,
        "all_picker_list_items": all_picker_list_items,
    }


def _find_picker_add_to_prompt_button(
    snap: Mapping[str, Any],
    *,
    require_enabled: bool = True,
) -> Mapping[str, Any] | None:
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    matches: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if ctrl.get("in_grid") or ctrl.get("in_menu") or ctrl.get("has_prompt_asset_image"):
            continue
        if ctrl.get("role") not in ("button", "push button"):
            continue
        states = set(ctrl.get("states", ()))
        if {"hidden", "invisible"} & states:
            continue
        if require_enabled and "enabled" not in states:
            continue
        name_low = " ".join(str(ctrl.get("name") or "").strip().split()).lower()
        if name_low in _PICKER_ADD_TO_PROMPT_MARKERS:
            matches.append(ctrl)
    return matches[0] if len(matches) == 1 else None


def _is_reference_picker_open(
    snap: Mapping[str, Any],
    *,
    filename: str | None = None,
    stem: str | None = None,
    check_filenames: Sequence[tuple[str, str]] = (),
) -> bool:
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    for ctrl in controls:
        if ctrl.get("in_grid") or ctrl.get("in_menu") or ctrl.get("has_prompt_asset_image"):
            continue
        states = set(ctrl.get("states", ()))
        if {"hidden", "invisible"} & states:
            continue
        name_low = " ".join(str(ctrl.get("name") or "").strip().split()).lower()
        if ctrl.get("role") in ("button", "push button") and name_low in _PICKER_ADD_TO_PROMPT_MARKERS:
            return True
        if (
            ctrl.get("role") in ("button", "push button", "combo box", "toggle button")
            and name_low in _REFERENCE_TRIGGER_MARKERS
            and "expanded" in states
        ):
            return True
    pairs: list[tuple[str, str]] = list(check_filenames)
    if filename and stem:
        pairs.append((filename, stem))
    for fn, st in pairs:
        rows = _inspect_reference_picker_rows(snap, filename=fn, stem=st)
        if rows["uploading_rows"] or rows["ready_rows"] or rows["other_matching_rows"]:
            return True
    return False


def _match_prompt_box_chips_continuity(
    current_chips: Sequence[Mapping[str, Any]],
    expected_evidence: Sequence[Mapping[str, Any]],
    *,
    entry_bbox: tuple[int, int, int, int] | None,
    allow_extra_one: bool = False,
) -> tuple[bool, dict[str, Any] | None, list[tuple[int, int, int, int]]]:
    """Verify prompt-box asset chips against prior evidence (allowing vertical `y` shift from prompt typing)."""
    expected_count = len(expected_evidence) + (1 if allow_extra_one else 0)
    if len(current_chips) != expected_count:
        return False, None, []
    for chip in current_chips:
        if not _chip_is_valid_in_prompt_box(chip, entry_bbox):
            return False, None, []

    remaining = [dict(c) for c in current_chips]
    matched_pairs: list[tuple[Mapping[str, Any], dict[str, Any]]] = []
    for ev in expected_evidence:
        if ev.get("slot_kind") != "prompt_box_asset_chip":
            return False, None, []
        ev_bbox = _valid_positive_bbox(ev.get("bbox"))
        if ev_bbox is None:
            return False, None, []
        ev_x, ev_y, ev_w, ev_h = ev_bbox
        best_idx: int | None = None
        best_dist: int | None = None
        for ri, chip in enumerate(remaining):
            if chip.get("signature") != ev.get("slot_signature"):
                continue
            cx, cy, cw, ch = chip["bbox"]
            if abs(cw - ev_w) > 4 or abs(ch - ev_h) > 4:
                continue
            if not allow_extra_one and abs(cx - ev_x) > 12:
                continue
            dist = abs(cx - ev_x) + abs(cy - ev_y)
            if best_dist is None or dist < best_dist:
                best_dist = dist
                best_idx = ri
        if best_idx is None:
            return False, None, []
        matched_pairs.append((ev, remaining.pop(best_idx)))

    if not allow_extra_one and len(matched_pairs) >= 2:
        dys = [cur["bbox"][1] - ev["bbox"][1] for ev, cur in matched_pairs]
        if max(dys) - min(dys) > 8:
            return False, None, []
        for i in range(len(matched_pairs)):
            ev_i, cur_i = matched_pairs[i]
            for j in range(i + 1, len(matched_pairs)):
                ev_j, cur_j = matched_pairs[j]
                if abs(ev_i["bbox"][1] - ev_j["bbox"][1]) <= 6 and abs(cur_i["bbox"][1] - cur_j["bbox"][1]) > 8:
                    return False, None, []
                if ev_i["bbox"][0] < ev_j["bbox"][0] and cur_i["bbox"][0] >= cur_j["bbox"][0]:
                    return False, None, []
                if ev_i["bbox"][0] > ev_j["bbox"][0] and cur_i["bbox"][0] <= cur_j["bbox"][0]:
                    return False, None, []

    updated_prior_bboxes = [cur["bbox"] for _, cur in matched_pairs]
    if allow_extra_one:
        if len(remaining) != 1:
            return False, None, []
        return True, remaining[0], updated_prior_bboxes
    if remaining:
        return False, None, []
    return True, None, updated_prior_bboxes


def _inspect_composer_media_slots(snap: Mapping[str, Any]) -> dict[str, Any]:
    """Read concrete AT-SPI evidence strictly from attached composer slot controls.

    Never counts project-grid items (`in_grid=True`), global `snap["texts"]`, popup menu items,
    bare upload-list/library `image`/`list item` rows, or stray buttons lacking strict
    `flow-base-prompt-box` + child `素材图片` markers as attached prompt slots.
    """
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]
    first_slots: list[dict[str, Any]] = []
    last_slots: list[dict[str, Any]] = []
    ref_slots: list[dict[str, Any]] = []
    prompt_box_chips: list[dict[str, Any]] = []
    attached_filenames: list[str] = []
    seen_files: set[str] = set()

    for ctrl in controls:
        if ctrl.get("in_grid") or ctrl.get("in_menu"):
            continue
        role = ctrl.get("role")
        if role not in ("button", "push button", "toggle button"):
            continue
        states = set(ctrl.get("states", ()))
        if "enabled" not in states or ({"hidden", "invisible"} & states):
            continue
        low = _ctrl_label_low(ctrl)
        if not low or any(bad in low for bad in _COMPOSER_SLOT_EXCLUDED_MARKERS):
            continue
        name_low = " ".join(str(ctrl.get("name") or "").strip().split()).lower()

        if (
            ctrl.get("in_prompt_box") is True
            and ctrl.get("has_prompt_asset_image") is True
            and role in ("button", "push button")
            and name_low in _PROMPT_BOX_ASSET_CHIP_NAMES
        ):
            chip_bbox = _valid_positive_bbox(ctrl.get("bbox"))
            if chip_bbox is not None:
                chip_sig = (
                    str(role),
                    name_low,
                    " ".join(str(ctrl.get("description") or "").strip().split()).lower(),
                )
                prompt_box_chips.append(
                    {
                        "role": "reference",
                        "slot_kind": "prompt_box_asset_chip",
                        "index": ctrl.get("index"),
                        "signature": chip_sig,
                        "bbox": chip_bbox,
                        "filenames": (),
                        "staged_stems": (),
                        "label_key": f"chip:{ctrl.get('index')}:{chip_bbox[0]},{chip_bbox[1]},{chip_bbox[2]},{chip_bbox[3]}",
                    }
                )
            continue

        slot_role: str | None = None
        if any(mk in low for mk in _FIRST_FRAME_REMOVE_MARKERS) and not any(
            mk in low for mk in _LAST_FRAME_REMOVE_MARKERS
        ):
            slot_role = "first_frame"
        elif any(mk in low for mk in _LAST_FRAME_REMOVE_MARKERS) and not any(
            mk in low for mk in _FIRST_FRAME_REMOVE_MARKERS
        ):
            slot_role = "last_frame"
        elif any(mk in low for mk in _REFERENCE_REMOVE_MARKERS):
            slot_role = "reference"
        if slot_role is None:
            continue

        filenames, staged_stems = _extract_slot_file_tokens(ctrl)
        for token in (*filenames, *staged_stems):
            if token not in seen_files:
                seen_files.add(token)
                attached_filenames.append(token)
        signature = (
            str(role),
            name_low,
            " ".join(str(ctrl.get("text") or "").strip().split()).lower(),
            " ".join(str(ctrl.get("description") or "").strip().split()).lower(),
        )
        slot_obj: dict[str, Any] = {
            "role": slot_role,
            "slot_kind": "named_remove_slot",
            "index": ctrl.get("index"),
            "signature": signature,
            "filenames": filenames,
            "staged_stems": staged_stems,
            "label_key": f"ctrl:{ctrl.get('index')}:{low[:64]}",
        }
        if slot_role == "first_frame":
            first_slots.append(slot_obj)
        elif slot_role == "last_frame":
            last_slots.append(slot_obj)
        else:
            ref_slots.append(slot_obj)

    # 隔离网格旧卡、可编辑输入框正文、选择器 list item 行文案，避免全局扫描把无关旧卡/他人行/提示词正文误判成当前上传中。
    grid_texts: set[str] = set()
    for card in snap.get("cards", []):
        if not isinstance(card, Mapping):
            continue
        cname = card.get("name")
        if isinstance(cname, str) and cname:
            grid_texts.add(cname)
        for ct in card.get("texts") or ():
            if isinstance(ct, str) and ct:
                grid_texts.add(ct)
    editable_entry_texts: set[str] = set()
    picker_row_texts: set[str] = set()
    uploading_ctrl = False
    for ctrl in controls:
        if ctrl.get("in_grid"):
            for k in ("name", "text", "description"):
                v = ctrl.get(k)
                if isinstance(v, str) and v:
                    grid_texts.add(v)
            continue
        states = set(ctrl.get("states", ()))
        if {"hidden", "invisible"} & states:
            continue
        role = ctrl.get("role")
        if role in ("entry", "text") and "editable" in states:
            for k in ("name", "text"):
                v = ctrl.get(k)
                if isinstance(v, str) and v:
                    editable_entry_texts.add(v)
            continue
        if not ctrl.get("in_menu") and role == "list item":
            for k in ("name", "text", "description"):
                v = ctrl.get(k)
                if isinstance(v, str) and v:
                    picker_row_texts.add(v)
            continue
        if not ctrl.get("in_menu"):
            low = _ctrl_label_low(ctrl)
            if low and any(mk in low for mk in _UPLOAD_IN_PROGRESS_MARKERS):
                uploading_ctrl = True

    composer_texts = [t for t in texts if t not in grid_texts and t not in editable_entry_texts]
    uploading_texts = [t for t in composer_texts if t not in picker_row_texts]
    uploading = (
        bool(snap.get("prompt_box_uploading"))
        or uploading_ctrl
        or any(any(mk in t.lower() for mk in _UPLOAD_IN_PROGRESS_MARKERS) for t in uploading_texts)
    )
    upload_error = _classify_upload_error(composer_texts, controls)
    return {
        "first_frame_attached": bool(first_slots),
        "last_frame_attached": bool(last_slots),
        "first_frame_slots": first_slots,
        "last_frame_slots": last_slots,
        "reference_slots": ref_slots,
        "reference_items": [s["label_key"] for s in ref_slots],
        "prompt_box_asset_chips": prompt_box_chips,
        "attached_filenames": attached_filenames,
        "uploading": uploading,
        "upload_error": upload_error,
    }


def _find_image_mode_control(snap: Mapping[str, Any], mode: str) -> Mapping[str, Any] | None:
    """Locate explicit Frames (`first_frame`/`last_frame`) or Reference/Ingredients mode selector if present."""
    markers = _FRAMES_MODE_MARKERS if mode == "frames" else _REFERENCE_MODE_MARKERS
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    matches: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if not _is_enabled_non_grid_control(ctrl, ("radio button", "toggle button", "page tab", "menu item")):
            continue
        low = _ctrl_label_low(ctrl)
        if any(bad in low for bad in _MEDIA_CONTROL_EXCLUDED_MARKERS):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        if any(name_low == mk or mk in low for mk in markers):
            matches.append(ctrl)
    return matches[0] if len(matches) == 1 else None


def _find_image_slot_upload_trigger(snap: Mapping[str, Any], role: str) -> Mapping[str, Any] | None:
    """Locate the unique unambiguous visible composer upload trigger for `first_frame` / `last_frame` / `reference`."""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    if role == "first_frame":
        markers = _FIRST_FRAME_TRIGGER_MARKERS
        forbid = (*_MEDIA_CONTROL_EXCLUDED_MARKERS, *_FIRST_FRAME_REMOVE_MARKERS, *_LAST_FRAME_TRIGGER_MARKERS, "尾帧", "end frame", "last frame")
    elif role == "last_frame":
        markers = _LAST_FRAME_TRIGGER_MARKERS
        forbid = (*_MEDIA_CONTROL_EXCLUDED_MARKERS, *_LAST_FRAME_REMOVE_MARKERS, *_FIRST_FRAME_TRIGGER_MARKERS, "首帧", "start frame", "first frame")
    elif role == "reference":
        markers = _REFERENCE_TRIGGER_MARKERS
        forbid = (*_MEDIA_CONTROL_EXCLUDED_MARKERS, *_REFERENCE_REMOVE_MARKERS, *_FIRST_FRAME_TRIGGER_MARKERS, *_LAST_FRAME_TRIGGER_MARKERS)
    else:
        return None

    exact: list[Mapping[str, Any]] = []
    partial: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if ctrl.get("has_prompt_asset_image"):
            # 实测点击已挂上的“素材”按钮会删除该挂图，绝不允许当作上传触发器点击。
            continue
        if not _is_enabled_non_grid_control(ctrl, ("button", "push button", "combo box", "toggle button", "menu item")):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        if name_low in _PROMPT_BOX_ASSET_CHIP_NAMES or name_low in _CLEAR_PROMPT_MARKERS:
            continue
        low = _ctrl_label_low(ctrl)
        if not low or any(bad in low for bad in forbid):
            continue
        if name_low in markers:
            exact.append(ctrl)
        elif any(mk in low for mk in markers):
            partial.append(ctrl)
    if len(exact) == 1:
        return exact[0]
    if not exact and len(partial) == 1:
        return partial[0]
    return None


def _find_upload_popover_action(snap: Mapping[str, Any], *, media_kind: str) -> Mapping[str, Any] | None:
    """Locate the unique explicit local-file Upload item inside an opened media-picker popup/menu."""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    preferred = (
        ("上传视频", "upload video", "上传媒体", "upload media", "从设备上传", "从电脑上传", "upload from device", "upload from computer", "上传文件", "upload file", "上传", "upload")
        if media_kind == "video"
        else ("上传图片", "upload image", "上传媒体", "upload media", "从设备上传", "从电脑上传", "upload from device", "upload from computer", "上传文件", "upload file", "上传", "upload")
    )
    other_kind_forbid = ("上传图片", "upload image") if media_kind == "video" else ("上传视频", "upload video")
    forbid = (*_MEDIA_CONTROL_EXCLUDED_MARKERS, *_UPLOAD_IN_PROGRESS_MARKERS, *other_kind_forbid)
    exact: list[Mapping[str, Any]] = []
    partial: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if ctrl.get("has_prompt_asset_image"):
            continue
        if not _is_enabled_non_grid_control(ctrl, ("menu item", "list item", "button", "push button")):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        low = _ctrl_label_low(ctrl)
        if not low or any(bad in low for bad in forbid):
            continue
        if name_low in preferred:
            exact.append(ctrl)
        elif any(mk in low for mk in preferred):
            partial.append(ctrl)
    if len(exact) == 1:
        return exact[0]
    if not exact and len(partial) == 1:
        return partial[0]
    return None


def _has_image_mode_capability(snap: Mapping[str, Any], image_inputs: list[dict[str, str]]) -> bool:
    """Check during quote whether the current visible Flow page exposes the requested image slot/mode controls."""
    roles = [item["role"] for item in image_inputs]
    if all(r == "reference" for r in roles):
        return (
            _find_image_slot_upload_trigger(snap, "reference") is not None
            or _find_image_mode_control(snap, "reference") is not None
        )
    if _find_image_mode_control(snap, "frames") is not None:
        return True
    if "last_frame" in roles:
        return (
            _find_image_slot_upload_trigger(snap, "first_frame") is not None
            and _find_image_slot_upload_trigger(snap, "last_frame") is not None
        )
    return _find_image_slot_upload_trigger(snap, "first_frame") is not None


def _is_verified_video_editor_view(snap: Mapping[str, Any], *, project_id: str | None = None) -> tuple[bool, str | None]:
    route = _project_route(snap)
    if route is None:
        return False, None
    pid, asset_id = route
    if project_id is not None and pid != project_id:
        return False, None
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    texts = [str(t).lower() for t in snap.get("texts", []) if isinstance(t, str)]
    has_chrome = any(
        any(mk in _ctrl_label_low(c) for mk in _VIDEO_EDITOR_CHROME_MARKERS)
        for c in controls
        if not c.get("in_grid")
    ) or any(any(mk in t for mk in _VIDEO_EDITOR_CHROME_MARKERS) for t in texts)
    if asset_id is not None:
        return True, asset_id
    return has_chrome, None


def _find_video_upload_trigger(snap: Mapping[str, Any]) -> Mapping[str, Any] | None:
    """Locate the unique visible upload/add-asset button to import a user MP4 into a Flow project."""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    forbid = (*_MEDIA_CONTROL_EXCLUDED_MARKERS, "上传图片", "upload image", "移除", "remove")
    exact: list[Mapping[str, Any]] = []
    partial: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if not _is_enabled_non_grid_control(ctrl, ("button", "push button", "combo box", "toggle button", "menu item")):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        low = _ctrl_label_low(ctrl)
        if not low or any(bad in low for bad in forbid):
            continue
        if name_low in _VIDEO_UPLOAD_TRIGGER_MARKERS:
            exact.append(ctrl)
        elif any(mk in low for mk in _VIDEO_UPLOAD_TRIGGER_MARKERS):
            partial.append(ctrl)
    if len(exact) == 1:
        return exact[0]
    if not exact and len(partial) == 1:
        return partial[0]
    return None


def _matches_uploaded_source_name(text: str, source_filename_stem: str) -> bool:
    """Return True only when text contains the exact uploaded video filename stem (optionally with .mp4)."""
    stem = source_filename_stem.strip()
    if not stem or not isinstance(text, str) or not text.strip():
        return False
    pattern = rf"(?<![A-Za-z0-9_.-]){re.escape(stem)}(?:\.mp4)?(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9])"
    return re.search(pattern, text.strip(), re.IGNORECASE) is not None


def _card_matches_uploaded_source(
    card: Mapping[str, Any],
    controls: Sequence[Mapping[str, Any]],
    source_filename_stem: str,
) -> bool:
    """Check whether a card's own name, texts, or owned controls carry the exact uploaded source filename."""
    owned_texts: list[str] = []
    name = card.get("name")
    if isinstance(name, str) and name.strip():
        owned_texts.append(name)
    for t in card.get("texts") or ():
        if isinstance(t, str) and t.strip():
            owned_texts.append(t)
    for ci in card.get("control_indices", ()):
        if isinstance(ci, int) and 0 <= ci < len(controls):
            c = controls[ci]
            for key in ("name", "text", "description"):
                v = c.get(key)
                if isinstance(v, str) and v.strip():
                    owned_texts.append(v)
    return any(_matches_uploaded_source_name(t, source_filename_stem) for t in owned_texts)


def _inspect_uploaded_video_clip_targets(
    snap: Mapping[str, Any],
    *,
    pre_upload_card_ids: set[str],
    source_filename_stem: str,
) -> tuple[Mapping[str, Any] | None, bool]:
    """Locate the unique newly uploaded video clip by exact source filename; returns (target, ambiguous)."""
    stem = source_filename_stem.strip()
    if not stem:
        return None, False
    cards = [c for c in snap.get("cards", []) if isinstance(c, Mapping)]
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]

    # 仅认可本次新增且自身标题/文本精确匹配本次源视频文件名的卡片，绝不凭唯一新视频缩略图或“video/视频”兜底选中无关片。
    matched_cards: list[Mapping[str, Any]] = []
    for card in cards:
        cid = str(card.get("card_id") or "")
        if not cid or cid in pre_upload_card_ids:
            continue
        if _card_matches_uploaded_source(card, controls, stem):
            matched_cards.append(card)
    if len(matched_cards) > 1:
        return None, True
    if len(matched_cards) == 1:
        card = matched_cards[0]
        if _valid_bbox(card.get("bbox")):
            return {"kind": "card_bbox", "card_id": card["card_id"], "bbox": card["bbox"]}, False
        for ci in card.get("control_indices", ()):
            if isinstance(ci, int) and 0 <= ci < len(controls):
                c = controls[ci]
                if "enabled" in c.get("states", ()):
                    return {"kind": "control", "card_id": card["card_id"], "control": c}, False
        return None, False

    # 非网格片段选择项同样必须精确匹配本次源文件名，绝不凭通用「选择片段 / select clip / select video」猜测。
    forbid = (*_COMPOSER_SLOT_EXCLUDED_MARKERS, "完成场景编辑", "done editing", "保存快照", "save snapshot", "下载", "download")
    named_clip_ctrls = [
        c for c in controls
        if _is_enabled_non_grid_control(c, ("button", "push button", "list item", "toggle button"))
        and not any(bad in _ctrl_label_low(c) for bad in forbid)
        and _matches_uploaded_source_name(_ctrl_label_low(c), stem)
    ]
    if len(named_clip_ctrls) > 1:
        return None, True
    if len(named_clip_ctrls) == 1:
        return {"kind": "control", "card_id": None, "control": named_clip_ctrls[0]}, False
    return None, False


def _find_uploaded_video_clip_target(
    snap: Mapping[str, Any],
    *,
    pre_upload_card_ids: set[str],
    source_filename_stem: str,
) -> Mapping[str, Any] | None:
    """Locate the newly uploaded video clip to select/enter the visible Flow editor (never random existing clips)."""
    target, _ambiguous = _inspect_uploaded_video_clip_targets(
        snap,
        pre_upload_card_ids=pre_upload_card_ids,
        source_filename_stem=source_filename_stem,
    )
    return target


def _verify_editor_bound_to_source_video(
    snap: Mapping[str, Any],
    *,
    project_id: str,
    source_filename_stem: str,
    expected_asset_id: str | None = None,
    excluded_asset_ids: set[str] | None = None,
) -> tuple[bool, str | None, str]:
    """Verify the current Flow editor view is bound to THIS uploaded source video (never arbitrary auto-redirect)."""
    route = _project_route(snap)
    if route is None or route[0] != project_id or not route[1]:
        return False, None, "not_editor"
    asset_id = route[1]
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    has_editor_chrome = any(
        any(mk in _ctrl_label_low(c) for mk in _VIDEO_EDITOR_CHROME_MARKERS)
        for c in controls
        if not c.get("in_grid")
    )
    if not has_editor_chrome:
        return False, asset_id, "not_editor"
    if excluded_asset_ids and asset_id in excluded_asset_ids:
        return False, asset_id, "wrong_asset"
    if expected_asset_id is not None and asset_id != expected_asset_id:
        return False, asset_id, "wrong_asset"
    title_entries = [
        str(c.get("text") or "").strip()
        for c in controls
        if not c.get("in_grid")
        and c.get("role") in ("entry", "text")
        and str(c.get("name") or "").strip().casefold() in ("可编辑文本", "editable text")
    ]
    non_empty_titles = [t for t in title_entries if t]
    if not non_empty_titles:
        return False, asset_id, "missing_title"
    if len(title_entries) != 1 or not _matches_uploaded_source_name(non_empty_titles[0], source_filename_stem):
        return False, asset_id, "wrong_title"
    return True, asset_id, "bound"


def _find_editor_prompt_entry(snap: Mapping[str, Any], *, video_mode: str) -> Mapping[str, Any] | None:
    """Locate the exact verified Flow video editor prompt textarea (e.g. '描述如何编辑此视频…')."""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    markers = _VIDEO_EDITOR_EDIT_ENTRY_MARKERS if video_mode == "edit" else _VIDEO_EDITOR_EXTEND_ENTRY_MARKERS
    matches: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if ctrl.get("in_grid") or ctrl.get("role") not in ("entry", "text"):
            continue
        states = set(ctrl.get("states", ()))
        if "editable" not in states or "enabled" not in states or _is_excluded_header_entry(ctrl):
            continue
        low = _ctrl_label_low(ctrl)
        if any(mk in low for mk in markers):
            matches.append(ctrl)
    return matches[0] if len(matches) == 1 else None


def _find_editor_mode_trigger(snap: Mapping[str, Any], *, video_mode: str) -> Mapping[str, Any] | None:
    """Locate explicit Edit or Extend/添加片段 trigger inside the visible Flow video editor."""
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    if video_mode == "edit":
        markers = _VIDEO_EDITOR_EDIT_MODE_MARKERS
        forbid = (*_MEDIA_CONTROL_EXCLUDED_MARKERS, *_VIDEO_EDITOR_EXTEND_TRIGGER_MARKERS, "完成场景编辑", "done editing")
    elif video_mode == "extend":
        markers = _VIDEO_EDITOR_EXTEND_TRIGGER_MARKERS
        forbid = (*_MEDIA_CONTROL_EXCLUDED_MARKERS, "完成场景编辑", "保存快照", "隐藏历史记录", "显示历史记录")
        # 「添加片段」明确允许，不放在 forbid 里
        forbid = tuple(x for x in forbid if x not in ("添加片段", "add clip"))
    else:
        return None
    exact: list[Mapping[str, Any]] = []
    partial: list[Mapping[str, Any]] = []
    for ctrl in controls:
        if not _is_enabled_non_grid_control(ctrl, ("button", "push button", "toggle button", "radio button", "page tab", "menu item")):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        low = _ctrl_label_low(ctrl)
        if not low or any(bad in low for bad in forbid):
            continue
        if name_low in markers:
            exact.append(ctrl)
        elif any(mk in low for mk in markers):
            partial.append(ctrl)
    if len(exact) == 1:
        return exact[0]
    if not exact and len(partial) == 1:
        return partial[0]
    return None


_X11_BROWSER_WM_CLASSES: frozenset[str] = frozenset(
    {"chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome"}
)
_X11_FILE_DIALOG_ROLE = "GtkFileChooserDialog"
# 仅放行已实证的严格英文 GTK3 "Open File" / "Open Files" 弹窗（确认键 alt+o 对应 _Open 助记符）。
_X11_FILE_DIALOG_ALLOWED_TITLES: frozenset[str] = frozenset({"Open File", "Open Files"})
_X11_XPROP_ACTIVE_FIELDS: tuple[str, ...] = (
    "WM_CLASS",
    "_NET_WM_PID",
    "_NET_WM_NAME",
    "WM_NAME",
    "WM_TRANSIENT_FOR",
    "WM_WINDOW_ROLE",
    "_NET_WM_WINDOW_TYPE",
    "_NET_WM_STATE",
)
_X11_XPROP_PARENT_FIELDS: tuple[str, ...] = (
    "WM_CLASS",
    "_NET_WM_PID",
    "_NET_WM_NAME",
    "WM_NAME",
    "_NET_WM_WINDOW_TYPE",
    "_NET_WM_STATE",
)


def _unescape_xprop_quoted(raw: str) -> str:
    buf = bytearray()
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == "\\" and i + 1 < n:
            nxt = raw[i + 1]
            if nxt in "01234567":
                j = i + 1
                while j < min(n, i + 4) and raw[j] in "01234567":
                    j += 1
                buf.append(int(raw[i + 1 : j], 8) & 0xFF)
                i = j
                continue
            if nxt in ('"', "\\"):
                buf.extend(nxt.encode("utf-8"))
                i += 2
                continue
            if nxt == "n":
                buf.append(0x0A)
                i += 2
                continue
            if nxt == "t":
                buf.append(0x09)
                i += 2
                continue
        buf.extend(ch.encode("utf-8"))
        i += 1
    return buf.decode("utf-8", errors="replace")


def _extract_xprop_quoted_strings(rhs: str) -> list[str]:
    return [_unescape_xprop_quoted(m.group(1)) for m in re.finditer(r'"((?:\\.|[^"\\])*)"', rhs)]


def _parse_xprop_output(raw: str) -> dict[str, Any]:
    """Parse structured fields from `xprop -id <wid>` output."""
    wm_class: tuple[str, ...] = ()
    pid: int | None = None
    net_wm_name: str | None = None
    wm_name: str | None = None
    transient_for: int | None = None
    window_role: str | None = None
    window_types: frozenset[str] = frozenset()
    window_states: frozenset[str] = frozenset()
    wm_state: str | None = None
    in_wm_state = False

    for raw_line in raw.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if in_wm_state and raw_line[:1].isspace():
            m_state = re.match(r"^window state:\s*(\S+)", line, re.IGNORECASE)
            if m_state:
                wm_state = m_state.group(1).strip()
            continue
        in_wm_state = False
        if ":  not found." in line or ":  no such atom" in line:
            continue
        if line.startswith("WM_STATE("):
            in_wm_state = True
            continue
        m = re.match(r"^([A-Z0-9_]+)\([^)]*\)\s*(?:=|:)\s*(.*)$", line)
        if not m:
            continue
        key, rhs = m.group(1), m.group(2).strip()
        if key == "WM_CLASS":
            wm_class = tuple(_extract_xprop_quoted_strings(rhs))
        elif key == "_NET_WM_PID":
            if re.fullmatch(r"\d+", rhs):
                pid = int(rhs)
        elif key == "_NET_WM_NAME":
            quoted = _extract_xprop_quoted_strings(rhs)
            if quoted:
                net_wm_name = quoted[0]
        elif key == "WM_NAME":
            quoted = _extract_xprop_quoted_strings(rhs)
            if quoted:
                wm_name = quoted[0]
        elif key == "WM_TRANSIENT_FOR":
            m_wid = re.search(r"0x[0-9a-fA-F]+|\b\d+\b", rhs)
            if m_wid:
                val = int(m_wid.group(0), 0)
                if val > 0:
                    transient_for = val
        elif key == "WM_WINDOW_ROLE":
            quoted = _extract_xprop_quoted_strings(rhs)
            if quoted:
                window_role = quoted[0]
        elif key == "_NET_WM_WINDOW_TYPE":
            window_types = frozenset(tok.strip() for tok in rhs.split(",") if tok.strip())
        elif key == "_NET_WM_STATE":
            window_states = frozenset(tok.strip() for tok in rhs.split(",") if tok.strip())

    return {
        "wm_class": wm_class,
        "pid": pid,
        "net_wm_name": net_wm_name,
        "wm_name": wm_name,
        "transient_for": transient_for,
        "window_role": window_role,
        "window_types": window_types,
        "window_states": window_states,
        "wm_state": wm_state,
    }


def _match_chromium_wm_class(
    wm_class: Sequence[str],
    *,
    expected_profile_dir: pathlib.Path | None = None,
) -> bool:
    """Verify X11 WM_CLASS belongs to Chromium/Chrome (and matching profile when embedded)."""
    if len(wm_class) < 2:
        return False
    inst_raw = str(wm_class[0]).strip()
    cls_low = str(wm_class[1]).strip().lower()
    if cls_low not in _X11_BROWSER_WM_CLASSES:
        return False
    inst_base = inst_raw.split(" ", 1)[0].strip().lower()
    if inst_base not in _X11_BROWSER_WM_CLASSES:
        return False
    if expected_profile_dir is not None:
        m_prof = re.search(r"\((.+)\)\s*$", inst_raw)
        if m_prof:
            embedded = m_prof.group(1).strip()
            if (
                embedded != str(expected_profile_dir)
                and pathlib.Path(embedded).resolve(strict=False) != expected_profile_dir.resolve(strict=False)
            ):
                return False
    return True


def _verify_x11_file_dialog_props(
    active_wid: int,
    active_props: Mapping[str, Any],
    parent_props: Mapping[str, Any] | None,
    *,
    expected_pids: set[int] | frozenset[int],
    expected_profile_dir: pathlib.Path | None = None,
    allow_any_title: bool = False,
) -> dict[str, Any]:
    """Strictly verify that the active X11 window is our Chromium's modal GTK file-open chooser."""
    if active_wid <= 0 or not expected_pids:
        return {"found": False, "reason": "invalid_context"}
    pid = active_props.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid not in expected_pids:
        return {"found": False, "reason": "pid_mismatch"}
    if not _match_chromium_wm_class(active_props.get("wm_class") or (), expected_profile_dir=expected_profile_dir):
        return {"found": False, "reason": "wm_class_mismatch"}
    if active_props.get("window_role") != _X11_FILE_DIALOG_ROLE:
        return {"found": False, "reason": "window_role_mismatch"}
    window_types = set(active_props.get("window_types") or ())
    if "_NET_WM_WINDOW_TYPE_DIALOG" not in window_types:
        return {"found": False, "reason": "not_dialog_type"}
    window_states = set(active_props.get("window_states") or ())
    if "_NET_WM_STATE_MODAL" not in window_states:
        return {"found": False, "reason": "not_modal"}

    net_name = active_props.get("net_wm_name")
    wm_name = active_props.get("wm_name")
    title = (
        net_name.strip()
        if isinstance(net_name, str) and net_name.strip()
        else (wm_name.strip() if isinstance(wm_name, str) else "")
    )
    if not allow_any_title:
        if not title or title not in _X11_FILE_DIALOG_ALLOWED_TITLES:
            return {"found": False, "reason": "title_not_allowed"}
        if (
            isinstance(net_name, str)
            and net_name.strip()
            and isinstance(wm_name, str)
            and wm_name.strip()
            and wm_name.isascii()
            and wm_name.strip() != title
        ):
            return {"found": False, "reason": "title_contradiction"}

    parent_wid = active_props.get("transient_for")
    if (
        not isinstance(parent_wid, int)
        or isinstance(parent_wid, bool)
        or parent_wid <= 0
        or parent_wid == active_wid
        or parent_props is None
    ):
        return {"found": False, "reason": "missing_parent"}
    if parent_props.get("pid") != pid:
        return {"found": False, "reason": "parent_pid_mismatch"}
    if not _match_chromium_wm_class(parent_props.get("wm_class") or (), expected_profile_dir=expected_profile_dir):
        return {"found": False, "reason": "parent_wm_class_mismatch"}
    parent_types = set(parent_props.get("window_types") or ())
    if "_NET_WM_WINDOW_TYPE_NORMAL" not in parent_types or "_NET_WM_WINDOW_TYPE_DIALOG" in parent_types:
        return {"found": False, "reason": "parent_not_normal_window"}

    return {
        "found": True,
        "window_id": active_wid,
        "parent_window_id": parent_wid,
        "pid": pid,
        "title": title,
        "window_role": _X11_FILE_DIALOG_ROLE,
    }


def _validate_single_canonical_local_file_path(file_path: pathlib.Path) -> str:
    """Return the single canonical absolute POSIX path of an existing non-symlink regular file."""
    if file_path.is_symlink():
        raise UiDriverError("INVALID_INPUT", not_submitted=True)
    try:
        resolved = file_path.resolve(strict=True)
    except OSError as exc:
        raise UiDriverError("INVALID_INPUT", not_submitted=True) from exc
    if not resolved.is_absolute() or not resolved.is_file() or resolved.is_symlink():
        raise UiDriverError("INVALID_INPUT", not_submitted=True)
    want_path = str(resolved)
    if (
        not want_path
        or not want_path.startswith("/")
        or any(ch in want_path for ch in ("\n", "\r", "\x00"))
        or str(pathlib.Path(want_path).resolve(strict=False)) != want_path
    ):
        raise UiDriverError("INVALID_INPUT", not_submitted=True)
    return want_path


class OfficialFlowUiDriver:
    """Drives the persistent Chromium sidecar through visible X11 + AT-SPI2 controls only."""

    def __init__(
        self,
        *,
        state_dir: pathlib.Path,
        media_root: pathlib.Path,
        profile: str = DEFAULT_PROFILE,
        home_override: str | None = None,
        channel_urls: Mapping[str, str] | None = None,
        atspi_python: str = "/usr/bin/python3",
        page_ready_timeout_s: float = 25.0,
        download_timeout_s: float = FLOW_VIDEO_DOWNLOAD_TIMEOUT_S,
        atspi_timeout_s: float = 20.0,
        probe_timeout_s: float = FLOW_FFPROBE_TIMEOUT_S,
        hd_reload_wait_s: float | None = None,
        hd_fallback_wait_s: float = FLOW_VIDEO_HD_FALLBACK_WAIT_S,
    ) -> None:
        self._home = resolve_home(home_override)
        self._profile = profile
        self._profile_dir = resolve_profile_dir(profile, home_override)
        self._browser_downloads_dir = self._home / "downloads"
        self._state_dir = state_dir.resolve()
        self._media_root = media_root.resolve()
        self._attempts_dir = self._state_dir / "ui_attempts"
        self._pending_video_path = self._attempts_dir / "pending_video_download.json"
        self._attempts_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self._attempts_dir, 0o700)
        self._urls: dict[str, str] = dict(PRODUCTION_CHANNEL_URLS if channel_urls is None else channel_urls)
        if set(self._urls.keys()) != {"flow_video", "flow_music"}:
            raise ValueError("channel_urls must define exactly flow_video and flow_music")
        self._atspi_python = atspi_python
        self._page_ready_timeout_s = page_ready_timeout_s
        self._download_timeout_s = download_timeout_s
        self._atspi_timeout_s = atspi_timeout_s
        self._probe_timeout_s = probe_timeout_s
        # 高清重塑准备时间长于普通 720p，避免首轮/次轮超时即刷新打断在途重塑；普通 720p 与 0s 单元测试不受阻塞。
        self._hd_reload_wait_s = (
            min(FLOW_VIDEO_HD_RELOAD_WAIT_S, max(0.0, download_timeout_s * 3.0))
            if hd_reload_wait_s is None
            else max(0.0, float(hd_reload_wait_s))
        )
        self._hd_fallback_wait_s = max(0.0, float(hd_fallback_wait_s))
        self._cached_chrome_pid: int | None = None
        self._cached_normal_x11_window: tuple[int, int] | None = None
        # 仅在 quote 轻量核价作用域内启用（跳过历史网格卡片内部昂贵遍历）；submit/query/cancel 始终全量扫描。
        self._quote_skip_grid_tiles: bool = False
        self._quote_diag: dict[str, int] | None = None
        # 仅缓存在盘只读 attempt 记录的脱敏结构摘要（不含 prompt/标题正文），以 (mtime_ns, size, ino) 校验失效。
        self._history_meta_cache: dict[str, tuple[tuple[int, int, int], dict[str, Any]]] = {}

    def _channel_url(self, channel: str) -> str:
        if channel not in self._urls:
            raise UiDriverError("INVALID_INPUT", not_submitted=True)
        return self._urls[channel]

    _ATTEMPT_META_FILENAME_RE = re.compile(r"^[0-9a-f]{28}\.json$")
    _MAX_HISTORY_ATTEMPT_FILES_SCAN = 2048
    _MAX_HISTORY_CACHE_ENTRIES = 4096
    _MAX_HISTORY_ATTEMPT_FILE_BYTES = 2 * 1024 * 1024

    def _attempt_meta_path(self, attempt_id: str) -> pathlib.Path:
        digest = hashlib.sha256(attempt_id.encode("utf-8")).hexdigest()[:28]
        return self._attempts_dir / f"{digest}.json"

    def _load_attempt_meta(self, attempt_id: str) -> dict[str, Any] | None:
        path = self._attempt_meta_path(attempt_id)
        if not path.is_file():
            return None
        return json.loads(path.read_text(encoding="utf-8"))

    def _save_attempt_meta(self, attempt_id: str, payload: dict[str, Any]) -> None:
        self._save_private_json(self._attempt_meta_path(attempt_id), payload)

    @staticmethod
    def _summarize_history_meta_record(raw: Mapping[str, Any]) -> dict[str, Any]:
        """提取历史 attempt 记录的脱敏摘要与完整性标记（绝不保留 prompt/标题正文）。"""
        attempt_id = raw.get("attempt_id")
        channel = raw.get("channel")
        project_id = raw.get("project_id")
        record_valid = (
            (attempt_id is None or (isinstance(attempt_id, str) and bool(attempt_id)))
            and (channel is None or channel in ("flow_video", "flow_music"))
            and (project_id is None or (isinstance(project_id, str) and bool(project_id)))
        )

        claimed_assets: list[str] = []
        claimed_valid = True
        raw_verified_asset = raw.get("verified_asset_id")
        if raw_verified_asset is not None:
            if isinstance(raw_verified_asset, str) and OPAQUE_ID_RE.fullmatch(raw_verified_asset):
                claimed_assets.append(raw_verified_asset)
            else:
                claimed_valid = False
        raw_saved_bal = raw.get("verified_download_balance")
        if raw_saved_bal is not None:
            if not isinstance(raw_saved_bal, Mapping):
                claimed_valid = False
            else:
                bal_asset = raw_saved_bal.get("asset_id")
                if bal_asset is not None:
                    if isinstance(bal_asset, str) and OPAQUE_ID_RE.fullmatch(bal_asset):
                        claimed_assets.append(bal_asset)
                    else:
                        claimed_valid = False

        submitted = raw.get("submitted") is True
        pre_observed = raw.get("pre_click_cards_observed") is True
        raw_clicked = raw.get("clicked_at_ns")
        clicked_at_ns = (
            raw_clicked
            if isinstance(raw_clicked, int) and not isinstance(raw_clicked, bool) and raw_clicked > 0
            else None
        )
        prior_cards: tuple[str, ...] | None = None
        if submitted and pre_observed:
            hist_before = raw.get("pre_click_card_ids")
            if isinstance(hist_before, list) and all(
                isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in hist_before
            ):
                prior_cards = tuple(hist_before)

        return {
            "record_valid": record_valid,
            "attempt_id": attempt_id,
            "channel": channel,
            "project_id": project_id,
            "submitted": submitted,
            "pre_click_cards_observed": pre_observed,
            "clicked_at_ns": clicked_at_ns,
            "prior_cards": prior_cards,
            "claimed_assets": tuple(dict.fromkeys(claimed_assets)),
            "claimed_valid": claimed_valid,
        }

    def _scan_project_attempt_history(
        self,
        *,
        project_id: str,
        current_attempt_id: str,
        current_channel: Any,
        current_clicked_at_ns: Any = None,
    ) -> tuple[set[str], set[str], bool]:
        """单次扫描同项目历史 attempt 私有记录，返回 `(prior_card_ids, claimed_asset_ids, complete)`。

        仅当目录可读且全部其他 28-hex 历史记录均未超上限、未损坏、无符号链接与关键字段异常时
        `complete` 才为 True；同名放宽场景遇 `complete=False` 必须 fail-closed 拒绝，绝不当作已核实未见。
        """
        if not isinstance(project_id, str) or not project_id or current_channel != "flow_video":
            return set(), set(), False
        attempts_dir = self._attempts_dir
        if attempts_dir.is_symlink():
            return set(), set(), False
        if not attempts_dir.exists():
            return set(), set(), True
        if not attempts_dir.is_dir():
            return set(), set(), False

        want_prior = (
            not isinstance(current_clicked_at_ns, bool)
            and isinstance(current_clicked_at_ns, int)
            and current_clicked_at_ns > 0
        )
        self_filename = self._attempt_meta_path(current_attempt_id).name
        entries: list[tuple[int, str, pathlib.Path, tuple[int, int, int]]] = []
        complete = True
        try:
            with os.scandir(attempts_dir) as it:
                for entry in it:
                    name = entry.name
                    if name == self_filename or self._ATTEMPT_META_FILENAME_RE.fullmatch(name) is None:
                        continue
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError as exc:
                        complete = False
                        print(
                            f"[flow-browser-ui] history_meta_stat_failed file={name} exc={type(exc).__name__}",
                            file=sys.stderr,
                            flush=True,
                        )
                        continue
                    if not stat.S_ISREG(st.st_mode):
                        complete = False
                        continue
                    if st.st_size <= 0 or st.st_size > self._MAX_HISTORY_ATTEMPT_FILE_BYTES:
                        complete = False
                        print(
                            f"[flow-browser-ui] history_meta_size_rejected file={name} size={st.st_size}",
                            file=sys.stderr,
                            flush=True,
                        )
                        continue
                    entries.append(
                        (st.st_mtime_ns, name, pathlib.Path(entry.path), (st.st_mtime_ns, st.st_size, st.st_ino))
                    )
        except OSError as exc:
            print(
                f"[flow-browser-ui] history_meta_scan_failed exc={type(exc).__name__}",
                file=sys.stderr,
                flush=True,
            )
            return set(), set(), False

        # 按修改时间倒序仅扫描有界条数；超过上限时继续采集最新记录用于防重，但明确标记 complete=False。
        entries.sort(key=lambda item: (-item[0], item[1]))
        scan_limit = max(0, int(self._MAX_HISTORY_ATTEMPT_FILES_SCAN))
        if len(entries) > scan_limit:
            complete = False

        cache = self._history_meta_cache
        seen_names: set[str] = set()
        prior_ids: set[str] = set()
        claimed_ids: set[str] = set()
        for _, name, path, stat_sig in entries[:scan_limit]:
            seen_names.add(name)
            cached = cache.get(name)
            if cached is not None and cached[0] == stat_sig:
                summary = cached[1]
            else:
                try:
                    raw = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                    complete = False
                    cache.pop(name, None)
                    print(
                        f"[flow-browser-ui] history_meta_unreadable file={name} exc={type(exc).__name__}",
                        file=sys.stderr,
                        flush=True,
                    )
                    continue
                if not isinstance(raw, dict):
                    complete = False
                    cache.pop(name, None)
                    continue
                summary = self._summarize_history_meta_record(raw)
                if summary["record_valid"] and summary["claimed_valid"]:
                    cache[name] = (stat_sig, summary)
                else:
                    cache.pop(name, None)

            if not summary["record_valid"]:
                complete = False
                continue
            if summary["attempt_id"] == current_attempt_id:
                complete = False
                continue
            rec_channel = summary["channel"]
            rec_project = summary["project_id"]
            if rec_channel not in (None, "flow_video"):
                continue
            if rec_project is None:
                # 缺失 project_id 的极老视频记录：仍把已认领资产并入防重集合，但不能确认归属，同名放宽保守降级。
                if not summary["claimed_valid"]:
                    complete = False
                claimed_ids.update(summary["claimed_assets"])
                if summary["submitted"] or summary["claimed_assets"]:
                    complete = False
                continue
            if rec_project != project_id:
                continue

            if not summary["claimed_valid"]:
                complete = False
            claimed_ids.update(summary["claimed_assets"])
            if rec_channel is None and summary["submitted"]:
                complete = False
            elif rec_channel == "flow_video" and summary["submitted"]:
                clicked_at = summary["clicked_at_ns"]
                if not want_prior or clicked_at is None:
                    complete = False
                elif 0 < clicked_at < current_clicked_at_ns and summary["pre_click_cards_observed"]:
                    if summary["prior_cards"] is None:
                        complete = False
                    else:
                        # 仅采信历史点击前观测到的 pre_click_card_ids，绝不使用事后 verified_tile_id/task_id 等字段。
                        prior_ids.update(summary["prior_cards"])

        if len(cache) > self._MAX_HISTORY_CACHE_ENTRIES:
            for stale_name in list(cache.keys()):
                if stale_name not in seen_names:
                    cache.pop(stale_name, None)
                if len(cache) <= self._MAX_HISTORY_CACHE_ENTRIES:
                    break
            while len(cache) > self._MAX_HISTORY_CACHE_ENTRIES:
                cache.pop(next(iter(cache)))

        return prior_ids, claimed_ids, complete

    def _historical_prior_project_card_ids(
        self,
        *,
        project_id: str,
        current_attempt_id: str,
        current_channel: Any,
        current_clicked_at_ns: Any,
    ) -> set[str]:
        """Collect `pre_click_card_ids` strictly from earlier submitted same-project/same-channel attempts."""
        prior_ids, _, _ = self._scan_project_attempt_history(
            project_id=project_id,
            current_attempt_id=current_attempt_id,
            current_channel=current_channel,
            current_clicked_at_ns=current_clicked_at_ns,
        )
        return prior_ids

    def _historical_project_claimed_asset_ids(
        self,
        *,
        project_id: str,
        current_attempt_id: str,
        current_channel: Any,
    ) -> tuple[set[str], bool]:
        """Collect already-claimed `verified_asset_id` values and whether full history verification succeeded."""
        _, claimed_ids, complete = self._scan_project_attempt_history(
            project_id=project_id,
            current_attempt_id=current_attempt_id,
            current_channel=current_channel,
        )
        return claimed_ids, complete

    @staticmethod
    def _save_private_json(path: pathlib.Path, payload: dict[str, Any]) -> None:
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(path)

    def _ui_env(self) -> dict[str, str]:
        env = dict(os.environ)
        env.setdefault("DISPLAY", ":99")
        runtime_dir = env.get("XDG_RUNTIME_DIR") or "/run/flow-browser"
        env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path={runtime_dir}/bus")
        return env

    def _is_cached_chrome_pid_alive(self, pid: int) -> bool:
        pid_dir = pathlib.Path("/proc") / str(pid)
        try:
            status_text = (pid_dir / "status").read_text(encoding="utf-8", errors="replace")
            state = ""
            for line in status_text.splitlines():
                if line.startswith("State:"):
                    state = line.split(":", 1)[1].strip()[:1]
                    break
            if not state or state == "Z":
                return False
            raw = (pid_dir / "cmdline").read_bytes()
        except OSError:
            return False
        tokens = raw.replace(b"\0", b" ").decode("utf-8", errors="replace").split()
        if not tokens:
            return False
        exe = os.path.basename(tokens[0]).lower()
        marker = f"--user-data-dir={self._profile_dir}"
        return (
            "chrom" in exe
            and "crashpad" not in exe
            and marker in tokens
            and not any(tok.startswith("--type=") for tok in tokens)
        )

    def _ensure_browser_alive(self, *, not_submitted: bool) -> None:
        if self._cached_chrome_pid is not None and self._is_cached_chrome_pid_alive(self._cached_chrome_pid):
            return
        pids = browser_main_pids(self._profile_dir)
        if not pids:
            self._cached_chrome_pid = None
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
        self._cached_chrome_pid = pids[0]

    def _browser_main_pids(self) -> set[int]:
        if self._cached_chrome_pid is not None and self._is_cached_chrome_pid_alive(self._cached_chrome_pid):
            return {self._cached_chrome_pid}
        pids = set(browser_main_pids(self._profile_dir))
        if pids:
            self._cached_chrome_pid = min(pids)
        return pids

    def _run_atspi(self, *args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
        try:
            proc = subprocess.run(
                [self._atspi_python, "-", *args],
                input=_ATSPI_HELPER_SCRIPT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=self._ui_env(),
                timeout=self._atspi_timeout_s if timeout_s is None else min(timeout_s, self._atspi_timeout_s),
                check=False,
            )
            if proc.returncode != 0:
                snippet = _sanitize_stderr_snippet(proc.stderr or "")
                if snippet:
                    cmd_name = args[0] if args else "unknown"
                    print(
                        f"[flow-browser-ui] atspi_failed cmd={cmd_name} rc={proc.returncode} stderr={snippet}",
                        file=sys.stderr,
                        flush=True,
                    )
            raw = proc.stdout.strip()
            if not raw:
                raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
            data = json.loads(raw.splitlines()[-1])
        except (subprocess.SubprocessError, OSError, json.JSONDecodeError) as exc:
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc
        if proc.returncode != 0 or not data.get("ok"):
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
        return data

    @contextlib.contextmanager
    def _quote_snapshot_scope(self, *, enabled: bool, channel: str, emit_summary: bool = True):
        prev_skip = self._quote_skip_grid_tiles
        prev_diag = self._quote_diag
        started = time.monotonic() if emit_summary else time.perf_counter()
        diag: dict[str, int] = {
            "quote_snaps": 0,
            "full_snaps": 0,
            "fallbacks": 0,
            "skipped_tiles": 0,
            "walk_nodes": 0,
        }
        self._quote_skip_grid_tiles = bool(enabled)
        self._quote_diag = diag
        try:
            yield diag
        finally:
            if emit_summary:
                elapsed_ms = int(round((time.monotonic() - started) * 1000.0))
                _emit_stage_diag(
                    "quote_summary",
                    channel=channel,
                    quote_snaps=diag["quote_snaps"],
                    full_snaps=diag["full_snaps"],
                    fallbacks=diag["fallbacks"],
                    skipped_tiles=diag["skipped_tiles"],
                    walk_nodes=diag["walk_nodes"],
                    duration_ms=elapsed_ms,
                )
            self._quote_skip_grid_tiles = prev_skip
            self._quote_diag = prev_diag

    def _record_quote_snapshot_diag(self, data: Mapping[str, Any], *, requested_quote: bool) -> None:
        diag = self._quote_diag
        if diag is None or not isinstance(data, Mapping):
            return
        mode = data.get("snapshot_mode")
        if data.get("fallback_from_quote"):
            diag["fallbacks"] += 1
        if mode == "quote" or (mode is None and requested_quote):
            diag["quote_snaps"] += 1
        else:
            diag["full_snaps"] += 1
        skipped = data.get("skipped_grid_tiles")
        if isinstance(skipped, int) and not isinstance(skipped, bool) and skipped > diag["skipped_tiles"]:
            diag["skipped_tiles"] = skipped
        visited = data.get("walk_nodes_visited")
        if isinstance(visited, int) and not isinstance(visited, bool) and visited > 0:
            diag["walk_nodes"] += visited

    def _snapshot(self, *, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
        self._ensure_browser_alive(not_submitted=not_submitted)
        use_quote_mode = bool(not_submitted and self._quote_skip_grid_tiles)
        snap_args: tuple[str, ...] = ("snapshot", "quote") if use_quote_mode else ("snapshot",)
        if timeout_s is not None:
            data = self._run_atspi(*snap_args, not_submitted=not_submitted, timeout_s=timeout_s)
        else:
            data = self._run_atspi(*snap_args, not_submitted=not_submitted)
        if not data.get("file_dialogs"):
            # AT-SPI2 在 Debian Chromium 156 下不暴露进程内 GTK3 模态文件框，补查当前活动 X11 窗口避免后续盲点/盲输。
            x11_dlg = self._inspect_x11_file_dialog(allow_any_title=True)
            if x11_dlg.get("found"):
                data = dict(data)
                data["file_dialogs"] = [x11_dlg["title"] or _X11_FILE_DIALOG_ROLE]
        self._record_quote_snapshot_diag(data, requested_quote=use_quote_mode)
        return data

    def _snapshot_full(
        self,
        *,
        not_submitted: bool,
        timeout_s: float | None = None,
        reason: str = "fallback",
    ) -> dict[str, Any]:
        """在 quote 轻量模式下执行只读完整快照回退（不跳过任何历史卡片或网格节点）。"""
        prev = self._quote_skip_grid_tiles
        self._quote_skip_grid_tiles = False
        try:
            if self._quote_diag is not None:
                self._quote_diag["fallbacks"] += 1
            _emit_stage_diag("quote_full_fallback", reason=reason)
            if timeout_s is not None:
                return self._snapshot(not_submitted=not_submitted, timeout_s=timeout_s)
            return self._snapshot(not_submitted=not_submitted)
        finally:
            self._quote_skip_grid_tiles = prev

    def _paste_text(self, text: str, *, not_submitted: bool = True) -> None:
        env = self._ui_env()
        try:
            subprocess.run(
                ["xclip", "-selection", "clipboard"],
                input=text.encode("utf-8"),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=env,
                timeout=5,
                check=True,
            )
            subprocess.run(
                ["xdotool", "key", "--clearmodifiers", "ctrl+a", "BackSpace", "ctrl+v"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=env,
                timeout=5,
                check=True,
            )
        except (subprocess.SubprocessError, OSError) as exc:
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc

    def _move_mouse(self, x: int, y: int, *, not_submitted: bool = True) -> None:
        try:
            subprocess.run(
                ["xdotool", "mousemove", str(int(x)), str(int(y))],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=self._ui_env(),
                timeout=5,
                check=True,
            )
        except (subprocess.SubprocessError, OSError) as exc:
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc

    def _click_bbox(self, bbox: list[Any], *, not_submitted: bool = True) -> None:
        cx = int(bbox[0]) + int(bbox[2]) // 2
        cy = int(bbox[1]) + int(bbox[3]) // 2
        try:
            subprocess.run(
                ["xdotool", "mousemove", str(cx), str(cy), "click", "1"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=self._ui_env(),
                timeout=5,
                check=True,
            )
        except (subprocess.SubprocessError, OSError) as exc:
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc

    def _press_escape(self, *, not_submitted: bool = True) -> None:
        self._press_key("Escape", not_submitted=not_submitted)

    def _press_key(self, key: str, *, not_submitted: bool) -> None:
        self._press_keys((key,), not_submitted=not_submitted)

    def _press_keys(self, keys: Sequence[str], *, not_submitted: bool) -> None:
        try:
            subprocess.run(
                ["xdotool", "key", "--clearmodifiers", *keys],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=self._ui_env(),
                timeout=5,
                check=True,
            )
        except (subprocess.SubprocessError, OSError) as exc:
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc

    def _set_clipboard(self, text: str, *, not_submitted: bool = True) -> None:
        try:
            subprocess.run(
                ["xclip", "-selection", "clipboard"],
                input=text.encode("utf-8"),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=self._ui_env(),
                timeout=5,
                check=True,
            )
        except (subprocess.SubprocessError, OSError) as exc:
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc

    def _read_clipboard(self, *, not_submitted: bool = True) -> str | None:
        env = self._ui_env()
        for cmd in (
            ["xclip", "-selection", "clipboard", "-o", "-t", "UTF8_STRING"],
            ["xclip", "-selection", "clipboard", "-o"],
        ):
            try:
                proc = subprocess.run(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    env=env,
                    timeout=5,
                    check=False,
                )
            except (subprocess.SubprocessError, OSError) as exc:
                raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc
            if proc.returncode == 0:
                return proc.stdout.decode("utf-8", errors="replace")
        return None

    def _set_and_verify_clipboard(self, text: str, *, not_submitted: bool = True) -> bool:
        self._set_clipboard(text, not_submitted=not_submitted)
        deadline = time.monotonic() + 0.5
        while True:
            if self._read_clipboard(not_submitted=not_submitted) == text:
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.05)

    def _get_active_x11_window_id(self) -> int | None:
        try:
            proc = subprocess.run(
                ["xdotool", "getactivewindow"],
                capture_output=True,
                text=True,
                env=self._ui_env(),
                timeout=3,
                check=False,
            )
        except (subprocess.SubprocessError, OSError):
            return None
        if proc.returncode != 0:
            return None
        raw = proc.stdout.strip()
        if not raw or not re.fullmatch(r"0x[0-9a-fA-F]+|\d+", raw):
            return None
        wid = int(raw, 0)
        return wid if wid > 0 else None

    def _read_x11_window_props(
        self,
        wid: int,
        fields: Sequence[str] = _X11_XPROP_ACTIVE_FIELDS,
    ) -> dict[str, Any] | None:
        if wid <= 0:
            return None
        try:
            proc = subprocess.run(
                ["xprop", "-id", str(wid), *fields],
                capture_output=True,
                text=True,
                env=self._ui_env(),
                timeout=3,
                check=False,
            )
        except (subprocess.SubprocessError, OSError):
            return None
        if proc.returncode != 0:
            return None
        return _parse_xprop_output(proc.stdout)

    def _is_x11_window_mapped_dialog(self, wid: int) -> bool:
        props = self._read_x11_window_props(wid, ("WM_STATE", "_NET_WM_WINDOW_TYPE"))
        if props is None:
            return False
        if "_NET_WM_WINDOW_TYPE_DIALOG" not in props.get("window_types", ()):
            return False
        wm_state = props.get("wm_state")
        if wm_state is not None:
            return str(wm_state).strip().lower() == "normal"
        return True

    def _inspect_x11_file_dialog(self, *, allow_any_title: bool = False) -> dict[str, Any]:
        """Inspect only the current active X11 window and strictly verify it is our Chromium GTK file chooser."""
        pids = self._browser_main_pids()
        if not pids:
            return {"found": False, "reason": "no_browser_pid"}
        active_wid = self._get_active_x11_window_id()
        if active_wid is None:
            return {"found": False, "reason": "no_active_window"}
        cached = self._cached_normal_x11_window
        if cached is not None and cached[1] == active_wid and cached[0] in pids:
            return {"found": False, "reason": "cached_normal_window"}
        active_props = self._read_x11_window_props(active_wid, _X11_XPROP_ACTIVE_FIELDS)
        if active_props is None:
            return {"found": False, "reason": "xprop_failed"}
        active_pid = active_props.get("pid")
        active_types = set(active_props.get("window_types") or ())
        if (
            isinstance(active_pid, int)
            and not isinstance(active_pid, bool)
            and active_pid in pids
            and "_NET_WM_WINDOW_TYPE_NORMAL" in active_types
            and "_NET_WM_WINDOW_TYPE_DIALOG" not in active_types
            and _match_chromium_wm_class(active_props.get("wm_class") or (), expected_profile_dir=self._profile_dir)
        ):
            # 同一 X11 主窗口 ID 不会变形为模态文件弹窗，缓存以省去每帧重复 xprop 调用。
            self._cached_normal_x11_window = (active_pid, active_wid)
            return {"found": False, "reason": "not_dialog_type"}
        if active_props.get("window_role") != _X11_FILE_DIALOG_ROLE or "_NET_WM_WINDOW_TYPE_DIALOG" not in active_types:
            return {"found": False, "reason": "not_file_chooser"}
        parent_wid = active_props.get("transient_for")
        parent_props = (
            self._read_x11_window_props(parent_wid, _X11_XPROP_PARENT_FIELDS)
            if isinstance(parent_wid, int) and parent_wid > 0 and parent_wid != active_wid
            else None
        )
        return _verify_x11_file_dialog_props(
            active_wid,
            active_props,
            parent_props,
            expected_pids=pids,
            expected_profile_dir=self._profile_dir,
            allow_any_title=allow_any_title,
        )

    def _click_control(self, ctrl: Mapping[str, Any], *, not_submitted: bool, submitting: bool = False) -> None:
        if "receipt_id" in ctrl:
            res = self._run_atspi(
                "download_receipt", ctrl["receipt_id"], ctrl["receipt_url"], str(ctrl["index"]),
                ctrl["role"], ctrl["name"], ctrl["format"], not_submitted=False,
            )
            if not res.get("do_action"):
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
            return
        if "verified_editor" in ctrl:
            duration_args = (str(ctrl["duration_seconds"]),) if "duration_seconds" in ctrl else ()
            policy_args = (
                (json.dumps(dict(ctrl["hd_download_policy"]), separators=(",", ":"), ensure_ascii=False),)
                if duration_args and isinstance(ctrl.get("hd_download_policy"), Mapping)
                else ()
            )
            res = self._run_atspi(
                "act", str(ctrl["index"]), "click", ctrl["role"], ctrl["name"], ctrl["verified_editor"],
                *duration_args, *policy_args, not_submitted=False,
            )
            if not res.get("do_action"):
                if (res.get("action_attempted") is False and ctrl["role"] == "menu item"
                        and ctrl["verified_editor"].startswith("flow.google.com/project/")):
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
                raise UiDriverError("BROWSER_UNAVAILABLE", state="unknown", not_submitted=False)
            return
        extra_args: tuple[str, ...] = ("--skip-grid-tiles",) if (not submitting and ctrl.get("snapshot_mode") == "quote") else ()
        res = self._run_atspi("act", str(int(ctrl["index"])), "click", *extra_args, not_submitted=not_submitted)
        if res.get("do_action"):
            return
        if submitting and res.get("action_attempted") is not False:
            # doAction 已调用时，False 或丢失的回执都不能证明页面没有收到输入。
            raise UiDriverError("BROWSER_UNAVAILABLE", state="unknown", not_submitted=False)
        bbox = ctrl.get("bbox")
        if isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0:
            self._click_bbox(bbox, not_submitted=not_submitted)
            return
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

    def _close_settings_popover(self, snap: dict[str, Any], *, not_submitted: bool) -> dict[str, Any]:
        if not _is_settings_popover_open(snap):
            return snap
        self._press_escape(not_submitted=not_submitted)
        deadline = time.monotonic() + 1.5
        first_poll = True
        while True:
            if not first_poll:
                time.sleep(0.15)
            first_poll = False
            snap = self._snapshot(not_submitted=not_submitted)
            if not _is_settings_popover_open(snap) or time.monotonic() >= deadline:
                return snap

    def _click_radio_and_wait_checked(
        self,
        snap: dict[str, Any],
        matcher: Any,
        *,
        wait_price_refresh: bool = False,
    ) -> tuple[dict[str, Any], bool]:
        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        target = next((c for c in controls if matcher(c)), None)
        if target is None:
            return snap, False
        if {"selected", "checked", "pressed"} & set(target.get("states", [])):
            return snap, True
        prior_price = (
            _video_generation_credits(
                [str(t) for t in snap.get("texts", []) if isinstance(t, str)],
                controls,
                _extract_observed_balance(snap),
            )
            if wait_price_refresh
            else None
        )
        self._click_control(target, not_submitted=True)
        deadline = time.monotonic() + 1.5
        first_poll = True
        while True:
            if not first_poll:
                time.sleep(0.15)
            first_poll = False
            snap = self._snapshot(not_submitted=True)
            cur_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
            cur_target = next((c for c in cur_controls if matcher(c)), None)
            if cur_target is not None and ({"selected", "checked", "pressed"} & set(cur_target.get("states", []))):
                if wait_price_refresh:
                    cur_price = _video_generation_credits(
                        [str(t) for t in snap.get("texts", []) if isinstance(t, str)],
                        cur_controls,
                        _extract_observed_balance(snap),
                    )
                    # 真实价格已随单选态变更时直接复用本帧，避免多余等待与二次全树扫描。
                    if cur_price is not None and prior_price is not None and cur_price != prior_price:
                        return snap, True
                    time.sleep(0.2)
                    snap = self._snapshot(not_submitted=True)
                return snap, True
            if time.monotonic() >= deadline:
                break
        self._close_settings_popover(snap, not_submitted=True)
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _ensure_popover_video_mode(self, snap: dict[str, Any]) -> dict[str, Any]:
        def is_video(c: Mapping[str, Any]) -> bool:
            return (
                c.get("role") in ("radio button", "toggle button") and not c.get("in_grid")
                and str(c.get("name", "")).strip().lower() in ("视频", "video")
            )

        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        videos = [c for c in controls if is_video(c)]
        if not videos:
            return snap

        # 优先选弹层单选。网格的同名筛选是 toggle，按下状态与创作模式无关。
        modes = [c for c in videos if c["role"] == "radio button"]
        if not modes:
            trigger, is_trigger = _find_settings_trigger_button(controls)
            panel = controls[controls.index(trigger) + 1:] if trigger is not None and is_trigger else controls
            # 兼容旧版弹层 toggle。缺少触发器边界时，须能辨认图片/视频模式对。
            if not any(str(c.get("name", "")).strip().lower() in ("所有媒体", "all media") for c in panel):
                modes = [
                    c for i, c in enumerate(panel) if is_video(c) and (
                        is_trigger or (i > 0 and panel[i - 1].get("role") == "toggle button"
                                       and str(panel[i - 1].get("name", "")).strip().lower() in ("图片", "image"))
                    )
                ]
        if len(modes) != 1 or "enabled" not in modes[0].get("states", []):
            if not modes and _is_direct_video_command_popover(controls):
                return snap
            self._close_settings_popover(snap, not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        mode = modes[0]
        snap, _ = self._click_radio_and_wait_checked(
            snap,
            lambda c: is_video(c) and c["role"] == mode["role"] and "enabled" in c.get("states", [])
            and (c["role"] == "radio button" or c.get("index") == mode.get("index")),
        )
        if not _is_settings_popover_open(snap):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        return snap

    def _apply_video_duration(self, snap: dict[str, Any], requested: int, output_count: int) -> dict[str, Any]:
        observed = _extract_observed_video_duration_seconds(snap)
        if requested not in (8, 15) or observed is None:
            self._close_settings_popover(snap, not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        controls = snap["controls"]
        slider = _video_duration_slider(controls, output_count)
        if not any(c.get("role") == "slider" and not c.get("in_grid") for c in controls):
            if observed == requested:
                return snap
        elif (slider and slider.get("duration_seconds") == observed and _is_settings_popover_open(snap)
              and _matches_omni_12_flash_popover_signature(snap)):
            if observed == requested:
                return snap
            url = snap["address_url"]
            prior_price = _video_generation_credits(snap["texts"], controls, _extract_observed_balance(snap))
            dur_extra: tuple[str, ...] = ("--skip-grid-tiles",) if slider.get("snapshot_mode") == "quote" else ()
            result = self._run_atspi(
                "set_video_duration", url, str(slider["index"]), str(observed), str(requested), str(output_count),
                *dur_extra,
                not_submitted=True,
            )
            if result.get("do_action"):
                deadline = time.monotonic() + 3
                while True:
                    time.sleep(0.2)
                    snap = self._snapshot(not_submitted=True)
                    check_auth_and_region_gates(snap, not_submitted=True)
                    if snap.get("address_url") != url or not _is_settings_popover_open(snap):
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    current = _video_duration_slider(snap["controls"], output_count)
                    if (current and current.get("duration_seconds") == requested
                            and _matches_omni_12_flash_popover_signature(snap)
                            and _extract_observed_video_duration_seconds(snap) == requested):
                        # 8 秒与 15 秒切换时费用可能落后于正文，不能用旧价格通过提交上限。
                        price = _video_generation_credits(snap["texts"], snap["controls"], _extract_observed_balance(snap))
                        if price is not None and (price != prior_price or observed not in (8, 15)):
                            return snap
                    if time.monotonic() >= deadline:
                        break
        self._close_settings_popover(snap, not_submitted=True)
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _select_model_from_family_menu(
        self,
        snap: dict[str, Any],
        *,
        acceptable_models: tuple[str, ...],
        require_omni12_signature: bool = False,
    ) -> tuple[dict[str, Any], str]:
        def _has_disallowed_selected(cur_controls: Sequence[Mapping[str, Any]]) -> bool:
            for ctrl in cur_controls:
                if not isinstance(ctrl, Mapping) or ctrl.get("in_grid"):
                    continue
                states = set(ctrl.get("states", ()))
                if not ({"selected", "checked", "pressed"} & states):
                    continue
                label = f"{ctrl.get('name', '')} {ctrl.get('text', '')} {ctrl.get('description', '')}".strip().lower()
                if any(k in label for k in ("omni", "veo", "lyria")) and _is_disallowed_model_label(label):
                    return True
            return False

        def _button_active_label(btn: Mapping[str, Any]) -> str:
            parts: list[str] = []
            for key in ("text", "name", "description"):
                raw = str(btn.get(key) or "").strip()
                if raw and raw not in parts:
                    parts.append(raw)
            return " ".join(parts).strip()

        def _non_card_texts(cur_snap: Mapping[str, Any]) -> list[str]:
            card_texts = {
                str(t).strip()
                for card in cur_snap.get("cards", ())
                if isinstance(card, Mapping)
                for t in (card.get("name"), *(card.get("texts") or ()))
                if isinstance(t, str) and t.strip()
            }
            visible_ctrl_texts: set[str] = set()
            hidden_menu_texts: set[str] = set()
            for ctrl in cur_snap.get("controls", ()):
                if not isinstance(ctrl, Mapping) or ctrl.get("in_grid"):
                    continue
                c_states = set(ctrl.get("states", ()))
                pieces = [str(ctrl.get(k) or "").strip() for k in ("name", "text", "description")]
                if ctrl.get("role") == "menu item" and ("showing" not in c_states or ({"hidden", "invisible"} & c_states)):
                    hidden_menu_texts.update(p for p in pieces if p)
                elif not ({"hidden", "invisible"} & c_states):
                    visible_ctrl_texts.update(p for p in pieces if p)
            ignored = card_texts | (hidden_menu_texts - visible_ctrl_texts)
            return [
                t.strip()
                for t in cur_snap.get("texts", ())
                if isinstance(t, str) and t.strip() and t.strip() not in ignored
            ]

        def _model_menu_items(cur_snap: Mapping[str, Any]) -> list[Mapping[str, Any]]:
            items: list[Mapping[str, Any]] = []
            for c in cur_snap.get("controls", []):
                if not isinstance(c, Mapping) or c.get("role") != "menu item" or c.get("in_grid"):
                    continue
                c_states = set(c.get("states", ()))
                if "showing" not in c_states or ({"hidden", "invisible"} & c_states):
                    continue
                low = f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".strip().lower()
                if any(k in low for k in ("omni", "veo", "lyria")):
                    items.append(c)
            return items

        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        model_btn = _find_model_family_button(controls)
        if model_btn is None:
            self._close_settings_popover(snap, not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        target_families = {fam for fam in ("omni", "veo", "lyria") if any(fam in want for want in acceptable_models)}
        other_families = {"omni", "veo", "lyria"} - target_families

        def _label_has_model_conflict(raw_label: str) -> bool:
            low = raw_label.strip().lower()
            if not any(k in low for k in ("omni", "veo", "lyria")):
                return False
            return _is_disallowed_model_label(low) or any(other in low for other in other_families)

        def _has_non_card_model_conflict(cur_snap: Mapping[str, Any]) -> bool:
            if any(_label_has_model_conflict(t) for t in _non_card_texts(cur_snap)):
                return True
            for ctrl in cur_snap.get("controls", ()):
                if not isinstance(ctrl, Mapping) or ctrl.get("in_grid"):
                    continue
                c_states = set(ctrl.get("states", ()))
                if {"hidden", "invisible"} & c_states:
                    continue
                if ctrl.get("role") == "menu item" and "showing" not in c_states:
                    continue
                label = f"{ctrl.get('name', '')} {ctrl.get('text', '')} {ctrl.get('description', '')}"
                if _label_has_model_conflict(label):
                    return True
            return False

        has_disallowed_selected = _has_disallowed_selected(controls)
        btn_label = _button_active_label(model_btn)
        btn_low = btn_label.lower()
        btn_mentions_model = any(k in btn_low for k in ("omni", "veo", "lyria"))
        btn_disallowed = btn_mentions_model and _is_disallowed_model_label(btn_low)
        has_initial_conflict = _has_non_card_model_conflict(snap)
        started_on_disallowed = has_disallowed_selected or btn_disallowed or has_initial_conflict

        # 优先凭真实模型触发按钮状态与弹层特征免开二级菜单（零额外点击/扫描）；遇到 Lite/停用/假标签/缺标签仍开菜单核选或切回。
        if (
            not started_on_disallowed
            and btn_mentions_model
            and any(want in btn_low for want in acceptable_models)
            and not any(other in btn_low for other in other_families)
            and not _model_menu_items(snap)
            and (not require_omni12_signature or _matches_omni_12_flash_popover_signature(snap))
        ):
            btn_text = str(model_btn.get("text") or "").strip()
            verified_label = btn_text if any(want in btn_text.lower() for want in acceptable_models) else btn_label
            _emit_stage_diag("model_select", mode="already_active")
            return snap, verified_label

        # 若当前停在 Veo Lite / 退役模型，只要存在可用模型系列菜单，就仅在菜单内存在唯一受支持目标时安全切回。
        self._click_control(model_btn, not_submitted=True)

        menu_items: list[Mapping[str, Any]] = []
        deadline = time.monotonic() + 1.5
        first_poll = True
        while True:
            if not first_poll:
                time.sleep(0.15)
            first_poll = False
            snap = self._snapshot(not_submitted=True)
            menu_items = _model_menu_items(snap)
            if menu_items or time.monotonic() >= deadline:
                break

        if not menu_items:
            self._close_settings_popover(snap, not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        valid_matches: list[Mapping[str, Any]] = []
        for item in menu_items:
            states = set(item.get("states", []))
            if "enabled" not in states or "showing" not in states or ({"hidden", "invisible", "disabled", "defunct"} & states):
                continue
            label = f"{item.get('name', '')} {item.get('text', '')} {item.get('description', '')}".strip()
            low = label.lower()
            if _is_disallowed_model_label(low) or any(other in low for other in other_families):
                continue
            if any(want in low for want in acceptable_models):
                valid_matches.append(item)

        if len(valid_matches) != 1:
            self._press_escape(not_submitted=True)
            snap = self._snapshot(not_submitted=True)
            self._close_settings_popover(snap, not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        target_item = valid_matches[0]
        verified_label = str(target_item.get("name") or target_item.get("text") or "").strip()
        self._click_control(target_item, not_submitted=True)

        # 点击后确认二级菜单已关闭且设置弹层仍在，否则 Esc + CAPABILITY_UNAVAILABLE
        close_deadline = time.monotonic() + 1.5
        first_close = True
        menu_closed = False
        while True:
            if not first_close:
                time.sleep(0.15)
            first_close = False
            snap = self._snapshot(not_submitted=True)
            if not _model_menu_items(snap) and _is_settings_popover_open(snap):
                menu_closed = True
                break
            if time.monotonic() >= close_deadline:
                break

        if not menu_closed:
            self._press_escape(not_submitted=True)
            snap = self._snapshot(not_submitted=True)
            self._close_settings_popover(snap, not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        def _post_switch_verified(cur_snap: Mapping[str, Any]) -> bool:
            if not _is_settings_popover_open(cur_snap) or _model_menu_items(cur_snap):
                return False
            cur_ctrls = [c for c in cur_snap.get("controls", ()) if isinstance(c, Mapping)]
            if _has_disallowed_selected(cur_ctrls):
                return False
            cur_btn = _find_model_family_button(cur_ctrls)
            if cur_btn is None:
                return False
            cur_btn_low = _button_active_label(cur_btn).lower()
            if any(k in cur_btn_low for k in ("omni", "veo", "lyria")):
                if _is_disallowed_model_label(cur_btn_low) or any(other in cur_btn_low for other in other_families):
                    return False
                if not any(want in cur_btn_low for want in acceptable_models):
                    return False
            # 无论模型按钮是否回显名称，选中后弹层正文与非网格可见控件均不得残留 Lite/停用/他系模型标签。
            if _has_non_card_model_conflict(cur_snap):
                return False
            if require_omni12_signature and not _matches_omni_12_flash_popover_signature(cur_snap):
                return False
            return True

        verify_deadline = time.monotonic() + 0.9
        while not _post_switch_verified(snap):
            if not _is_settings_popover_open(snap) or time.monotonic() >= verify_deadline:
                self._close_settings_popover(snap, not_submitted=True)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            time.sleep(0.15)
            snap = self._snapshot(not_submitted=True)

        _emit_stage_diag(
            "model_select",
            mode="recovered_from_disallowed" if started_on_disallowed else "selected_from_menu",
        )
        return snap, verified_label

    def _read_balance_from_account_panel(
        self,
        snap: dict[str, Any],
        *,
        not_submitted: bool,
        refresh_before_click: bool = False,
    ) -> tuple[int | float | None, dict[str, Any]]:
        direct_bal = _extract_observed_balance(snap)
        if direct_bal is not None:
            return direct_bal, snap

        def _is_flow_music_snap(cur_snap: Mapping[str, Any]) -> bool:
            return (
                "flowmusic" in str(cur_snap.get("address_url", "")).lower()
                or any("google flow music" in str(t).lower() for t in cur_snap.get("texts", []))
            )

        def _find_acct_btn(cur_snap: Mapping[str, Any]) -> Mapping[str, Any] | None:
            cur_controls = [c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]
            account_keywords = ("账号详情", "account details", "google account")
            if _is_flow_music_snap(cur_snap):
                account_keywords = (*account_keywords, "settings menu")
            return next(
                (
                    c
                    for c in cur_controls
                    if c.get("role") in ("button", "push button")
                    and "enabled" in c.get("states", [])
                    and any(
                        kw in f"{c.get('name', '')} {c.get('text', '')}".strip().lower()
                        for kw in account_keywords
                    )
                ),
                None,
            )

        acct_btn = _find_acct_btn(snap)
        if (
            acct_btn is None
            and not_submitted
            and snap.get("snapshot_mode") == "quote"
            and int(snap.get("skipped_grid_tiles") or 0) > 0
        ):
            snap = self._snapshot_full(not_submitted=True, reason="missing_account_button")
            direct_bal = _extract_observed_balance(snap)
            if direct_bal is not None:
                return direct_bal, snap
            acct_btn = _find_acct_btn(snap)
        if acct_btn is None and not (refresh_before_click and _is_flow_music_snap(snap)):
            return None, snap
        if refresh_before_click:
            # 音乐下载菜单遮住账户入口，关闭后才能找到按钮和当前索引。
            snap = self._snapshot(not_submitted=not_submitted)
            direct_bal = _extract_observed_balance(snap)
            if direct_bal is not None:
                return direct_bal, snap
            acct_btn = _find_acct_btn(snap)
            if acct_btn is None:
                return None, snap

        opened_music_settings_menu = (
            _is_flow_music_snap(snap)
            and "settings menu" in str(acct_btn.get("name", "")).strip().lower()
        )
        self._click_control(acct_btn, not_submitted=not_submitted)
        panel_snap = snap
        bal: int | float | None = None
        outer_failed = False
        try:
            deadline = time.monotonic() + 1.5
            first_poll = True
            while True:
                if not first_poll:
                    time.sleep(0.15)
                first_poll = False
                panel_snap = self._snapshot(not_submitted=not_submitted)
                bal = _extract_observed_balance(panel_snap)
                if bal is None and opened_music_settings_menu:
                    # flowmusic.app 的 Settings menu 将余额渲染为独立的 `<N> credits` 链接/菜单项。
                    for ctrl in panel_snap.get("controls", []):
                        if not isinstance(ctrl, Mapping) or ctrl.get("role") not in ("link", "menu item"):
                            continue
                        m = re.fullmatch(
                            r"\s*(\d[\d,]*(?:\.\d+)?)\s*credits?\s*",
                            str(ctrl.get("name", "")),
                            re.IGNORECASE,
                        )
                        if m:
                            bal = _parse_credit_number(m.group(1))
                            break
                if bal is not None or time.monotonic() >= deadline:
                    break
        except BaseException:
            outer_failed = True
            raise
        finally:
            try:
                panel_controls = [c for c in panel_snap.get("controls", []) if isinstance(c, Mapping)]
                close_btn = next(
                    (
                        c
                        for c in panel_controls
                        if c.get("role") in ("button", "push button")
                        and "enabled" in c.get("states", [])
                        and any(
                            kw in f"{c.get('name', '')} {c.get('text', '')}".strip().lower()
                            for kw in ("关闭账号面板", "close account", "关闭账号")
                        )
                    ),
                    None,
                )
                if close_btn is not None:
                    self._click_control(close_btn, not_submitted=not_submitted)
                else:
                    self._press_escape(not_submitted=not_submitted)
                snap = self._snapshot(not_submitted=not_submitted)
            except UiDriverError:
                # 外层已因浏览器/AT-SPI 异常中断时，关闭面板引发的二次异常不可覆盖原始异常。
                if not outer_failed:
                    raise
        return bal, snap

    def _return_from_asset_detail_to_project_grid(
        self,
        snap: dict[str, Any],
        *,
        project_id: str,
        not_submitted: bool,
    ) -> dict[str, Any]:
        """Return from `/project/<pid>/edit/<aid>` to `/project/<pid>` so the account avatar button is visible."""
        route = _project_route(snap)
        if not route or route[0] != project_id or not route[1]:
            return snap

        def _find_back_btn(cur_snap: Mapping[str, Any]) -> Mapping[str, Any] | None:
            cur_controls = [c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]
            return next(
                (
                    c
                    for c in cur_controls
                    if c.get("role") in ("button", "push button", "link")
                    and "enabled" in c.get("states", [])
                    and any(
                        kw in f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".strip().lower()
                        for kw in (
                            "返回按钮", "返回上一页", "完成场景编辑",
                            "go back", "back to project", "finish scene editing", "done editing scene", "返回",
                        )
                    )
                    and not any(
                        bad in f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".strip().lower()
                        for bad in ("feedback", "playback", "反馈", "回放", "倒退")
                    )
                ),
                None,
            )

        back_btn = _find_back_btn(snap)
        if back_btn is None and any(
            isinstance(c, Mapping) and c.get("in_menu") for c in snap.get("controls", [])
        ):
            # 仅当上一步停留在下载菜单快照（in_menu=True）时，刷新一次以取回详情页返回按钮。
            snap = self._snapshot(not_submitted=not_submitted)
            route = _project_route(snap)
            if not route or route[0] != project_id or not route[1]:
                return snap
            back_btn = _find_back_btn(snap)

        if back_btn is None:
            return snap

        self._click_control(back_btn, not_submitted=not_submitted)
        deadline = time.monotonic() + 2.5
        while True:
            time.sleep(0.2)
            cur = self._snapshot(not_submitted=not_submitted)
            cur_route = _project_route(cur)
            if cur_route is not None and cur_route[0] == project_id and cur_route[1] is None:
                return self._dismiss_whats_new_modal(cur, channel="flow_video", not_submitted=not_submitted)
            if _extract_observed_balance(cur) is not None:
                return cur
            if time.monotonic() >= deadline:
                return cur

    def _prepare_flow_music_producer_ui(
        self,
        snap: dict[str, Any],
        *,
        model_id: str,
        parameters: Mapping[str, Any],
    ) -> tuple[dict[str, Any], str]:
        """Handle redesigned flowmusic.app Producer/Compose layout (`Chat settings` -> `Instrument`, `Toggle compose panel`)."""
        acceptable_models = resolve_target_model_labels("flow_music", model_id)
        verified_model_label: str | None = None

        def _ctrl_by_name(cur_snap: Mapping[str, Any], name_sub: str, roles: tuple[str, ...]) -> Mapping[str, Any] | None:
            for c in cur_snap.get("controls", []):
                if not isinstance(c, Mapping) or c.get("role") not in roles:
                    continue
                if "enabled" not in c.get("states", []):
                    continue
                if name_sub in str(c.get("name", "")).strip().lower():
                    return c
            return None

        # 1) 通过 Chat settings -> Instrument 核实或切换目标 Lyria 模型（拒绝 Lite/退役型号）
        chat_settings_btn = _ctrl_by_name(snap, "chat settings", ("button", "push button"))
        if (
            chat_settings_btn is None
            and _ctrl_by_name(snap, "toggle compose panel", ("button", "push button", "toggle button")) is not None
        ):
            # 冷切到 Flow Music 标签时 Producer 底部栏可能晚于顶栏水合，短暂重试一次再读。
            time.sleep(0.4)
            snap = self._snapshot(not_submitted=True)
            chat_settings_btn = _ctrl_by_name(snap, "chat settings", ("button", "push button"))
        if chat_settings_btn is not None:
            self._click_control(chat_settings_btn, not_submitted=True)
            menu_snap = snap
            inst_item: Mapping[str, Any] | None = None
            deadline = time.monotonic() + 2.5
            while True:
                time.sleep(0.15)
                menu_snap = self._snapshot(not_submitted=True)
                inst_item = _ctrl_by_name(menu_snap, "instrument", ("menu item", "button", "push button"))
                if inst_item is not None or time.monotonic() >= deadline:
                    break
            if inst_item is not None:
                inst_label = str(inst_item.get("name", "")).strip()
                inst_low = inst_label.lower()
                if not _is_disallowed_model_label(inst_low):
                    for want in acceptable_models:
                        if want in inst_low:
                            verified_model_label = want
                            break
                if verified_model_label is None:
                    self._click_control(inst_item, not_submitted=True)
                    sub_deadline = time.monotonic() + 2.5
                    sub_snap = menu_snap
                    target_opt: Mapping[str, Any] | None = None
                    while True:
                        time.sleep(0.15)
                        sub_snap = self._snapshot(not_submitted=True)
                        for want in acceptable_models:
                            cand = next(
                                (
                                    c
                                    for c in sub_snap.get("controls", [])
                                    if isinstance(c, Mapping)
                                    and c.get("role") in ("menu item", "radio button", "button", "push button", "list item")
                                    and "enabled" in c.get("states", [])
                                    and want in str(c.get("name", "")).strip().lower()
                                    and "instrument" not in str(c.get("name", "")).strip().lower()
                                    and not _is_disallowed_model_label(str(c.get("name", "")))
                                ),
                                None,
                            )
                            if cand is not None:
                                target_opt = cand
                                verified_model_label = want
                                break
                        if target_opt is not None or time.monotonic() >= sub_deadline:
                            break
                    if target_opt is not None:
                        self._click_control(target_opt, not_submitted=True)
                        time.sleep(0.2)
            # 无论是否命中菜单项，统一关闭 Chat settings 弹层，保持页面整洁。
            self._press_escape(not_submitted=True)
            time.sleep(0.15)
            snap = self._snapshot(not_submitted=True)
            if _ctrl_by_name(snap, "instrument", ("menu item",)) is not None:
                self._press_escape(not_submitted=True)
                time.sleep(0.15)
                snap = self._snapshot(not_submitted=True)

        if verified_model_label is None:
            verified_model_label = verify_active_model_in_snapshot(snap, channel="flow_music", model_id=model_id)

        # 2) 若 Compose 侧栏折叠在屏外（width<=0 或 x>=1200），点 Toggle compose panel 展开。
        def _compose_visible(cur_snap: Mapping[str, Any]) -> bool:
            for c in cur_snap.get("controls", []):
                if not isinstance(c, Mapping):
                    continue
                cname = str(c.get("name", "")).strip().lower()
                if cname in ("sound description", "generate"):
                    bbox = c.get("bbox")
                    if isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[0]) < 1200:
                        return True
            return False

        if not _compose_visible(snap):
            toggle_btn = _ctrl_by_name(snap, "toggle compose panel", ("button", "push button", "toggle button"))
            if toggle_btn is not None:
                self._click_control(toggle_btn, not_submitted=True)
                deadline = time.monotonic() + 1.4
                while True:
                    time.sleep(0.15)
                    snap = self._snapshot(not_submitted=True)
                    if _compose_visible(snap) or time.monotonic() >= deadline:
                        break

        # 3) 按请求同步纯音乐开关（Toggle instrumental mode）
        if parameters.get("instrumental") is not None:
            want_inst = bool(parameters["instrumental"])
            inst_toggle = _ctrl_by_name(snap, "toggle instrumental mode", ("toggle button", "check box", "button"))
            if inst_toggle is not None:
                is_checked = "checked" in inst_toggle.get("states", []) or "pressed" in inst_toggle.get("states", [])
                if is_checked != want_inst:
                    self._click_control(inst_toggle, not_submitted=True)
                    time.sleep(0.2)
                    snap = self._snapshot(not_submitted=True)

        return snap, verified_model_label

    def _dismiss_whats_new_modal(
        self,
        snap: dict[str, Any],
        *,
        channel: str,
        not_submitted: bool,
    ) -> dict[str, Any]:
        """Dismiss strictly informational Google Flow '最新资讯 / 更新日志' (What's New) overlays."""
        if channel != "flow_video":
            return snap

        forbidden_kws = (
            "sign in", "password", "payment", "billing", "subscribe",
            "terms", "privacy policy", "consent", "accept", "agree",
            "登录", "密码", "付款", "订阅", "购买", "条款", "同意", "授权", "隐私政策",
        )
        # 仅在项目页纯通知双按钮 Esc 路径识别静态会员身份文本，不豁免控件或长句。
        static_member_identities = frozenset({"flow ultra subscriber", "google ai ultra subscriber"})
        project_esc_button_sets = (
            frozenset({"查看所有更新日志", "开始使用"}),
            frozenset({"view all updates", "get started"}),
        )

        def _announcement_only(cur_snap: Mapping[str, Any], *, allow_member_identity: bool = False) -> bool:
            raw_texts = [t.strip().lower() for t in cur_snap.get("texts", []) if isinstance(t, str) and t.strip()]
            controls = [c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]
            if allow_member_identity:
                raw_texts = [t for t in raw_texts if " ".join(t.split()) not in static_member_identities]
            ctrl_texts = [
                " ".join(str(c.get(k, "")).strip().lower() for k in ("name", "text", "description") if c.get(k))
                for c in controls
            ]
            joined = " ".join(raw_texts + ctrl_texts)
            if any(kw in joined for kw in forbidden_kws):
                return False
            # 若工作台输入区已可直接编辑，说明当前并非阻塞性公告浮层。
            if any(c.get("role") in ("entry", "text") and "editable" in c.get("states", []) for c in controls):
                return False
            return True

        def _is_benign_project_notice_control(ctrl: Mapping[str, Any], expected_buttons: frozenset[str]) -> bool:
            role = ctrl.get("role")
            states = ctrl.get("states", [])
            if not isinstance(states, list) or "editable" in states:
                return False
            name = str(ctrl.get("name", "")).strip().casefold()
            if role in ("button", "push button"):
                return "enabled" in states and name in expected_buttons
            if role == "link":
                return True
            if role == "list item":
                return name == ""
            if role == "internal frame":
                return name in ("更新日志", "changelog")
            return False

        def _click_modal_btn(ctrl: Mapping[str, Any]) -> None:
            bbox = ctrl.get("bbox")
            if isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0:
                self._click_bbox(bbox, not_submitted=not_submitted)
                return
            self._click_control(ctrl, not_submitted=not_submitted)

        for _ in range(6):
            raw_controls = snap.get("controls")
            raw_texts = snap.get("texts")
            if (
                not isinstance(snap.get("address_url", ""), str)
                or not isinstance(raw_controls, list)
                or not isinstance(raw_texts, list)
                or not all(isinstance(c, Mapping) and isinstance(c.get("states", []), list) for c in raw_controls)
                or not all(isinstance(t, str) for t in raw_texts)
            ):
                return snap
            buttons = [
                c
                for c in raw_controls
                if c.get("role") in ("button", "push button") and "enabled" in c.get("states", [])
            ]
            all_button_names = frozenset(
                str(c.get("name", "")).strip().casefold()
                for c in raw_controls
                if c.get("role") in ("button", "push button")
            )
            text_set = {t.strip().casefold() for t in raw_texts if t.strip()}
            names = frozenset(str(c.get("name", "")).strip().casefold() for c in buttons)
            has_news_header = {"最新资讯", "更新日志"} <= text_set or {"what's new", "changelog"} <= text_set
            route = _project_route(snap)
            if route is not None and route[1] is None and any(pair <= all_button_names for pair in project_esc_button_sets):
                # 项目页双按钮公告仅按 Esc 退出；出现额外/禁用/未知控件或敏感词时直接返回，绝不兜底点击“开始使用”。
                if (
                    snap.get("has_document") is False
                    or snap.get("doc_busy") is True
                    or snap.get("file_dialogs")
                    or len(buttons) != 2
                    or names not in project_esc_button_sets
                    or not all(_is_benign_project_notice_control(c, names) for c in raw_controls)
                    or not _announcement_only(snap, allow_member_identity=has_news_header)
                ):
                    return snap
                self._press_escape(not_submitted=not_submitted)
                time.sleep(0.4)
                return self._snapshot(not_submitted=not_submitted)
            if not _announcement_only(snap):
                return snap
            if not has_news_header:
                return snap
            label_of = lambda c: " ".join(
                part for part in (str(c.get("name") or "").strip(), str(c.get("text") or "").strip()) if part
            ).lower()
            finish_btn = next(
                (
                    c
                    for c in buttons
                    if label_of(c) in (
                        "开始使用", "开始使用 开始使用", "get started", "get started get started",
                        "got it", "got it got it", "done", "done done", "知道了", "知道了 知道了",
                    )
                ),
                None,
            )
            if finish_btn is not None:
                _click_modal_btn(finish_btn)
                time.sleep(0.4)
                snap = self._snapshot(not_submitted=not_submitted)
                continue
            next_btn = next(
                (
                    c
                    for c in buttons
                    if label_of(c) in ("next", "next next", "下一步", "下一步 下一步")
                ),
                None,
            )
            if next_btn is not None:
                _click_modal_btn(next_btn)
                time.sleep(0.4)
                snap = self._snapshot(not_submitted=not_submitted)
                continue
            break
        return snap

    def _navigate_to_channel(
        self,
        channel: str,
        *,
        preserve_if_same_origin: bool,
        not_submitted: bool,
        expected_project_id: str | None = None,
        attempt_id: str | None = None,
    ) -> dict[str, Any]:
        # 共享导航前统一防切页：确认有效且未过期的他单高清下载在途时，禁止其他核价/新提交/查询/取消切离原详情页。
        self._guard_active_hd_pending_before_navigation(attempt_id=attempt_id, not_submitted=not_submitted)
        base_url = self._channel_url(channel)
        valid_project_id = (
            expected_project_id
            if channel == "flow_video"
            and isinstance(expected_project_id, str)
            and re.fullmatch(r"[A-Za-z0-9_-]+", expected_project_id)
            else None
        )
        target_url = (
            urllib.parse.urljoin(base_url, f"project/{valid_project_id}")
            if valid_project_id is not None
            else base_url
        )

        def _snap_on_target(cur_snap: Mapping[str, Any]) -> bool:
            raw = cur_snap.get("address_url")
            cur = raw if isinstance(raw, str) else ""
            if not cur_snap.get("has_document"):
                return False
            if valid_project_id is not None:
                route = _project_route(cur_snap)
                return route is not None and route[0] == valid_project_id
            return _url_matches_channel(cur, base_url)

        def _snap_ready(cur_snap: Mapping[str, Any]) -> bool:
            if not cur_snap.get("doc_busy"):
                return True
            # Flow Music 等长连接 SPA 在完全渲染后仍可能持续上报 doc_busy=True；
            # 仅当同时具备正文与可交互控件时视作已水合，空白或 loading 页仍继续等待。
            return len(cur_snap.get("texts", [])) >= 3 and len(cur_snap.get("controls", [])) >= 3

        def _exit_detail_if_needed(cur_snap: dict[str, Any]) -> dict[str, Any]:
            # 若上轮或人工操作将 Flow 视频标签留在 `/project/<pid>/edit/<aid>` 场景编辑页，自动点返回回到项目主网格后再核价/提交。
            if channel == "flow_video" and valid_project_id is None:
                route = _project_route(cur_snap)
                if route is not None and route[1]:
                    cur_snap = self._return_from_asset_detail_to_project_grid(
                        cur_snap, project_id=route[0], not_submitted=not_submitted
                    )
            return cur_snap

        snap = self._snapshot(not_submitted=not_submitted)
        if snap.get("file_dialogs"):
            # 未归属本次上传的残留/人工打开文件选择器：普通工作前明确阻断，只读查询安全暂停，绝不盲点或擅自关闭。
            if not_submitted:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            return snap
        if channel in ("flow_video", "flow_music"):
            entry_url = str(snap.get("address_url") or "")
            if _is_google_auth_url(entry_url):
                # 当前已在真实 Google 登录/账号选择页（可能正在人工登录）：绝不切标签、绝不新开标签或操作 UI。
                raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
            if _is_flow_marketing_or_signed_out_home(snap, channel=channel, base_url=base_url):
                # 官方未登录营销首页（无创作框且带 Create with Google Flow/登录入口）：直接报 AUTH_REQUIRED，不循环开新页。
                raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
        def _prune_tabs_if_bloated(ready_snap: dict[str, Any]) -> dict[str, Any]:
            # 仅当真实页面标签数 > 2 时关闭多余非活动旧标签（保留当前页及各渠道最多 1 个标签），避免历史标签无限累积。
            tab_count = ready_snap.get("tab_count")
            if isinstance(tab_count, int) and tab_count > 2:
                try:
                    self._run_atspi("close_redundant_tabs", not_submitted=not_submitted)
                except UiDriverError:
                    pass
            return ready_snap

        def _try_navigate_tab_in_place(cur_snap: Mapping[str, Any]) -> bool:
            # 已停留在同渠道且无未提交草稿时，通过地址栏原地跳转，避免 ProcessSingleton 反复新开标签。
            if project_only or channel not in ("flow_video", "flow_music"):
                return False
            cur_url = str(cur_snap.get("address_url") or "")
            if not _url_matches_channel(cur_url, base_url):
                return False
            if _has_non_empty_user_draft(cur_snap):
                return False
            focus_res = self._run_atspi("focus_address", not_submitted=not_submitted)
            if not focus_res.get("ok"):
                return False
            if not focus_res.get("focused"):
                bbox = focus_res.get("bbox")
                if not (isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0):
                    return False
                self._click_bbox(bbox, not_submitted=not_submitted)
            self._paste_text(target_url, not_submitted=not_submitted)
            self._press_key("Return", not_submitted=not_submitted)
            return True

        project_only = False
        active_snap = snap
        if preserve_if_same_origin and _snap_on_target(snap) and (
            _snap_ready(snap)
            or (channel == "flow_music" and (_is_flow_music_side_chat_view(snap) or _has_flow_music_attached_draft(snap)))
        ):
            snap = self._dismiss_whats_new_modal(_exit_detail_if_needed(snap), channel=channel, not_submitted=not_submitted)
            # 只在提交前从没有创作入口的正式首页寻找项目，已绑定任务仍按项目 ID 导航。
            if (channel == "flow_video" and base_url == FLOW_VIDEO_URL and not_submitted and expected_project_id is None
                    and re.fullmatch(r"(?:https://)?flow\.google\.com/?(?:[?#][^\s]*)?", snap.get("address_url", ""))):
                check_auth_and_region_gates(snap, not_submitted=not_submitted)
                controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
                project_only = (
                    not _has_non_empty_user_draft(snap)
                    and not _find_matching_prompt_entries(controls)
                    and not _find_settings_trigger_button(controls)[1]
                    and not _is_settings_popover_open(snap)
                    and _find_generate_control(snap, allow_disabled=True) is None
                )
            if not project_only:
                return _prune_tabs_if_bloated(snap)

        # 跨渠道切换优先复用已打开的目标渠道标签（如已有项目页标签），避免重复新开首页标签
        if preserve_if_same_origin:
            tab_args = ("project_only",) if project_only else ()
            tab_res = self._run_atspi("select_channel_tab", channel, *tab_args, not_submitted=not_submitted)
            if tab_res.get("matched"):
                bbox = tab_res.get("bbox")
                has_valid_bbox = isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0
                clicked_bbox = False
                if not tab_res.get("do_action") and has_valid_bbox:
                    self._click_bbox(bbox, not_submitted=not_submitted)
                    clicked_bbox = True
                tab_start = time.monotonic()
                tab_deadline = tab_start + 3.0
                while time.monotonic() < tab_deadline:
                    time.sleep(0.2)
                    tab_snap = self._snapshot(not_submitted=not_submitted)
                    if tab_snap.get("file_dialogs"):
                        if not_submitted:
                            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                        return tab_snap
                    if channel in ("flow_video", "flow_music"):
                        tab_url = str(tab_snap.get("address_url") or "")
                        if _is_google_auth_url(tab_url):
                            raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
                        if _is_flow_marketing_or_signed_out_home(tab_snap, channel=channel, base_url=base_url):
                            raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
                    route = _project_route(tab_snap) if project_only else None
                    if project_only:
                        check_auth_and_region_gates(tab_snap, not_submitted=not_submitted)
                        # 切换标签后地址栏可能仍是首页，不能只靠同源或标签标题确认项目。
                        if route is None:
                            continue
                    if _snap_on_target(tab_snap) and _snap_ready(tab_snap):
                        if project_only and _has_non_empty_user_draft(tab_snap):
                            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
                        ready = self._dismiss_whats_new_modal(
                            _exit_detail_if_needed(tab_snap), channel=channel, not_submitted=not_submitted
                        )
                        if route is not None and _project_route(ready) != (route[0], None):
                            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
                        return _prune_tabs_if_bloated(ready)
                    if (
                        not project_only
                        and valid_project_id is not None
                        and _url_matches_channel(str(tab_snap.get("address_url") or ""), base_url)
                        and _snap_ready(tab_snap)
                    ):
                        active_snap = tab_snap
                        break
                    if not project_only and not clicked_bbox and has_valid_bbox and (time.monotonic() - tab_start) >= 0.6:
                        self._click_bbox(bbox, not_submitted=not_submitted)
                        clicked_bbox = True
            if project_only:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

        navigated_in_place = _try_navigate_tab_in_place(active_snap)
        if not navigated_in_place:
            browser_bin = detect_browser(os.environ.get("FLOW_BROWSER_CHANNEL"))
            if not browser_bin:
                raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)

            # 通过 Chromium 原生 ProcessSingleton 在同一常驻实例的前台标签页打开目标官方 URL（无 CDP，不依赖窗口焦点状态）
            try:
                subprocess.run(
                    [browser_bin, f"--user-data-dir={self._profile_dir}", target_url],
                    env=self._ui_env(),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=15,
                    check=False,
                )
            except (subprocess.SubprocessError, OSError) as exc:
                raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc

        nav_start = time.monotonic()
        deadline = nav_start + self._page_ready_timeout_s
        last_snap = active_snap
        while time.monotonic() < deadline:
            time.sleep(0.35)
            last_snap = self._snapshot(not_submitted=not_submitted)
            if last_snap.get("file_dialogs"):
                if not_submitted:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                return last_snap
            raw_last_url = last_snap.get("address_url")
            cur = raw_last_url if isinstance(raw_last_url, str) else ""
            if channel in ("flow_video", "flow_music"):
                if _is_google_auth_url(cur):
                    # 新导航落入 Google 登录/账号选择页：立即报 AUTH_REQUIRED，不触碰 UI 也不再新开标签。
                    raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
                if _is_flow_marketing_or_signed_out_home(last_snap, channel=channel, base_url=base_url):
                    raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
            if last_snap.get("has_document") and _snap_on_target(last_snap):
                if not last_snap.get("doc_busy") and len(last_snap.get("texts", [])) >= 1:
                    ready = self._dismiss_whats_new_modal(
                        _exit_detail_if_needed(last_snap), channel=channel, not_submitted=not_submitted
                    )
                    return _prune_tabs_if_bloated(ready)
                if (time.monotonic() - nav_start) >= 1.5 and _snap_ready(last_snap):
                    ready = self._dismiss_whats_new_modal(
                        _exit_detail_if_needed(last_snap), channel=channel, not_submitted=not_submitted
                    )
                    return _prune_tabs_if_bloated(ready)
        raw_final_url = last_snap.get("address_url")
        final_url = raw_final_url if isinstance(raw_final_url, str) else ""
        if channel in ("flow_video", "flow_music"):
            if _is_google_auth_url(final_url):
                raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
            if _is_flow_marketing_or_signed_out_home(last_snap, channel=channel, base_url=base_url):
                raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)
        if not last_snap.get("has_document") or not _snap_ready(last_snap) or not _snap_on_target(last_snap):
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
        ready = self._dismiss_whats_new_modal(
            _exit_detail_if_needed(last_snap), channel=channel, not_submitted=not_submitted
        )
        return _prune_tabs_if_bloated(ready)

    def _recover_native_video_project_mode(
        self,
        snap: dict[str, Any],
        *,
        not_submitted: bool,
    ) -> dict[str, Any]:
        """Recover native Flow video controls on scoped `/project/<pid>` pages when Flow Agent or panels are overlaid.

        Follows the verified non-destructive sequence:
        Account panel close -> Default video settings Back -> Agent settings Back -> Agent sidebar Close ->
        empty-input AT-SPI `uncheck` on `Flow 智能体` toggle -> verify native video controls restored.
        Aborts with `CAPABILITY_UNAVAILABLE` without modifying drafts or clicking generate if any input has
        user draft text or any step is ambiguous/unrecoverable.
        """
        def _acct_close_btns(cur_controls: list[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
            return [
                c
                for c in cur_controls
                if c.get("role") in ("button", "push button")
                and "enabled" in c.get("states", [])
                and any(
                    kw in f"{c.get('name', '')} {c.get('text', '')} {c.get('description', '')}".strip().lower()
                    for kw in ("关闭账号面板", "close account panel", "close account", "关闭账号")
                )
            ]

        def _agent_sidebar_close_btns(cur_controls: list[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
            out: list[Mapping[str, Any]] = []
            for c in cur_controls:
                if c.get("role") not in ("button", "push button") or "enabled" not in c.get("states", []):
                    continue
                name_low = str(c.get("name", "")).strip().lower()
                text_low = str(c.get("text", "")).strip().lower()
                desc_low = str(c.get("description", "")).strip().lower()
                if any(
                    bad in f"{name_low} {text_low} {desc_low}"
                    for bad in ("账号", "account", "标签页", "窗口", "tab", "window", "生成", "开始生成", "发送", "提交", "generate", "create", "send", "submit")
                ):
                    continue
                if name_low in ("关闭", "关闭侧栏", "关闭侧边栏", "关闭智能体", "close", "close sidebar", "close panel") or (
                    not name_low and desc_low in ("关闭", "关闭侧栏", "关闭侧边栏", "关闭智能体", "close", "close sidebar")
                ):
                    out.append(c)
            return out

        if _is_global_flow_settings_open(snap):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        pressed_toggles = _find_pressed_flow_agent_toggles(controls)
        layers = _classify_flow_agent_layers(snap)
        acct_close = _acct_close_btns(controls)
        if not (
            pressed_toggles
            or layers["default_subpanel"]
            or layers["parent_settings"]
            or (layers["sidebar"] and _agent_sidebar_close_btns(controls))
            or acct_close
        ):
            return snap

        route = _project_route(snap)
        if route is None or route[1] is not None:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
        project_id = route[0]
        saw_flow_agent = bool(pressed_toggles or layers["default_subpanel"] or layers["parent_settings"] or layers["sidebar"])

        def _poll_until(predicate: Any, timeout_s: float = 1.8) -> dict[str, Any]:
            deadline = time.monotonic() + timeout_s
            first_poll = True
            while True:
                if not first_poll:
                    time.sleep(0.15)
                first_poll = False
                cur = self._snapshot(not_submitted=not_submitted)
                if _project_route(cur) != (project_id, None):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
                check_auth_and_region_gates(cur, not_submitted=not_submitted)
                if predicate(cur):
                    return cur
                if time.monotonic() >= deadline:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

        def _native_restored(cur_snap: Mapping[str, Any]) -> bool:
            if _is_global_flow_settings_open(cur_snap):
                return False
            cur_ctrls = [c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]
            cur_layers = _classify_flow_agent_layers(cur_snap)
            if (
                _acct_close_btns(cur_ctrls)
                or cur_layers["default_subpanel"]
                or cur_layers["parent_settings"]
                or (cur_layers["sidebar"] and _agent_sidebar_close_btns(cur_ctrls))
                or _find_pressed_flow_agent_toggles(cur_ctrls)
            ):
                return False
            if (
                not saw_flow_agent
                and sum(1 for c in cur_ctrls if _is_new_agent_entry(c)) == 1
                and sum(1 for c in cur_ctrls if _is_new_agent_settings_btn(c)) == 1
            ):
                return True
            if saw_flow_agent and not _has_unpressed_flow_agent_toggle(cur_ctrls):
                return False
            if not _find_matching_prompt_entries(cur_ctrls):
                return False
            trig_btn, is_pop_trig = _find_settings_trigger_button(cur_ctrls, official_flow_project=True)
            return trig_btn is not None and is_pop_trig

        drift_retries = 0
        steps_taken = 0
        while steps_taken < 8:
            check_auth_and_region_gates(snap, not_submitted=not_submitted)
            if _project_route(snap) != (project_id, None):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
            if _native_restored(snap):
                return snap
            if _has_non_empty_user_draft(snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

            controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
            pressed_toggles = _find_pressed_flow_agent_toggles(controls)
            layers = _classify_flow_agent_layers(snap)
            if pressed_toggles or layers["default_subpanel"] or layers["parent_settings"] or layers["sidebar"]:
                saw_flow_agent = True

            acct_btns = _acct_close_btns(controls)
            sidebar_close_btns = _agent_sidebar_close_btns(controls)
            if acct_btns:
                step_kind, candidates, done_pred, wait_s = (
                    "close_account",
                    acct_btns,
                    lambda s: not _acct_close_btns([c for c in s.get("controls", []) if isinstance(c, Mapping)]),
                    1.8,
                )
            elif layers["default_subpanel"]:
                step_kind, candidates, done_pred, wait_s = (
                    "back_default_settings",
                    _agent_back_buttons(controls),
                    lambda s: not _classify_flow_agent_layers(s)["default_subpanel"],
                    1.8,
                )
            elif layers["parent_settings"]:
                step_kind, candidates, done_pred, wait_s = (
                    "back_agent_settings",
                    _agent_back_buttons(controls),
                    lambda s: not _classify_flow_agent_layers(s)["parent_settings"],
                    1.8,
                )
            elif layers["sidebar"] and sidebar_close_btns:
                step_kind, candidates, done_pred, wait_s = (
                    "close_agent_sidebar",
                    sidebar_close_btns,
                    lambda s: not (
                        _classify_flow_agent_layers(s)["sidebar"]
                        and _agent_sidebar_close_btns([c for c in s.get("controls", []) if isinstance(c, Mapping)])
                    ),
                    1.8,
                )
            elif pressed_toggles:
                candidates = [
                    c
                    for c in pressed_toggles
                    if c.get("role") == "toggle button"
                    and str(c.get("name", "")).strip() in ("Flow 智能体", "Flow Agent")
                    and str(c.get("description", "")).strip() in ("关闭 Flow 智能体", "Close Flow Agent", "Turn off Flow Agent")
                    and {"pressed", "enabled", "showing", "visible"} <= set(c.get("states", []))
                ]
                step_kind, done_pred, wait_s = "uncheck_flow_agent", _native_restored, 2.2
            else:
                break

            if len(candidates) != 1:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
            rec_extra: tuple[str, ...] = ("--skip-grid-tiles",) if candidates[0].get("snapshot_mode") == "quote" else ()
            res = self._run_atspi(
                "recover_flow_video_panel",
                step_kind,
                str(int(candidates[0]["index"])),
                project_id,
                *rec_extra,
                not_submitted=not_submitted,
            )
            if not res.get("do_action"):
                if res.get("reason") == "INDEX_DRIFT" and drift_retries < 2:
                    drift_retries += 1
                    snap = self._snapshot(not_submitted=not_submitted)
                    continue
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
            steps_taken += 1
            snap = _poll_until(done_pred, timeout_s=wait_s)
            if step_kind == "uncheck_flow_agent":
                if _has_non_empty_user_draft(snap):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
                return snap

        if _native_restored(snap):
            if _has_non_empty_user_draft(snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)
            return snap
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

    def _dismiss_flow_feature_tour_overlay(
        self,
        snap: dict[str, Any],
        *,
        not_submitted: bool,
    ) -> dict[str, Any]:
        """严格仅在无编辑草稿的同项目「Flow 的新功能，第 X 步（共 Y 步）」导览中点击唯一「跳过」。"""
        if not not_submitted:
            return snap
        has_tour, skip_btn = _inspect_flow_feature_tour(snap)
        if not has_tour or skip_btn is None:
            return snap
        route = _project_route(snap)
        if route is None or route[1] is not None:
            return snap
        project_id = route[0]
        if _valid_bbox(skip_btn.get("bbox")):
            self._click_bbox(skip_btn["bbox"], not_submitted=True)
        else:
            self._click_control(skip_btn, not_submitted=True)
        deadline = time.monotonic() + 2.0
        while True:
            time.sleep(0.15)
            cur = self._snapshot(not_submitted=True)
            if _project_route(cur) != (project_id, None) or _is_global_flow_settings_open(cur):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            check_auth_and_region_gates(cur, not_submitted=True)
            if not _inspect_flow_feature_tour(cur)[0]:
                return cur
            if time.monotonic() >= deadline:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _switch_new_agent_to_direct_video_mode(
        self,
        snap: dict[str, Any],
        *,
        not_submitted: bool,
    ) -> dict[str, Any]:
        """在同项目空白新版 Flow 智能体对话页，通过单键 `/` -> 点击唯一 `/video` bbox 切入原生视频模式。"""
        if not not_submitted:
            return snap
        if _is_global_flow_settings_open(snap):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        route = _project_route(snap)
        if route is None or route[1] is not None:
            return snap
        project_id = route[0]

        def _has_remove_cmd(ctrls: list[Mapping[str, Any]]) -> bool:
            return any(
                c.get("role") in ("button", "push button")
                and "enabled" in c.get("states", [])
                and any(
                    str(c.get(k, "")).strip().lower() in ("移除命令", "remove command")
                    for k in ("name", "text", "description")
                )
                for c in ctrls
            )

        def _is_verified_direct_video_native(cur_snap: Mapping[str, Any]) -> bool:
            if _project_route(cur_snap) != (project_id, None) or _is_global_flow_settings_open(cur_snap):
                return False
            ctrls = [c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]
            if (
                any(_is_new_agent_settings_btn(c) or _is_new_agent_entry(c) for c in ctrls)
                or _find_pressed_flow_agent_toggles(ctrls)
                or _has_flow_agent_settings_panel(cur_snap)
            ):
                return False
            direct = [
                c for c in ctrls
                if c.get("role") == "entry"
                and {"enabled", "sensitive", "editable"} <= set(c.get("states", []))
                and (
                    (norm_name := " ".join(str(c.get("name", "")).strip().split()).lower()).startswith("请描述视频内容")
                    or norm_name.startswith("describe the video")
                )
            ]
            trig_btn, is_pop = _find_settings_trigger_button(ctrls, official_flow_project=True)
            return (
                len(direct) == 1
                and _is_editable_entry_verified_blank(direct[0])
                and not _has_non_empty_user_draft(cur_snap)
                and _has_remove_cmd(ctrls)
                and trig_btn is not None
                and is_pop
            )

        def _require_blank_new_agent_entry(cur_snap: Mapping[str, Any]) -> Mapping[str, Any]:
            if (
                _project_route(cur_snap) != (project_id, None)
                or _is_global_flow_settings_open(cur_snap)
                or cur_snap.get("has_document") is False
                or cur_snap.get("file_dialogs")
            ):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            ctrls = [c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]
            if (
                _find_settings_trigger_button(ctrls, official_flow_project=True)[1]
                or _is_settings_popover_open(cur_snap)
                or _has_remove_cmd(ctrls)
                or _find_pressed_flow_agent_toggles(ctrls)
                or _has_flow_agent_settings_panel(cur_snap)
            ):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            entries = [c for c in ctrls if _is_new_agent_entry(c)]
            agent_btns = [c for c in ctrls if _is_new_agent_settings_btn(c)]
            gen_btn = _find_generate_control(cur_snap, allow_disabled=True)
            if (
                len(entries) != 1
                or len(agent_btns) != 1
                or gen_btn is None
                or "enabled" in gen_btn.get("states", [])
                or not _is_editable_entry_verified_blank(entries[0])
                or _has_non_empty_user_draft(cur_snap)
            ):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            return entries[0]

        def _dismiss_slash_menu_if_open(cur_snap: Mapping[str, Any]) -> None:
            # 实测按 `/` 后输入框 AT-SPI text 为 `\ufffc` 且 has_draft=True；失败时只按 Esc 关菜单，绝不误删不明输入。
            if _project_route(cur_snap) != (project_id, None) or _is_global_flow_settings_open(cur_snap):
                return
            if _has_slash_command_menu([c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]):
                self._press_escape(not_submitted=True)

        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        if not any(_is_new_agent_entry(c) or _is_new_agent_settings_btn(c) for c in controls):
            return snap

        cur_snap = self._focus_blank_entry(snap, _require_blank_new_agent_entry, require_focus_check=True)

        # 仅发送单键 `/`（粘贴无效，绝不按 Return 或发消息），并只点击唯一精确 `/video` list item 的 bbox。
        self._press_key("slash", not_submitted=True)
        menu_snap = cur_snap
        target_video_item: Mapping[str, Any] | None = None
        menu_deadline = time.monotonic() + 2.0
        while True:
            time.sleep(0.15)
            menu_snap = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(menu_snap, not_submitted=True)
            if _project_route(menu_snap) != (project_id, None) or _is_global_flow_settings_open(menu_snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            video_items = [
                c for c in menu_snap.get("controls", [])
                if isinstance(c, Mapping) and _is_exact_slash_video_item(c)
            ]
            if len(video_items) > 1:
                _dismiss_slash_menu_if_open(menu_snap)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if len(video_items) == 1 and _valid_bbox(video_items[0].get("bbox")):
                target_video_item = video_items[0]
                break
            if time.monotonic() >= menu_deadline:
                break

        if target_video_item is None or not _valid_bbox(target_video_item.get("bbox")):
            _dismiss_slash_menu_if_open(menu_snap)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        self._click_bbox(target_video_item["bbox"], not_submitted=True)
        switch_deadline = time.monotonic() + 2.5
        after_snap = menu_snap
        while True:
            time.sleep(0.15)
            after_snap = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(after_snap, not_submitted=True)
            if _project_route(after_snap) != (project_id, None) or _is_global_flow_settings_open(after_snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if _is_verified_direct_video_native(after_snap):
                return after_snap
            if time.monotonic() >= switch_deadline:
                break

        _dismiss_slash_menu_if_open(after_snap)
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _ensure_settings_and_apply_parameters(
        self,
        snap: dict[str, Any],
        *,
        channel: str,
        model_id: str,
        parameters: Mapping[str, Any],
        output_count: int,
    ) -> tuple[dict[str, Any], str, bool]:
        """Open prompt-box Settings if needed, explicitly select target model & parameters, and verify active model.

        Returns `(snapshot, verified_model_label, is_popover)` so callers close popovers with Esc only on
        popover-style official pages (never sending Esc on inline synthetic pages).
        """
        acceptable_models = resolve_target_model_labels(channel, model_id)
        check_auth_and_region_gates(snap, not_submitted=True)
        is_official_project = channel == "flow_video" and _project_route(snap) is not None
        if channel == "flow_video":
            if _is_global_flow_settings_open(snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            snap = self._dismiss_flow_feature_tour_overlay(snap, not_submitted=True)
            if _inspect_flow_feature_tour(snap)[0]:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            snap = self._recover_native_video_project_mode(snap, not_submitted=True)
            snap = self._switch_new_agent_to_direct_video_mode(snap, not_submitted=True)
            is_official_project = _project_route(snap) is not None
            if _is_global_flow_settings_open(snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        def has_model_option(cur_snap: Mapping[str, Any]) -> bool:
            all_text = "\n".join(str(t).lower() for t in cur_snap.get("texts", []))
            return any(want in all_text for want in acceptable_models)

        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        if channel == "flow_music":
            # 停留在 Side chat、Rename/Delete 菜单或存在挂载风格/歌词草稿时，禁止点击任何控件、切换或刷新，也不猜测 Lyria。
            if _is_flow_music_side_chat_view(snap) or _has_flow_music_attached_draft(snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if _has_flow_music_producer_entry(controls):
                if _has_non_empty_user_draft(snap):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                snap, verified_model_label = self._prepare_flow_music_producer_ui(
                    snap,
                    model_id=model_id,
                    parameters=parameters,
                )
                return snap, verified_model_label, False

        def _open_popover_from_trigger(trigger_btn: Mapping[str, Any]) -> dict[str, Any]:
            self._click_control(trigger_btn, not_submitted=True)
            deadline = time.monotonic() + 1.6
            first_poll = True
            cur_snap = snap
            while True:
                if not first_poll:
                    time.sleep(0.15)
                first_poll = False
                cur_snap = self._snapshot(not_submitted=True)
                if _is_settings_popover_open(cur_snap) or time.monotonic() >= deadline:
                    break
            if not _is_settings_popover_open(cur_snap):
                if cur_snap.get("snapshot_mode") == "quote" and int(cur_snap.get("skipped_grid_tiles") or 0) > 0:
                    cur_snap = self._snapshot_full(not_submitted=True, reason="missing_settings_popover")
                    check_auth_and_region_gates(cur_snap, not_submitted=True)
                if not _is_settings_popover_open(cur_snap):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            return cur_snap

        is_popover = _is_settings_popover_open(snap)
        if not is_popover:
            settings_btn, is_popover_trigger = _find_settings_trigger_button(
                controls,
                official_flow_project=is_official_project,
            )
            if is_popover_trigger and settings_btn is not None:
                is_popover = True
                snap = _open_popover_from_trigger(settings_btn)
            elif is_official_project:
                if snap.get("snapshot_mode") == "quote" and int(snap.get("skipped_grid_tiles") or 0) > 0:
                    full_snap = self._snapshot_full(not_submitted=True, reason="missing_settings_trigger")
                    check_auth_and_region_gates(full_snap, not_submitted=True)
                    if _is_global_flow_settings_open(full_snap):
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    snap = full_snap
                    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
                    if _is_settings_popover_open(snap):
                        is_popover = True
                    else:
                        settings_btn, is_popover_trigger = _find_settings_trigger_button(
                            controls,
                            official_flow_project=is_official_project,
                        )
                        if is_popover_trigger and settings_btn is not None:
                            is_popover = True
                            snap = _open_popover_from_trigger(settings_btn)
                if not is_popover:
                    # 旧版内联项目页仅在非卡片独立文本明确标明当前模型、有明确实际时长且可直接核价时放行，绝不点击普通「设置」。
                    card_texts = {
                        str(t).strip()
                        for card in snap.get("cards", [])
                        if isinstance(card, Mapping)
                        for t in (card.get("name"), *(card.get("texts") or ()))
                        if isinstance(t, str) and t.strip()
                    }
                    explicit_inline_model = any(
                        isinstance(t, str)
                        and t.strip() not in card_texts
                        and (
                            m := re.fullmatch(
                                r"(?:(?:active|current|selected)\s+)?model\s*[:：]\s*(.+)|(?:当前|已选)?模型\s*[:：]\s*(.+)",
                                t.strip(),
                                re.IGNORECASE,
                            )
                        ) is not None
                        and not _is_disallowed_model_label(val := (m.group(1) or m.group(2)).strip().lower())
                        and val in acceptable_models
                        for t in snap.get("texts", [])
                    )
                    obs_dur = _extract_observed_video_duration_seconds(snap)
                    req_dur = parameters.get("durationSeconds")
                    if (
                        not explicit_inline_model
                        or obs_dur not in (8, 15)
                        or (req_dur is not None and obs_dur != int(req_dur))
                    ):
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    verified_model_label = verify_active_model_in_snapshot(snap, channel=channel, model_id=model_id)
                    extract_verifiable_quote(
                        snap,
                        channel=channel,
                        model_id=model_id,
                        verified_model_label=verified_model_label,
                    )
                    return snap, verified_model_label, False
            elif not has_model_option(snap) and settings_btn is not None:
                self._click_control(settings_btn, not_submitted=True)
                for i in range(8):
                    if i > 0:
                        time.sleep(0.2)
                    snap = self._snapshot(not_submitted=True)
                    if has_model_option(snap) or _is_settings_popover_open(snap):
                        break
                if _is_settings_popover_open(snap):
                    is_popover = True

        # 先确保视频模式，再经两级「选择模型系列」核实唯一目标模型，最后应用参数并核对时长。
        if is_popover:
            if channel == "flow_video":
                snap = self._ensure_popover_video_mode(snap)

            cur_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
            if _find_model_family_button(cur_controls) is not None:
                need_omni12_sig = channel == "flow_video" and model_id == "omni-flash-1.2"
                snap, verified_model_label = self._select_model_from_family_menu(
                    snap,
                    acceptable_models=acceptable_models,
                    require_omni12_signature=need_omni12_sig,
                )
            else:
                try:
                    verified_model_label = verify_active_model_in_snapshot(snap, channel=channel, model_id=model_id)
                except UiDriverError:
                    self._close_settings_popover(snap, not_submitted=True)
                    raise

            if channel == "flow_video":
                aspect = parameters.get("aspectRatio")
                if isinstance(aspect, str) and aspect.strip():
                    aspect_low = aspect.strip().lower()
                    cur_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
                    has_aspect_group = any(
                        not c.get("in_grid")
                        and c.get("role") in ("radio button", "toggle button")
                        and str(c.get("name", "")).strip() in ("16:9", "9:16")
                        for c in cur_controls
                    )
                    snap, matched_aspect = self._click_radio_and_wait_checked(
                        snap,
                        lambda c: not c.get("in_grid")
                        and c.get("role") in ("radio button", "toggle button")
                        and "enabled" in c.get("states", [])
                        and str(c.get("name", "")).strip().lower() == aspect_low,
                    )
                    if has_aspect_group and not matched_aspect:
                        self._close_settings_popover(snap, not_submitted=True)
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

                res_val = parameters.get("resolution")
                if isinstance(res_val, str) and res_val.strip():
                    res_low = res_val.strip().lower()
                    cur_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
                    has_res_group = any(
                        not c.get("in_grid")
                        and c.get("role") in ("radio button", "toggle button")
                        and any(
                            str(c.get("name", "")).strip().lower() == r
                            or str(c.get("name", "")).strip().lower().startswith(f"{r} ")
                            for r in ("360p", "720p", "1080p")
                        )
                        for c in cur_controls
                    )
                    snap, matched_res = self._click_radio_and_wait_checked(
                        snap,
                        lambda c: not c.get("in_grid")
                        and c.get("role") in ("radio button", "toggle button")
                        and "enabled" in c.get("states", [])
                        and (
                            str(c.get("name", "")).strip().lower() == res_low
                            or str(c.get("name", "")).strip().lower().startswith(f"{res_low} ")
                        ),
                    )
                    if has_res_group and not matched_res:
                        self._close_settings_popover(snap, not_submitted=True)
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            # 输出份数：仅在 radio/toggle 上精确匹配 ^x([1-8])$，绝不命中「设置触发器」摘要
            cur_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
            has_x_group = any(
                not c.get("in_grid")
                and c.get("role") in ("radio button", "toggle button")
                and _EXACT_OUTPUT_X_RE.match(str(c.get("name", "")).strip()) is not None
                for c in cur_controls
            )
            if has_x_group:
                def _match_output_x(ctrl: Mapping[str, Any]) -> bool:
                    if ctrl.get("in_grid") or ctrl.get("role") not in ("radio button", "toggle button") or "enabled" not in ctrl.get("states", []):
                        return False
                    m = _EXACT_OUTPUT_X_RE.match(str(ctrl.get("name", "")).strip())
                    return m is not None and int(m.group(1)) == output_count

                snap, matched_x = self._click_radio_and_wait_checked(
                    snap,
                    _match_output_x,
                    wait_price_refresh=True,
                )
                if not matched_x:
                    self._close_settings_popover(snap, not_submitted=True)
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            if channel == "flow_video" and parameters.get("durationSeconds") is not None:
                snap = self._apply_video_duration(snap, parameters["durationSeconds"], output_count)

            return snap, verified_model_label, True

        # 内联合成页 / Flow Music 路径：精确选择目标模型（拒绝任何带 Lite 或退役标记的条目）
        for want in acceptable_models:
            model_ctrl = next(
                (
                    c
                    for c in snap.get("controls", [])
                    if c.get("role") in ("radio button", "toggle button", "menu item", "list item", "button", "push button", "page tab")
                    and "enabled" in c.get("states", [])
                    and not ({"selected", "checked", "pressed"} & set(c.get("states", [])))
                    and want in f"{c.get('name', '')} {c.get('text', '')}".lower()
                    and not _is_disallowed_model_label(f"{c.get('name', '')} {c.get('text', '')}")
                    and not any(
                        gen_kw in f"{c.get('name', '')} {c.get('text', '')}".lower()
                        for gen_kw in ("generate", "create", "download")
                    )
                ),
                None,
            )
            if model_ctrl is not None:
                self._click_control(model_ctrl, not_submitted=True)
                activated = False
                for i in range(8):
                    if i > 0:
                        time.sleep(0.2)
                    snap = self._snapshot(not_submitted=True)
                    try:
                        verify_active_model_in_snapshot(snap, channel=channel, model_id=model_id)
                        activated = True
                        break
                    except UiDriverError:
                        continue
                if not activated:
                    bbox = model_ctrl.get("bbox")
                    if isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0:
                        self._click_bbox(bbox, not_submitted=True)
                        for i in range(6):
                            if i > 0:
                                time.sleep(0.2)
                            snap = self._snapshot(not_submitted=True)
                            try:
                                verify_active_model_in_snapshot(snap, channel=channel, model_id=model_id)
                                break
                            except UiDriverError:
                                continue
                break

        # 先核实页面存在有效目标模型，再决定是否点击格式/纯音乐等选项，避免在未识别视图上误点无关按钮。
        verified_model_label = verify_active_model_in_snapshot(snap, channel=channel, model_id=model_id)

        desired_tokens: list[str] = [f"{output_count} output", f"outputs: {output_count}"]
        if channel == "flow_video":
            if "aspectRatio" in parameters and parameters["aspectRatio"]:
                desired_tokens.append(str(parameters["aspectRatio"]).lower())
            if "durationSeconds" in parameters and parameters["durationSeconds"] is not None:
                desired_tokens.append(f"{int(parameters['durationSeconds'])}s")
            if "resolution" in parameters and parameters["resolution"]:
                desired_tokens.append(str(parameters["resolution"]).lower())
            if parameters.get("audioMode") == "none":
                desired_tokens.append("no audio")
            elif parameters.get("audioMode") == "native":
                desired_tokens.append("native audio")
        elif channel == "flow_music":
            if "format" in parameters and parameters["format"]:
                desired_tokens.append(str(parameters["format"]).lower())
            if parameters.get("instrumental") is True:
                desired_tokens.append("instrumental")

        for token in desired_tokens:
            match = next(
                (
                    c
                    for c in snap.get("controls", [])
                    if c.get("role") in ("radio button", "toggle button", "menu item", "list item", "button", "push button", "page tab")
                    and "enabled" in c.get("states", [])
                    and not ({"selected", "checked", "pressed"} & set(c.get("states", [])))
                    and token in f"{c.get('name', '')} {c.get('text', '')}".lower()
                    and not any(
                        gen_kw in f"{c.get('name', '')} {c.get('text', '')}".lower()
                        for gen_kw in ("generate", "create", "download", "设置触发器", "settings trigger")
                    )
                ),
                None,
            )
            if match is not None:
                self._click_control(match, not_submitted=True)
                time.sleep(0.15)
                snap = self._snapshot(not_submitted=True)

        if channel == "flow_video" and parameters.get("durationSeconds") is not None:
            req_dur = int(parameters["durationSeconds"])
            obs_dur = _extract_observed_video_duration_seconds(snap)
            if req_dur not in (8, 15) or obs_dur != req_dur:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        verified_model_label = verify_active_model_in_snapshot(snap, channel=channel, model_id=model_id)
        return snap, verified_model_label, False

    def _find_prompt_entry(self, snap: Mapping[str, Any]) -> Mapping[str, Any]:
        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        matched = _find_matching_prompt_entries(controls)
        if not matched:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        return matched[0]

    def _wait_for_generate_button(
        self, snap: dict[str, Any], *, timeout_s: float = FLOW_GENERATE_BUTTON_WAIT_S
    ) -> tuple[Mapping[str, Any], dict[str, Any]]:
        deadline = time.monotonic() + timeout_s
        first_poll = True
        while True:
            if not first_poll:
                time.sleep(0.15)
                snap = self._snapshot(not_submitted=True)
            first_poll = False
            check_auth_and_region_gates(snap, not_submitted=True)
            btn = _find_generate_control(snap)
            if btn is not None:
                return btn, snap
            if time.monotonic() >= deadline:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    @staticmethod
    def _music_page(snap: Mapping[str, Any]) -> str | None:
        page = re.split(r"[?#]", snap.get("address_url", ""), maxsplit=1)[0].removeprefix("https://").rstrip("/")
        return page if re.fullmatch(r"(?:www\.)?flowmusic\.app/session/[\w-]+", page) else None

    def _name_music_take(self, snap: dict[str, Any], title: str) -> dict[str, Any]:
        # Compose 在同一会话里保留多首同名作品。提交前写入随机标题，取回时只认这首。
        def title_field(page: Mapping[str, Any]) -> Mapping[str, Any] | None:
            fields = [c for c in page["controls"] if c["role"] == "entry" and not c["name"]
                      and "editable" in c["states"] and "enabled" in c["states"]]
            return fields[0] if len(fields) == 1 else None

        expected_page = self._music_page(snap)
        check_auth_and_region_gates(snap, not_submitted=True)
        if not expected_page or _has_non_empty_user_draft(snap):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        openers = [
            c for c in snap["controls"]
            if c.get("name") == "Expand Details section"
            and c.get("role") in ("button", "push button", "toggle button")
            and "enabled" in c.get("states", [])
        ]
        if len(openers) > 1:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        if openers:
            self._click_control(openers[0], not_submitted=True)
            time.sleep(.3)
            snap = self._snapshot(not_submitted=True)

        def valid_blank_details(cur: Mapping[str, Any]) -> Mapping[str, Any]:
            check_auth_and_region_gates(cur, not_submitted=True)
            fld = title_field(cur)
            if (
                self._music_page(cur) != expected_page
                or not fld
                or not any(c.get("name") == "Collapse Details section" for c in cur["controls"])
                or not any(c.get("name") == "Upload image" for c in cur["controls"])
                or title in cur["texts"]
                or not _is_editable_entry_verified_blank(fld)
                or _has_non_empty_user_draft(cur)
            ):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            return fld

        for attempt in range(3):
            field = valid_blank_details(snap)
            focused = self._run_atspi("act", str(int(field["index"])), "focus", "require_blank", not_submitted=True)
            if focused.get("has_draft") is True or focused.get("reason") == "DRAFT_NOT_EMPTY":
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if focused.get("reason") == "ROLE_MISMATCH" or (
                "name" in focused and str(focused.get("name", "")).strip() != ""
            ):
                if attempt < 2:
                    snap = self._snapshot(not_submitted=True)
                    continue
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if not focused.get("focused"):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            refreshed = self._snapshot(not_submitted=True)
            refreshed_field = valid_blank_details(refreshed)
            if int(refreshed_field["index"]) != int(field["index"]):
                if attempt < 2:
                    snap = refreshed
                    continue
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            self._paste_text(title, not_submitted=True)
            time.sleep(.25)
            after = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(after, not_submitted=True)
            if self._music_page(after) != expected_page or (title_field(after) or {}).get("text") != title:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            return after
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _open_music_download_menu(
        self,
        snap: dict[str, Any],
        *,
        page: str,
        more_btn: Mapping[str, Any],
        fmt: str,
        title: str,
        require_menu_owner_text: bool = False,
    ) -> tuple[Mapping[str, Any] | None, dict[str, Any]]:
        if any(c.get("role") == "menu item" for c in snap.get("controls", [])):
            return None, snap

        def eligible(cur: Mapping[str, Any], role: str, name: str) -> list[Mapping[str, Any]]:
            return [
                c
                for c in cur.get("controls", [])
                if isinstance(c, Mapping)
                and c.get("name") == name
                and c.get("role") == role
                and {"enabled", "sensitive"} <= set(c.get("states", []))
            ]

        owner_marker = "More options for " + title
        before = set(str(t) for t in snap.get("texts", []) if isinstance(t, str))
        action: Mapping[str, Any] = more_btn
        for name in ("Download", fmt.upper()):
            _assert_safe_music_side_chat_click(action, not_submitted=False)
            self._click_control({**action, "verified_editor": page}, not_submitted=False)
            deadline = time.monotonic() + 2.0
            options: list[Mapping[str, Any]] = []
            while True:
                time.sleep(0.2)
                snap = self._snapshot(not_submitted=False)
                options = eligible(snap, "menu item", name)
                if options or time.monotonic() >= deadline:
                    break
            cur_texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]
            more_texts = [t for t in cur_texts if t.startswith("More options for ")]
            owner_mismatch = (
                require_menu_owner_text
                and (
                    (name == "Download" and owner_marker not in cur_texts)
                    or (bool(more_texts) and owner_marker not in more_texts)
                )
            )
            if (
                self._music_page(snap) != page
                or owner_mismatch
                or len(options) != 1
                or _receipt_has_unassigned_fee(list(set(cur_texts) - before))
                or options[0].get("description")
                or options[0].get("text", "") not in ("", "\ufffc", name)
            ):
                self._press_escape(not_submitted=False)
                return None, self._snapshot(not_submitted=False)
            action = options[0]
            if name == "Download" and "expandable" not in action.get("states", []):
                return None, snap
        return {**action, "verified_editor": page, "format": fmt}, snap

    def _music_take_download(
        self, snap: dict[str, Any], title: str, fmt: str
    ) -> tuple[Mapping[str, Any] | None, dict[str, Any]]:
        page = self._music_page(snap)
        if not page or fmt not in ("mp3", "wav") or not re.fullmatch(r"Frame [a-f0-9]{16}", title):
            return None, snap

        def eligible(cur, role, name):
            return [c for c in cur["controls"] if c.get("name") == name and c.get("role") == role
                    and {"enabled", "sensitive"} <= set(c.get("states", []))]

        # 同名的页底播放器也有菜单，只从有 Details 的会话歌曲行进入。
        details = eligible(snap, "button", "Open details for " + title)
        if len(details) != 1:
            return None, snap
        candidates = [c for c in eligible(snap, "button", "More options for " + title)
                      if 0 < c["index"] - details[0]["index"] <= 14]
        if len(candidates) != 1:
            return None, snap
        return self._open_music_download_menu(
            snap,
            page=page,
            more_btn=candidates[0],
            fmt=fmt,
            title=title,
            require_menu_owner_text=False,
        )

    def _music_side_chat_take_download(
        self, snap: dict[str, Any], title: str, fmt: str
    ) -> tuple[Mapping[str, Any] | None, dict[str, Any]]:
        """官方 Producer · Side chat 同会话新曲下载：按 link->Remix->Like->More 四连定位，拒底部常驻播放器与误触子菜单。"""
        page = self._music_page(snap)
        if not page or fmt not in ("mp3", "wav") or not re.fullmatch(r"Frame [a-f0-9]{16}", title):
            return None, snap
        more_btn = _find_music_side_chat_track_more_button(snap, title)
        if more_btn is None:
            return None, snap
        return self._open_music_download_menu(
            snap,
            page=page,
            more_btn=more_btn,
            fmt=fmt,
            title=title,
            require_menu_owner_text=True,
        )

    def _music_side_chat_take_bound_download(
        self,
        snap: dict[str, Any],
        *,
        attempt_id: str,
        meta_record: dict[str, Any],
        fmt: str,
    ) -> tuple[Mapping[str, Any] | None, dict[str, Any]]:
        """按唯一用户发送证据认领同会话唯一新曲（兼容官方改名）并打开验证归属的 MP3/WAV 下载子菜单。"""
        page = self._music_page(snap)
        if not page or fmt not in ("mp3", "wav"):
            return None, snap
        resolved = _resolve_music_side_chat_bound_track(snap, meta_record)
        if resolved is None:
            return None, snap
        resolved_title, more_btn = resolved
        if meta_record.get("music_resolved_title") != resolved_title:
            meta_record["music_resolved_title"] = resolved_title
            self._save_attempt_meta(attempt_id, meta_record)
        return self._open_music_download_menu(
            snap,
            page=page,
            more_btn=more_btn,
            fmt=fmt,
            title=resolved_title,
            require_menu_owner_text=True,
        )

    def _open_music_blank_side_chat(self, snap: dict[str, Any]) -> tuple[dict[str, Any], str | None]:
        """确保进入干净空白的 Producer · Side chat 新会话；严禁覆盖或删除旧草稿与未保存输入。"""
        check_auth_and_region_gates(snap, not_submitted=True)
        if _is_music_side_chat_blank_new_session(snap):
            return snap, None
        prev_sid = _music_session_id(snap)
        if prev_sid is None:
            # 当前已是无 ID 的新会话草稿页但含未保存输入/附件/旧曲：绝不覆盖或清空用户草稿。
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        new_btn = _find_music_new_side_chat_button(snap)
        if new_btn is None:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        _assert_safe_music_side_chat_click(new_btn, not_submitted=True)
        self._click_control(new_btn, not_submitted=True)
        deadline = time.monotonic() + 3.0
        cur = snap
        while True:
            time.sleep(0.2)
            cur = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(cur, not_submitted=True)
            if _is_music_side_chat_blank_new_session(cur):
                return cur, prev_sid
            if time.monotonic() >= deadline:
                break
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _enter_music_side_chat_prompt(
        self, snap: dict[str, Any], chat_prompt: str
    ) -> tuple[dict[str, Any], Mapping[str, Any]]:
        """仅向空白新会话的 `Chat message` 写入完整指令，并复核全文一致且 `Send message` 由禁用变为可用。"""
        cur_snap = snap
        for attempt in range(3):
            check_auth_and_region_gates(cur_snap, not_submitted=True)
            if not _is_music_side_chat_blank_new_session(cur_snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            entry = _find_music_chat_entry(cur_snap)
            if entry is None:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            expected_name = str(entry.get("name", "")).strip()
            focus_extra: tuple[str, ...] = ("--skip-grid-tiles",) if entry.get("snapshot_mode") == "quote" else ()
            focus_res = self._run_atspi(
                "act", str(int(entry["index"])), "focus", "require_blank", *focus_extra, not_submitted=True
            )
            if focus_res.get("has_draft") is True or focus_res.get("reason") == "DRAFT_NOT_EMPTY":
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if focus_res.get("reason") == "ROLE_MISMATCH" or (
                "name" in focus_res and str(focus_res.get("name", "")).strip() != expected_name
            ):
                if attempt < 2:
                    cur_snap = self._snapshot(not_submitted=True)
                    continue
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            bbox = focus_res.get("bbox") if isinstance(focus_res.get("bbox"), list) else entry.get("bbox")
            valid_bbox = isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0
            if not focus_res.get("focused", False) and not valid_bbox:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if valid_bbox:
                self._click_bbox(bbox, not_submitted=True)
            refreshed = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(refreshed, not_submitted=True)
            if not _is_music_side_chat_blank_new_session(refreshed):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            refreshed_entry = _find_music_chat_entry(refreshed)
            if (
                refreshed_entry is None
                or int(refreshed_entry["index"]) != int(entry["index"])
                or str(refreshed_entry.get("name", "")).strip() != expected_name
            ):
                if attempt < 2:
                    cur_snap = refreshed
                    continue
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            self._paste_text(chat_prompt, not_submitted=True)
            deadline = time.monotonic() + 2.5
            post_paste = refreshed
            while True:
                time.sleep(0.15)
                post_paste = self._snapshot(not_submitted=True)
                check_auth_and_region_gates(post_paste, not_submitted=True)
                if not _is_music_blank_new_session_url(post_paste) or _has_music_side_chat_attachment(post_paste):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                post_entry = _find_music_chat_entry(post_paste)
                send_btn = _find_music_chat_send_button(post_paste, allow_disabled=False)
                if (
                    post_entry is not None
                    and str(post_entry.get("text", "")).strip() == chat_prompt.strip()
                    and send_btn is not None
                ):
                    return post_paste, send_btn
                if time.monotonic() >= deadline:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _navigate_music_tab_in_place(
        self,
        snap: dict[str, Any],
        *,
        target_url: str,
        session_id: str,
        not_submitted: bool,
    ) -> dict[str, Any]:
        """在已核验干净的官方音乐聊天标签内通过地址栏原地跳转固定目标 session，绝不新开标签。"""
        is_valid_target, _, parsed_sid = _parse_flow_music_url(target_url)
        if not is_valid_target or parsed_sid != session_id:
            return snap
        if not _can_reuse_music_side_chat_tab_in_place(snap):
            return snap
        focus_res = self._run_atspi("focus_address", not_submitted=not_submitted)
        if not focus_res.get("ok"):
            return snap
        if not focus_res.get("focused"):
            bbox = focus_res.get("bbox")
            if not (isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0):
                return snap
            self._click_bbox(bbox, not_submitted=not_submitted)
        self._paste_text(target_url, not_submitted=not_submitted)
        self._press_key("Return", not_submitted=not_submitted)
        deadline = time.monotonic() + self._page_ready_timeout_s
        last_snap = snap
        while time.monotonic() < deadline:
            time.sleep(0.35)
            last_snap = self._snapshot(not_submitted=not_submitted)
            if _is_google_auth_url(str(last_snap.get("address_url") or "")):
                return last_snap
            if _music_session_id(last_snap) == session_id and last_snap.get("has_document"):
                if not last_snap.get("doc_busy") or (
                    len(last_snap.get("texts", [])) >= 3 and len(last_snap.get("controls", [])) >= 3
                ):
                    return last_snap
        return last_snap

    def _open_music_session_url(
        self, snap: dict[str, Any], *, session_id: str, not_submitted: bool
    ) -> dict[str, Any]:
        """超时原单恢复专用：只读切回绑定的 `flowmusic.app/session/<session_id>?side=1`。

        优先复用当前前台干净的官方音乐聊天标签原地定位，或在非音乐标签时选择已有音乐标签；
        遇到用户草稿/附件/错误来源绝不导航、不覆盖、不通过 browser_bin 重复新开标签，安全等待。
        """
        if not re.fullmatch(r"[A-Za-z0-9_-]+", session_id):
            return snap
        if _music_session_id(snap) == session_id:
            return snap
        target_url = urllib.parse.urljoin(self._channel_url("flow_music"), f"session/{session_id}?side=1")
        is_valid_target, _, parsed_target_sid = _parse_flow_music_url(target_url)
        if not is_valid_target or parsed_target_sid != session_id:
            return snap

        # 1) 当前前台已是官方音乐会话页：干净则原地定位，有草稿/附件/菜单/生成中则安全等待，绝不开新页。
        cur_is_official_music_session = _parse_flow_music_url(snap.get("address_url"))[0]
        if cur_is_official_music_session:
            if _can_reuse_music_side_chat_tab_in_place(snap):
                return self._navigate_music_tab_in_place(
                    snap, target_url=target_url, session_id=session_id, not_submitted=not_submitted
                )
            return snap
        # 仍在官方音乐同源其它页面且含草稿/附件时同样安全等待，不覆盖也不新开页。
        raw_cur_url = str(snap.get("address_url") or "").strip()
        if raw_cur_url and not raw_cur_url.lower().startswith("http://") and _url_matches_channel(
            raw_cur_url, self._channel_url("flow_music")
        ):
            return snap

        # 2) 当前前台非官方音乐页（例如停在视频页）：仅精准选择已有音乐标签，若干净则原地定位，绝不调 browser_bin 开新页。
        tab_res = self._run_atspi("select_channel_tab", "flow_music", not_submitted=not_submitted)
        if tab_res.get("matched"):
            bbox = tab_res.get("bbox")
            if not tab_res.get("do_action") and isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0:
                self._click_bbox(bbox, not_submitted=not_submitted)
            tab_snap = snap
            tab_deadline = time.monotonic() + 2.0
            while time.monotonic() < tab_deadline:
                time.sleep(0.2)
                tab_snap = self._snapshot(not_submitted=not_submitted)
                if _music_session_id(tab_snap) == session_id:
                    return tab_snap
                if _parse_flow_music_url(tab_snap.get("address_url"))[0]:
                    break
            if _can_reuse_music_side_chat_tab_in_place(tab_snap):
                return self._navigate_music_tab_in_place(
                    tab_snap, target_url=target_url, session_id=session_id, not_submitted=not_submitted
                )
            return tab_snap
        return snap

    def _try_bind_music_side_chat_session(
        self, snap: Mapping[str, Any], *, attempt_id: str, meta_record: dict[str, Any]
    ) -> str | None:
        """将已发送的聊天尝试绑定到本次跳转产生的新 session_id（基于完整正文规范化摘要唯一匹配，拒绝旧会话与仅标题子串）。"""
        existing_sid = meta_record.get("music_session_id")
        if isinstance(existing_sid, str) and existing_sid:
            return existing_sid
        sid = _music_session_id(snap)
        page = self._music_page(snap)
        if not sid or not page:
            return None
        prev_sid = meta_record.get("music_prev_session_id")
        if isinstance(prev_sid, str) and prev_sid and sid == prev_sid:
            return None
        if not _has_music_side_chat_session_evidence(snap, meta_record):
            return None
        task_id = f"music-chat-{sid}"
        meta_record["music_session_id"] = sid
        meta_record["music_page"] = page
        if not meta_record.get("task_id"):
            meta_record["task_id"] = task_id
        self._save_attempt_meta(attempt_id, meta_record)
        return sid

    def _quote_flow_music_side_chat(self, req: UiQuoteRequest, snap: dict[str, Any]) -> UiQuoteResult:
        """Producer · Side chat 无侵入核价：不覆盖草稿、不点新建聊天/Make another、不伪造 Lyria 版本，沿用未知单次扣点协议。"""
        check_auth_and_region_gates(snap, not_submitted=True)
        _check_music_side_chat_model_and_paywall(snap, model_id=req.model_id, not_submitted=True)
        fmt = req.parameters.get("format")
        if fmt not in ("mp3", "wav"):
            raise UiDriverError("INVALID_INPUT", not_submitted=True)
        if req.output_count != 1:
            raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)

        # 无侵入前提检查：空白新会话要求干净可填；已有旧会话（含刚出曲后仅显示 Make another 而无 Send message）只需可安全新建空白会话。
        is_blank = _is_music_side_chat_blank_new_session(snap)
        if not is_blank:
            if _music_session_id(snap) is None:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if _find_music_new_side_chat_button(snap) is None:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        send_btn = _find_music_chat_send_button(snap, allow_disabled=True)
        if is_blank and send_btn is None:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        # 未知单次扣点协议（不暗示具体 Lyria 版本）：仅当按钮本身出现明确总价时才解析。
        credits = _music_generation_credits(send_btn) if send_btn is not None else None

        obs_bal = _extract_observed_balance(snap)
        if obs_bal is None:
            obs_bal, snap = self._read_balance_from_account_panel(snap, not_submitted=True)
        if credits is None:
            if obs_bal is None:
                raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)
            if obs_bal <= 0:
                raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)
        elif obs_bal is not None and obs_bal < credits:
            raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)

        out_params = dict(req.parameters)
        out_params["outputCount"] = 1
        return UiQuoteResult(
            channel="flow_music",
            credits=credits,
            unit=CHANNEL_TO_UNIT["flow_music"],
            output_count=1,
            parameters=out_params,
            observed_balance=obs_bal,
        )

    def _submit_flow_music_side_chat(self, req: UiSubmitRequest, snap: dict[str, Any]) -> UiTaskResult:
        """Producer · Side chat 受控单次发送：开空白新会话、完整传纯音乐/时长/提示词、发送前落盘防重并绑定新会话。"""
        fmt = req.parameters.get("format")
        if fmt not in ("mp3", "wav"):
            raise UiDriverError("INVALID_INPUT", not_submitted=True)
        if req.output_count != 1:
            raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)

        check_auth_and_region_gates(snap, not_submitted=True)
        _check_music_side_chat_model_and_paywall(snap, model_id=req.model_id, not_submitted=True)

        # 先核验账户积分充足（无侵入读 Settings menu），再进入空白新会话。
        obs_before = _extract_observed_balance(snap)
        if obs_before is None:
            obs_before, snap = self._read_balance_from_account_panel(snap, not_submitted=True)
        if obs_before is None:
            raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)
        if obs_before <= 0:
            raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)

        snap, prev_sid = self._open_music_blank_side_chat(snap)
        _check_music_side_chat_model_and_paywall(snap, model_id=req.model_id, not_submitted=True)

        music_title = "Frame " + os.urandom(8).hex()
        chat_prompt = _build_music_side_chat_prompt(req.prompt, title=music_title, parameters=req.parameters)
        snap, send_btn = self._enter_music_side_chat_prompt(snap, chat_prompt)

        button_credits = _music_generation_credits(send_btn)
        if button_credits is None:
            if req.max_credits is not None:
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
        else:
            if req.max_credits is None:
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
            if button_credits > req.max_credits:
                raise UiDriverError("PRICE_EXCEEDED", not_submitted=True)
            if obs_before < button_credits:
                raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)

        _assert_safe_music_side_chat_click(send_btn, not_submitted=True)
        recaptcha_unreachable = has_recaptcha_service_unreachable(snap)
        if recaptcha_unreachable:
            print("flow_submit_recaptcha_unreachable=1", file=sys.stderr, flush=True)
        pre_click_card_ids = _checked_pre_click_card_ids(snap, None, req.prompt)
        pre_click_texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]

        meta_record: dict[str, Any] = {
            "attempt_id": req.attempt_id,
            "channel": "flow_music",
            "model_id": req.model_id,
            "music_mode": "side_chat",
            "music_title": music_title,
            "music_chat_prompt": chat_prompt,
            "music_page": None,
            "music_session_id": None,
            "music_prev_session_id": prev_sid,
            "requested_format": fmt,
            "submitted": True,
            "clicked_at_ns": time.time_ns(),
            "credits_quoted": button_credits,
            "observed_balance_before": obs_before,
            "pre_click_card_ids": pre_click_card_ids,
            "pre_click_cards_observed": True,
            "pre_click_texts": pre_click_texts,
            "recaptcha_service_unreachable": recaptcha_unreachable,
            "prompt_snippet": req.prompt.strip()[:_PROMPT_SNIPPET_LENGTH],
            "task_id": None,
            "staged_media_path": None,
            "content_type": None,
        }
        check_auth_and_region_gates(snap, not_submitted=True)
        # 发送前落盘防重：一旦发出 Send message 点击，任何重试/超时/中断绝不二次发送。
        self._save_attempt_meta(req.attempt_id, meta_record)
        self._click_control(send_btn, not_submitted=False, submitting=True)

        post_snap: dict[str, Any] | None = None
        observed_page_fail: str | None = None
        bound_sid: str | None = None
        song: Mapping[str, Any] | None = None
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            time.sleep(0.3)
            post_snap = self._snapshot(not_submitted=False)
            bound_sid = self._try_bind_music_side_chat_session(
                post_snap, attempt_id=req.attempt_id, meta_record=meta_record
            )
            if bound_sid is not None and _music_session_id(post_snap) == bound_sid:
                song, post_snap = self._music_side_chat_take_bound_download(
                    post_snap, attempt_id=req.attempt_id, meta_record=meta_record, fmt=fmt
                )
                if song is not None:
                    break
            page_fail = _detect_music_side_chat_failure(post_snap, meta_record)
            if page_fail is not None:
                observed_page_fail = page_fail
                break

        if post_snap is None:
            return UiTaskResult(
                state="unknown",
                credits_quoted=button_credits,
                observed_balance_before=obs_before,
                code="BROWSER_UNAVAILABLE",
                not_submitted=False,
            )

        bound_task_id = meta_record.get("task_id")
        if song is not None:
            return self._finish_music_side_chat_download(
                song=song,
                snap=post_snap,
                attempt_id=req.attempt_id,
                output_dir=req.output_dir,
                meta_record=meta_record,
                credits_quoted=button_credits,
                obs_before=obs_before,
            )

        obs_after = _extract_observed_balance(post_snap)
        if observed_page_fail is not None:
            if obs_after is None:
                obs_after, post_snap = self._read_balance_from_account_panel(post_snap, not_submitted=False)
            meta_record["submit_page_failure_code"] = observed_page_fail
            if obs_after is not None:
                meta_record["observed_balance_after"] = obs_after
            self._save_attempt_meta(req.attempt_id, meta_record)
            return UiTaskResult(
                state="failed",
                task_id=bound_task_id,
                credits_quoted=button_credits,
                observed_balance_before=obs_before,
                observed_balance_after=obs_after,
                code=observed_page_fail,
                not_submitted=False,
            )

        return UiTaskResult(
            state="submitted",
            task_id=bound_task_id,
            credits_quoted=button_credits,
            observed_balance_before=obs_before,
            observed_balance_after=obs_after,
            not_submitted=False,
        )

    def _finish_music_side_chat_download(
        self,
        *,
        song: Mapping[str, Any],
        snap: dict[str, Any],
        attempt_id: str,
        output_dir: pathlib.Path,
        meta_record: dict[str, Any],
        credits_quoted: int | float | None,
        obs_before: int | float | None,
    ) -> UiTaskResult:
        staged_path, content_type = self._download_bound_card_to_output_dir(
            download_controls=[song],
            output_dir=output_dir,
            attempt_id=attempt_id,
            channel="flow_music",
        )
        obs_after = _extract_observed_balance(snap)
        meta_record["staged_media_path"] = str(staged_path)
        meta_record["content_type"] = content_type
        meta_record["observed_balance_after"] = obs_after
        self._save_attempt_meta(attempt_id, meta_record)
        if obs_after is None:
            obs_after, snap = self._read_balance_from_account_panel(
                snap, not_submitted=False, refresh_before_click=True
            )
            if obs_after is not None:
                meta_record["observed_balance_after"] = obs_after
                self._save_attempt_meta(attempt_id, meta_record)
        return UiTaskResult(
            state="succeeded",
            task_id=meta_record.get("task_id"),
            credits_quoted=credits_quoted,
            observed_balance_before=obs_before,
            observed_balance_after=obs_after,
            media_path=staged_path,
            content_type=content_type,
            not_submitted=False,
        )

    def _query_flow_music_side_chat(
        self, req: UiQueryRequest, meta_record: dict[str, Any]
    ) -> UiTaskResult:
        """Producer · Side chat 只读查询与超时原单恢复：严格限定同会话本次新曲，拒旧卡、拒底部播放器、拒重发。"""
        obs_before = meta_record.get("observed_balance_before")
        credits_quoted = meta_record.get("credits_quoted")
        title = str(meta_record.get("music_title", "")).strip()
        fmt = str(meta_record.get("requested_format") or req.parameters.get("format") or "").strip().lower()
        if not title or fmt not in ("mp3", "wav"):
            return UiTaskResult(
                state="unknown",
                task_id=req.task_id or meta_record.get("task_id"),
                credits_quoted=credits_quoted,
                observed_balance_before=obs_before,
                not_submitted=False,
            )

        snap = self._navigate_to_channel("flow_music", preserve_if_same_origin=True, not_submitted=False)
        check_auth_and_region_gates(snap, not_submitted=False)

        expected_sid = meta_record.get("music_session_id")
        if isinstance(expected_sid, str) and expected_sid:
            if _music_session_id(snap) != expected_sid:
                snap = self._open_music_session_url(snap, session_id=expected_sid, not_submitted=False)
                check_auth_and_region_gates(snap, not_submitted=False)
            if _music_session_id(snap) != expected_sid:
                return UiTaskResult(
                    state="unknown",
                    task_id=req.task_id or meta_record.get("task_id"),
                    credits_quoted=credits_quoted,
                    observed_balance_before=obs_before,
                    not_submitted=False,
                )
        else:
            expected_sid = self._try_bind_music_side_chat_session(
                snap, attempt_id=req.attempt_id, meta_record=meta_record
            )
            if not expected_sid:
                # 若尚未跳出新 session_id，检查是否出现明确提交失败；绝不误认旧会话或底部播放器。
                page_fail = _detect_music_side_chat_failure(snap, meta_record) or meta_record.get("submit_page_failure_code")
                if isinstance(page_fail, str):
                    obs_after = _extract_observed_balance(snap)
                    if obs_after is None:
                        obs_after, snap = self._read_balance_from_account_panel(snap, not_submitted=False)
                    meta_record["submit_page_failure_code"] = page_fail
                    if obs_after is not None:
                        meta_record["observed_balance_after"] = obs_after
                    self._save_attempt_meta(req.attempt_id, meta_record)
                    return UiTaskResult(
                        state="failed",
                        task_id=req.task_id or meta_record.get("task_id"),
                        credits_quoted=credits_quoted,
                        observed_balance_before=obs_before,
                        observed_balance_after=obs_after,
                        code=page_fail,
                        not_submitted=False,
                    )
                if _is_music_blank_new_session_url(snap) and _is_music_side_chat_in_progress(snap, meta_record):
                    return UiTaskResult(
                        state="submitted",
                        task_id=req.task_id or meta_record.get("task_id"),
                        credits_quoted=credits_quoted,
                        observed_balance_before=obs_before,
                        not_submitted=False,
                    )
                return UiTaskResult(
                    state="unknown",
                    task_id=req.task_id or meta_record.get("task_id"),
                    credits_quoted=credits_quoted,
                    observed_balance_before=obs_before,
                    not_submitted=False,
                )

        # 核验已绑定会话确含本次完整发送正文摘要（支持 >512 字符消息，防切错会话或仅靠标题字符串误认）。
        bound_task_id = req.task_id or meta_record.get("task_id")
        if not _has_music_side_chat_session_evidence(snap, meta_record):
            return UiTaskResult(
                state="unknown",
                task_id=bound_task_id,
                credits_quoted=credits_quoted,
                observed_balance_before=obs_before,
                not_submitted=False,
            )

        song, snap = self._music_side_chat_take_bound_download(
            snap, attempt_id=req.attempt_id, meta_record=meta_record, fmt=fmt
        )
        if song is not None:
            return self._finish_music_side_chat_download(
                song=song,
                snap=snap,
                attempt_id=req.attempt_id,
                output_dir=req.output_dir,
                meta_record=meta_record,
                credits_quoted=credits_quoted,
                obs_before=obs_before,
            )

        page_fail = _detect_music_side_chat_failure(snap, meta_record) or meta_record.get("submit_page_failure_code")
        if isinstance(page_fail, str):
            obs_after = _extract_observed_balance(snap)
            if obs_after is None:
                obs_after, snap = self._read_balance_from_account_panel(snap, not_submitted=False)
            meta_record["submit_page_failure_code"] = page_fail
            if obs_after is not None:
                meta_record["observed_balance_after"] = obs_after
            self._save_attempt_meta(req.attempt_id, meta_record)
            return UiTaskResult(
                state="failed",
                task_id=bound_task_id,
                credits_quoted=credits_quoted,
                observed_balance_before=obs_before,
                observed_balance_after=obs_after,
                code=page_fail,
                not_submitted=False,
            )

        if _is_music_side_chat_in_progress(snap, meta_record):
            return UiTaskResult(
                state="submitted",
                task_id=bound_task_id,
                credits_quoted=credits_quoted,
                observed_balance_before=obs_before,
                not_submitted=False,
            )

        return UiTaskResult(
            state="unknown",
            task_id=bound_task_id,
            credits_quoted=credits_quoted,
            observed_balance_before=obs_before,
            observed_balance_after=_extract_observed_balance(snap),
            not_submitted=False,
        )

    def _focus_blank_entry(
        self,
        snap: Mapping[str, Any],
        resolve_entry: Any,
        *,
        allow_music_title: str | None = None,
        require_focus_check: bool = False,
    ) -> dict[str, Any]:
        """复用空白输入框的 `require_blank` 聚焦、bbox 点击与刷新防漂移校验。"""
        cur_snap: Mapping[str, Any] = snap
        prev_skip = self._quote_skip_grid_tiles
        try:
            for attempt in range(3):
                check_auth_and_region_gates(cur_snap, not_submitted=True)
                try:
                    entry = resolve_entry(cur_snap)
                except UiDriverError as entry_err:
                    if (
                        entry_err.code == "CAPABILITY_UNAVAILABLE"
                        and cur_snap.get("snapshot_mode") == "quote"
                        and int(cur_snap.get("skipped_grid_tiles") or 0) > 0
                    ):
                        cur_snap = self._snapshot_full(not_submitted=True, reason="missing_prompt_entry")
                        # 本次聚焦已回退全量：后续刷新复核须保持同一全量索引空间，避免重回轻量态造成缺控件或索引失配。
                        self._quote_skip_grid_tiles = False
                        check_auth_and_region_gates(cur_snap, not_submitted=True)
                        entry = resolve_entry(cur_snap)
                    else:
                        raise
                if not _is_editable_entry_verified_blank(entry) or _has_non_empty_user_draft(
                    cur_snap, allow_music_title=allow_music_title
                ):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                expected_name = str(entry.get("name", "")).strip()
                focus_extra: tuple[str, ...] = ("--skip-grid-tiles",) if entry.get("snapshot_mode") == "quote" else ()
                focus_res = self._run_atspi(
                    "act", str(int(entry["index"])), "focus", "require_blank", *focus_extra, not_submitted=True
                )
                if focus_res.get("has_draft") is True or focus_res.get("reason") == "DRAFT_NOT_EMPTY":
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if focus_res.get("reason") == "ROLE_MISMATCH" or (
                    "name" in focus_res and str(focus_res.get("name", "")).strip() != expected_name
                ):
                    if attempt < 2:
                        cur_snap = self._snapshot(not_submitted=True)
                        continue
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                bbox = focus_res.get("bbox") if isinstance(focus_res.get("bbox"), list) else entry.get("bbox")
                valid_bbox = _valid_bbox(bbox)
                if not focus_res.get("focused", False) and not valid_bbox:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if valid_bbox:
                    self._click_bbox(bbox, not_submitted=True)
                refreshed = self._snapshot(not_submitted=True)
                check_auth_and_region_gates(refreshed, not_submitted=True)
                refreshed_entry = resolve_entry(refreshed)
                if not _is_editable_entry_verified_blank(refreshed_entry) or _has_non_empty_user_draft(
                    refreshed, allow_music_title=allow_music_title
                ):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if int(refreshed_entry["index"]) != int(entry["index"]) or str(refreshed_entry.get("name", "")).strip() != expected_name:
                    if attempt < 2:
                        cur_snap = refreshed
                        continue
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if require_focus_check:
                    other_focused = any(
                        isinstance(c, Mapping)
                        and int(c.get("index", -1)) != int(refreshed_entry["index"])
                        and "focused" in c.get("states", [])
                        for c in refreshed.get("controls", [])
                    )
                    if other_focused or (
                        not focus_res.get("focused", False) and "focused" not in set(refreshed_entry.get("states", []))
                    ):
                        if attempt < 2:
                            cur_snap = refreshed
                            continue
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                return refreshed
        finally:
            self._quote_skip_grid_tiles = prev_skip
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _verify_entered_prompt_matches(
        self,
        snap: Mapping[str, Any],
        prompt: str,
        *,
        resolve_entry: Any = None,
    ) -> None:
        """Verify pasted prompt actually landed in the visible prompt entry before clicking Generate."""
        entry_resolver = self._find_prompt_entry if resolve_entry is None else resolve_entry
        entry = entry_resolver(snap)
        stripped = prompt.strip()
        expected_sha = hashlib.sha256(stripped.encode("utf-8")).hexdigest()
        expected_norm = " ".join(stripped.split())
        expected_norm_sha = hashlib.sha256(expected_norm.encode("utf-8")).hexdigest()

        if "has_draft" in entry and entry.get("has_draft") is False:
            _emit_stage_diag("submit_precheck_fail", reason="prompt_empty_after_paste")
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        draft_sha = entry.get("draft_sha256")
        draft_norm_sha = entry.get("draft_norm_sha256")
        if (isinstance(draft_sha, str) and draft_sha) or (isinstance(draft_norm_sha, str) and draft_norm_sha):
            if draft_sha == expected_sha or draft_norm_sha == expected_norm_sha:
                return
            _emit_stage_diag("submit_precheck_fail", reason="prompt_hash_mismatch")
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        raw_text = entry.get("text")
        if isinstance(raw_text, str):
            cleaned = " ".join(raw_text.replace("\ufffc", " ").split())
            placeholder = " ".join(str(entry.get("name") or "").strip().split())
            if cleaned and cleaned != placeholder:
                if len(expected_norm) <= 480:
                    if cleaned != expected_norm:
                        _emit_stage_diag("submit_precheck_fail", reason="prompt_text_mismatch")
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                elif not expected_norm.startswith(cleaned[:200]):
                    _emit_stage_diag("submit_precheck_fail", reason="prompt_prefix_mismatch")
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    @staticmethod
    def _verify_settings_trigger_summary_matches(
        snap: Mapping[str, Any],
        *,
        parameters: Mapping[str, Any],
        output_count: int,
    ) -> None:
        """Re-check closed `设置触发器` summary against frozen proposal duration/outputCount/aspectRatio right before click."""
        if _is_settings_popover_open(snap):
            return
        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        triggers = [
            c
            for c in controls
            if not c.get("in_grid")
            and c.get("role") in ("button", "push button", "toggle button")
            and (
                "设置触发器" in str(c.get("name", "")).strip().casefold()
                or "settings trigger" in str(c.get("name", "")).strip().casefold()
            )
        ]
        if len(triggers) != 1:
            return
        summary = " ".join(
            str(triggers[0].get(k) or "").strip()
            for k in ("text", "description")
            if isinstance(triggers[0].get(k), str) and str(triggers[0].get(k)).strip()
        )
        if not summary:
            return
        out_match = _TRIGGER_SUMMARY_OUTPUT_RE.search(summary)
        if out_match is not None and int(out_match.group(1)) != output_count:
            _emit_stage_diag("submit_precheck_fail", reason="settings_summary_output_drift")
            raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
        req_dur = parameters.get("durationSeconds")
        if isinstance(req_dur, int) and not isinstance(req_dur, bool):
            dur_match = _SETTINGS_TRIGGER_DURATION_RE.search(summary)
            if dur_match is not None and int(dur_match.group(1)) != req_dur:
                _emit_stage_diag("submit_precheck_fail", reason="settings_summary_duration_drift")
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
        req_aspect = parameters.get("aspectRatio")
        if isinstance(req_aspect, str) and req_aspect.strip():
            aspect_match = _SETTINGS_TRIGGER_ASPECT_RE.search(summary)
            if aspect_match is not None and aspect_match.group(1) != req_aspect.strip():
                _emit_stage_diag("submit_precheck_fail", reason="settings_summary_aspect_drift")
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)

    def _enter_prompt(
        self,
        snap: Mapping[str, Any],
        prompt: str,
        *,
        allow_music_title: str | None = None,
        resolve_entry: Any = None,
    ) -> dict[str, Any]:
        entry_resolver = self._find_prompt_entry if resolve_entry is None else resolve_entry
        self._focus_blank_entry(snap, entry_resolver, allow_music_title=allow_music_title)
        self._paste_text(prompt, not_submitted=True)
        time.sleep(0.15)
        # 填词完成后强制切回全量快照，确保后续点击前基线（全部历史卡片与提示框）与点击后认领绝不跳过网格。
        self._quote_skip_grid_tiles = False
        post_paste = self._snapshot(not_submitted=True)
        check_auth_and_region_gates(post_paste, not_submitted=True)
        return post_paste

    def _receipt_status(
        self,
        card: Mapping[str, Any],
        snap: Mapping[str, Any],
        channel: str,
        parameters: Mapping[str, Any],
        *,
        prompt: str | None = None,
    ) -> dict[str, Any]:
        url = snap.get("address_url", "")
        formats = ("mp4", "webm") if channel == "flow_video" else (parameters.get("format"),)
        expected_url = self._urls[channel]
        same_scheme = "://" not in url or urllib.parse.urlsplit(url).scheme == urllib.parse.urlsplit(expected_url).scheme
        inspect_card: Mapping[str, Any] = card
        grid_status_texts: list[str] | None = None
        if channel == "flow_video" and card.get("is_grid_tile") is True:
            # 仅基于剥离卡标题/原 prompt 后的独立状态文案判态，防止标题自带“违反政策/失败”等字样被误判为确证失败。
            grid_status_texts = self._extract_grid_tile_status_texts(card, prompt=prompt)
            inspect_card = {**card, "texts": grid_status_texts}
        status = inspect_card_status(
            inspect_card, snap["controls"], formats=tuple(fmt for fmt in formats if fmt in _RECEIPT_LABELS),
            page_url=url if same_scheme and _url_matches_channel(url, expected_url) else "",
        )
        if (
            grid_status_texts is not None
            and status.get("state") == "failed"
            and self._has_explicit_independent_generating_status(grid_status_texts)
        ):
            # 同一网格卡同时出现明确进度信号与失败文案时冲突存疑，保守回落 unknown，绝不误认终态失败。
            return {"state": "unknown", "code": None, "download_controls": []}
        return status

    # 1080p 高清重塑由 Flow 服务端耗时约 75~157s 完成；点击后与复查均不在账号锁内盲等 90s，
    # 仅保留极短有界窗口兼容即时/缓存落盘与在途 .crdownload 收尾，其余立即释放账号锁走短查询。
    _HD_CLICK_SHORT_WAIT_S = 5.0
    _HD_QUERY_ACTIVE_SHORT_WAIT_S = 3.0

    class _PendingHdDownloadInProgress(Exception):
        """内部控制流：仅表示已明确点击且归属已核实的高清重塑仍在正常等待/传输中。"""

        def __init__(self, pending: Mapping[str, Any]) -> None:
            self.pending = dict(pending)
            super().__init__("pending_hd_download_in_progress")

    def _snapshot_browser_downloads(self) -> dict[str, tuple[int, int, int]]:
        self._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
        out: dict[str, tuple[int, int, int]] = {}
        for entry in self._browser_downloads_dir.iterdir():
            if not entry.is_file():
                continue
            st = entry.stat()
            out[entry.name] = (st.st_ino, st.st_size, st.st_mtime_ns)
        return out

    def _read_pending_video_download(self) -> dict[str, Any] | None:
        try:
            info = self._pending_video_path.lstat()
        except FileNotFoundError:
            return None
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        try:
            pending = json.loads(self._pending_video_path.read_text(encoding="utf-8"))
        except (ValueError, OSError) as exc:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown") from exc
        if (not isinstance(pending, dict) or not isinstance(pending.get("attempt_id"), str)
                or not OPAQUE_ID_RE.fullmatch(pending["attempt_id"]) or not isinstance(pending.get("editor"), str)
                or not isinstance(pending.get("name"), str) or not isinstance(pending.get("before"), dict)):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        return pending

    def _video_raw_dir(self, attempt_id: str, output_dir: pathlib.Path | None) -> pathlib.Path:
        # 只从受控根目录构造原任务的确定性文件名，不使用回执中的任意路径找片。
        raw = self._media_root / attempt_id / "raw"
        if (not OPAQUE_ID_RE.fullmatch(attempt_id) or raw.parent.is_symlink() or raw.is_symlink()
                or (output_dir is not None and (output_dir.parts[-2:] != (attempt_id, "raw")
                    or output_dir.parent.parent.resolve() != self._media_root))):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        return raw

    @staticmethod
    def _video_stage_candidate(raw: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path] | None:
        candidate = None
        for ext in (".mp4", ".webm"):
            staged = raw / f"receipt_{raw.parent.name}{ext}"
            for path in (staged, raw / f".{staged.name}.tmp"):
                try:
                    info = path.lstat()
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown") from exc
                if candidate or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
                candidate = (path, staged)
        return candidate

    def _finish_editor_video(
        self, pending: Mapping[str, Any], meta: dict[str, Any], path: pathlib.Path, staged: pathlib.Path,
    ) -> None:
        content_type = _CONTENT_TYPE_BY_EXT[("flow_video", staged.suffix)]
        duration = meta.get("duration_seconds", 8)
        # 旧标记没有摘要字段。新标记的空摘要只证明已准备点击，不能认领无回执的文件。
        captured = pending.get("capture_sha256")
        recorded = meta.get("download_sha256")
        if "capture_sha256" in pending and captured is None and not recorded:
            raise MediaValidationError("Unconfirmed Flow video download")
        facts = verify_media_file(path, "video", probe_timeout_s=self._probe_timeout_s)
        if any(digest is not None and digest != facts["sha256"] for digest in (captured, recorded)):
            raise MediaValidationError("Unexpected Flow video digest")
        # 容器尾部可能含 AAC 填充，按交付层同一容差核对。下载标签不能证明文件尺寸。
        video_mode = meta.get("video_mode")
        if (
            facts["mime_type"] != content_type
            or not facts.get("width")
            or not facts.get("height")
            or not facts.get("duration_ms")
        ):
            raise MediaValidationError("Unexpected Flow video")
        measured_short_edge = min(int(facts["width"]), int(facts["height"]))
        if measured_short_edge < 720:
            raise MediaValidationError("Unexpected low-resolution Flow video")
        container_ms = facts.get("duration_ms")
        raw_video_ms = facts.get("video_duration_ms")
        has_ffprobe = shutil.which("ffprobe") is not None
        if video_mode in ("edit", "extend"):
            if (
                content_type == "video/mp4"
                and has_ffprobe
                and (isinstance(raw_video_ms, bool) or not isinstance(raw_video_ms, int) or raw_video_ms <= 0)
            ):
                raise MediaValidationError("Unexpected Flow video duration")
        video_ms = (
            raw_video_ms
            if isinstance(raw_video_ms, int) and not isinstance(raw_video_ms, bool) and raw_video_ms > 0
            else container_ms
        )
        if video_mode == "extend":
            obs_dur = meta.get("observed_editor_duration_seconds")
            src_dur_ms = meta.get("source_duration_ms")
            if isinstance(duration, bool) or not isinstance(duration, int) or not (1 <= duration <= 15):
                raise MediaValidationError("Unexpected Flow video duration")
            base_source_ms = (
                src_dur_ms
                if isinstance(src_dur_ms, int) and not isinstance(src_dur_ms, bool) and 1 <= src_dur_ms <= MAX_SOURCE_VIDEO_DURATION_MS
                else duration * 1000
            )
            # 与主站 validateFlowVideoOutputDuration 对齐：画面与容器均须严格 > 源视频轨 + 250ms 且 <= 30250ms，彼此偏差 <= 250ms。
            if (
                video_ms <= base_source_ms + 250
                or container_ms <= base_source_ms + 250
                or video_ms > MAX_EXTENDED_VIDEO_DURATION_MS
                or container_ms > MAX_EXTENDED_VIDEO_DURATION_MS
                or abs(container_ms - video_ms) > 250
            ):
                raise MediaValidationError("Unexpected Flow video duration")
            if isinstance(obs_dur, int) and not isinstance(obs_dur, bool):
                if (
                    obs_dur <= duration
                    or abs(video_ms - obs_dur * 1000) > 1_250
                    or abs(container_ms - obs_dur * 1000) > 1_250
                ):
                    raise MediaValidationError("Unexpected Flow video duration")
        elif video_mode == "edit":
            obs_dur = meta.get("observed_editor_duration_seconds")
            src_dur_ms = meta.get("source_duration_ms")
            if isinstance(duration, bool) or not isinstance(duration, int) or not (1 <= duration <= 15):
                raise MediaValidationError("Unexpected Flow video duration")
            base_source_ms = (
                src_dur_ms
                if isinstance(src_dur_ms, int) and not isinstance(src_dur_ms, bool) and 1 <= src_dur_ms <= MAX_SOURCE_VIDEO_DURATION_MS
                else duration * 1000
            )
            # 与主站 validateFlowVideoOutputDuration 对齐：编辑成片画面与容器分别对源视频轨 ±250ms（旧记录无源毫秒时按冻结秒数 ±250ms，不减校验）。
            if abs(video_ms - base_source_ms) > 250 or abs(container_ms - base_source_ms) > 250:
                raise MediaValidationError("Unexpected Flow video duration")
            if isinstance(obs_dur, int) and not isinstance(obs_dur, bool):
                if abs(video_ms - obs_dur * 1000) > 1_250 or abs(container_ms - obs_dur * 1000) > 1_250:
                    raise MediaValidationError("Unexpected Flow video duration")
        else:
            if duration not in (8, 15) or abs(container_ms - duration * 1000) > 250:
                raise MediaValidationError("Unexpected Flow video")
        if path != staged:
            os.chmod(path, 0o600)
            path.replace(staged)
        downloaded = list(meta.get("downloaded_tile_ids") or ())
        if meta["verified_tile_id"] not in downloaded:
            downloaded.append(meta["verified_tile_id"])
        pending_opt = pending.get("download_option")
        if isinstance(pending_opt, Mapping) and isinstance(pending_opt.get("name"), str):
            opt_code = pending_opt.get("code")
            opt_code = opt_code if isinstance(opt_code, str) and opt_code in VALID_VIDEO_DOWNLOAD_OPTIONS else None
            opt_record: dict[str, Any] = {
                "name": pending_opt["name"],
                "tier": pending_opt.get("tier"),
                "pricing": pending_opt.get("pricing"),
                "code": opt_code,
            }
            if isinstance(pending_opt.get("hd_max_credits"), int) and not isinstance(pending_opt.get("hd_max_credits"), bool):
                opt_record["hd_max_credits"] = pending_opt["hd_max_credits"]
            if isinstance(pending_opt.get("expected_credits"), int) and not isinstance(pending_opt.get("expected_credits"), bool):
                opt_record["expected_credits"] = pending_opt["expected_credits"]
        else:
            raw_opt_name = str(pending.get("name", ""))
            opt_low = raw_opt_name.strip().casefold()
            opt_code = None
            opt_record = {
                "name": raw_opt_name,
                "tier": "1080p" if opt_low.startswith("1080p") else ("720p" if opt_low.startswith("720p") else None),
                "pricing": None,
                "code": None,
            }
        pending_bal = pending.get("download_balance_before")
        valid_pending_bal = (
            pending_bal
            if isinstance(pending_bal, (int, float)) and not isinstance(pending_bal, bool) and math.isfinite(pending_bal) and pending_bal >= 0
            else None
        )
        fallback_from_hd = pending.get("fallback_from_hd")
        if isinstance(fallback_from_hd, Mapping):
            # 曾触发过一次免单 720p 兜底：按实际交付尺寸诚实登记 downloadOption，同时保留原 HD 尝试与观测余额，绝不谎报 1080p。
            measured_short_edge = min(int(facts["width"]), int(facts["height"]))
            hd_opt = fallback_from_hd.get("download_option")
            if measured_short_edge >= 1080 and isinstance(hd_opt, Mapping) and isinstance(hd_opt.get("name"), str):
                hd_code = hd_opt.get("code")
                final_opt_code = hd_code if isinstance(hd_code, str) and hd_code in VALID_VIDEO_DOWNLOAD_OPTIONS else None
                final_opt_record: dict[str, Any] = dict(hd_opt)
                final_opt_record["code"] = final_opt_code
                meta["hd_fallback_outcome"] = "late_hd_delivered"
            else:
                final_opt_record = opt_record
                final_opt_code = opt_code
                meta["hd_fallback_outcome"] = "fallback_720p_delivered"
            meta["hd_fallback_attempted"] = True
            if meta.get("hd_download_attempt") is None:
                meta["hd_download_attempt"] = dict(fallback_from_hd)
        else:
            final_opt_record = meta.get("download_option") or opt_record
            final_opt_code = meta.get("download_option_code") or opt_code
            # 严禁低清文件冒充 1080p：非兜底路径点击了 1080p 选项但实测短边 < 1080 时，按实测诚实降记为 720p_original 并保留原尝试记录。
            is_claimed_hd = (
                final_opt_code in ("1080p_credits", "1080p_free", "1080p_zero_credits", "1080p_included")
                or (isinstance(final_opt_record, Mapping) and final_opt_record.get("tier") == "1080p")
            )
            if is_claimed_hd and measured_short_edge < 1080:
                if meta.get("hd_download_attempt") is None:
                    meta["hd_download_attempt"] = dict(final_opt_record) if isinstance(final_opt_record, Mapping) else dict(opt_record)
                meta["hd_delivery_downgraded"] = True
                final_opt_code = "720p_original"
                final_opt_record = {
                    "name": str(final_opt_record.get("name", "")) if isinstance(final_opt_record, Mapping) else str(opt_record["name"]),
                    "tier": "720p",
                    "pricing": "native_original",
                    "code": "720p_original",
                }
        meta.update(
            staged_media_path=str(staged),
            content_type=content_type,
            downloaded_tile_ids=downloaded,
            download_sha256=facts["sha256"],
            download_facts={k: facts[k] for k in ("width", "height", "duration_ms")},
            download_option=final_opt_record,
            download_option_code=final_opt_code,
            download_balance_before=(
                meta["download_balance_before"]
                if meta.get("download_balance_before") is not None
                else valid_pending_bal
            ),
        )
        self._save_attempt_meta(pending["attempt_id"], meta)
        self._pending_video_path.unlink()

    def _recover_moved_video(
        self, pending: Mapping[str, Any], owner: dict[str, Any] | None, *,
        output_dir: pathlib.Path | None = None, prompt: str | None = None,
    ) -> tuple[pathlib.Path, str] | None:
        attempt_id = pending["attempt_id"]
        raw = self._video_raw_dir(attempt_id, output_dir)
        candidate = self._video_stage_candidate(raw)
        if not candidate:
            if owner and owner.get("staged_media_path") is not None:
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
            return None
        path, staged = candidate
        if not owner:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        project, asset = owner.get("project_id"), owner.get("verified_asset_id")
        task = owner.get("task_id")
        expected = owner.get("expected_tile_id", task)
        verified = owner.get("verified_tile_id")
        before = owner.get("pre_click_card_ids")
        if (owner.get("submitted") is not True or owner.get("attempt_id", attempt_id) != attempt_id
                or owner.get("channel", "flow_video") != "flow_video" or owner.get("is_grid_tile") is False
                or not project or not asset or _project_route({"address_url": pending["editor"]}) != (project, asset)
                or pending["editor"] != f"flow.google.com/project/{project}/edit/{asset}"
                or owner.get("staged_media_path") not in (None, str(staged))
                or owner.get("content_type") not in (None, _CONTENT_TYPE_BY_EXT[("flow_video", staged.suffix)])):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        # 成品可能已改名，任务 ID 只能是原提示卡或核验过详情的成品卡。
        if (not isinstance(verified, str) or not OPAQUE_ID_RE.fullmatch(verified) or task not in (expected, verified)
                or not isinstance(expected, str) or not _GRID_TILE_ID.fullmatch(expected) or not expected.endswith("-1")
                or owner.get("pre_click_cards_observed") is not True or not isinstance(before, list)
                or any(not isinstance(cid, str) or not OPAQUE_ID_RE.fullmatch(cid)
                       or cid.startswith(expected[:-1]) or cid == verified for cid in before)
                or (prompt is not None and not _video_receipt_matches(owner, prompt))):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        try:
            self._finish_editor_video(pending, owner, path, staged)
        except (MediaValidationError, MediaProbeTimeoutError) as exc:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown") from exc
        return staged, owner["content_type"]

    def _record_pending_probe_stage(
        self, *, attempt_id: str, channel: str, staged: pathlib.Path, content_type: str
    ) -> None:
        """在受控目录落盘后、ffprobe 之前登记同单归属与 SHA-256，供 ffprobe 超时或中断后只读复查原文件。"""
        if not OPAQUE_ID_RE.fullmatch(attempt_id) or channel not in ("flow_music", "flow_video"):
            return
        meta = self._load_attempt_meta(attempt_id)
        if not meta or meta.get("submitted") is not True or meta.get("channel") != channel:
            return
        raw = self._media_root / attempt_id / "raw"
        if raw.parent.is_symlink() or raw.is_symlink():
            return
        ext = staged.suffix.lower()
        if _CONTENT_TYPE_BY_EXT.get((channel, ext)) != content_type:
            return
        expected_name = f"receipt_{attempt_id}{ext}"
        if (
            staged.name != expected_name
            or staged.parent.parts[-2:] != (attempt_id, "raw")
            or staged.parent.parent.parent.resolve() != self._media_root
        ):
            return
        canonical_staged = raw / expected_name
        try:
            info = canonical_staged.lstat()
        except OSError:
            return
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            return
        meta["pending_probe_media_path"] = str(canonical_staged)
        meta["pending_probe_content_type"] = content_type
        meta["pending_probe_sha256"] = sha256_file(canonical_staged)
        self._save_attempt_meta(attempt_id, meta)

    def _clear_pending_probe_stage(
        self, attempt_id: str, meta_record: dict[str, Any] | None = None
    ) -> None:
        meta = meta_record if meta_record is not None else self._load_attempt_meta(attempt_id)
        if meta is None:
            return
        changed = False
        for key in _PENDING_PROBE_META_KEYS:
            if key in meta:
                meta.pop(key, None)
                changed = True
        if changed:
            self._save_attempt_meta(attempt_id, meta)

    def _recover_pending_probe_stage(
        self,
        *,
        attempt_id: str,
        channel: str,
        output_dir: pathlib.Path | None,
        parameters: Mapping[str, Any],
        task_id: str | None,
        meta_record: dict[str, Any],
    ) -> tuple[pathlib.Path, str]:
        """ffprobe 超时后只读重查已归属本单、位于受控目录的落盘文件（严校验归属/路径/格式/摘要，不任意接盘）。"""
        if (
            meta_record.get("submitted") is not True
            or meta_record.get("attempt_id", attempt_id) != attempt_id
            or meta_record.get("channel") != channel
            or (task_id and meta_record.get("task_id") not in (None, task_id))
        ):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        raw = self._video_raw_dir(attempt_id, output_dir)
        allowed_exts = _allowed_pending_probe_exts(channel, parameters, meta_record)
        staged_str = meta_record.get("pending_probe_media_path")
        pending_ct = meta_record.get("pending_probe_content_type")
        pending_sha = meta_record.get("pending_probe_sha256")
        if (
            allowed_exts is None
            or not isinstance(staged_str, str)
            or not isinstance(pending_ct, str)
            or not isinstance(pending_sha, str)
            or not re.fullmatch(r"[0-9a-f]{64}", pending_sha)
        ):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        allowed_paths = {str(raw / f"receipt_{attempt_id}{ext}"): ext for ext in allowed_exts}
        ext = allowed_paths.get(staged_str)
        if ext is None or _CONTENT_TYPE_BY_EXT.get((channel, ext)) != pending_ct:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        staged = pathlib.Path(staged_str)
        try:
            info = staged.lstat()
        except OSError as exc:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False) from exc
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        if sha256_file(staged) != pending_sha:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        try:
            if channel == "flow_video":
                verify_media_file(staged, "video", probe_timeout_s=self._probe_timeout_s)
            else:
                _verify_flow_music_audio(staged, probe_timeout_s=self._probe_timeout_s)
        except MediaProbeTimeoutError as exc:
            # 复查仍超时：保留原文件与待检登记，继续返回 unknown，绝不删文件或重发。
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False) from exc
        except MediaValidationError as exc:
            staged.unlink(missing_ok=True)
            self._clear_pending_probe_stage(attempt_id, meta_record)
            raise UiDriverError("MEDIA_UNAVAILABLE", not_submitted=False) from exc

        for key in _PENDING_PROBE_META_KEYS:
            meta_record.pop(key, None)
        meta_record["staged_media_path"] = str(staged)
        meta_record["content_type"] = pending_ct
        self._save_attempt_meta(attempt_id, meta_record)
        return staged, pending_ct

    def _pending_video_download(self, attempt_id: str, editor: str | None) -> dict[str, Any] | None:
        pending = self._read_pending_video_download()
        if not pending:
            return None
        # 后一镜也可以补齐原任务回执，但绝不能接管它的文件或继续它的下载。
        if pending["attempt_id"] != attempt_id and self._recover_moved_video(
            pending, self._load_attempt_meta(pending["attempt_id"])
        ):
            return None
        if not editor or pending["attempt_id"] != attempt_id or pending["editor"] != editor:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        return pending

    def _ensure_no_foreign_pending_video_download(self, attempt_id: str) -> None:
        """共享下载目录排他保护：当存在归属其他视频任务的待回收下载时，仅尝试替原单补齐已移入文件，绝不放行跨单或音乐下载。"""
        pending = self._read_pending_video_download()
        if not pending or pending["attempt_id"] == attempt_id:
            return
        if self._recover_moved_video(pending, self._load_attempt_meta(pending["attempt_id"])):
            return
        raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)

    @staticmethod
    def _validate_pending_video_before(pending: Mapping[str, Any]) -> dict[str, tuple[int, int, int]]:
        raw_before = pending.get("before")
        if not isinstance(raw_before, Mapping):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        validated: dict[str, tuple[int, int, int]] = {}
        for name, sig in raw_before.items():
            if (
                not isinstance(name, str)
                or not isinstance(sig, (list, tuple))
                or len(sig) != 3
                or any(isinstance(x, bool) or not isinstance(x, int) for x in sig)
            ):
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
            validated[name] = (int(sig[0]), int(sig[1]), int(sig[2]))
        return validated

    def _is_verified_pending_video_owner(
        self,
        pending: Mapping[str, Any],
        owner: Mapping[str, Any] | None,
        *,
        attempt_id: str,
        output_dir: pathlib.Path | None = None,
        prompt: str | None = None,
        task_id: str | None = None,
        require_prompt: bool = True,
    ) -> bool:
        """严格核对 pending_video_download 与 attempt 回执的唯一任务归属、verified_editor 与真实身份。"""
        if not owner or pending.get("attempt_id") != attempt_id:
            return False
        self._video_raw_dir(attempt_id, output_dir)
        project = owner.get("project_id")
        asset = owner.get("verified_asset_id")
        verified = owner.get("verified_tile_id")
        task = owner.get("task_id")
        expected = owner.get("expected_tile_id", task)
        before_cards = owner.get("pre_click_card_ids")
        video_mode = owner.get("video_mode")
        is_source_video_task = video_mode in ("edit", "extend")
        duration = owner.get("duration_seconds", 8)
        valid_duration = (
            isinstance(duration, int) and not isinstance(duration, bool) and 1 <= duration <= 15
            if is_source_video_task
            else duration in (8, 15)
        )
        if (
            owner.get("submitted") is not True
            or owner.get("attempt_id", attempt_id) != attempt_id
            or owner.get("channel", "flow_video") != "flow_video"
            or owner.get("is_grid_tile") is False
            or owner.get("staged_media_path") is not None
            or not isinstance(project, str)
            or not project
            or not isinstance(asset, str)
            or not asset
            or (owner.get("source_asset_id") and asset == owner.get("source_asset_id"))
            or _project_route({"address_url": pending.get("editor", "")}) != (project, asset)
            or pending.get("editor") != f"flow.google.com/project/{project}/edit/{asset}"
            or not isinstance(verified, str)
            or not OPAQUE_ID_RE.fullmatch(verified)
            or verified in (owner.get("downloaded_tile_ids") or ())
            or task not in (expected, verified)
            or (task_id is not None and task != task_id)
            or not isinstance(expected, str)
            or not _GRID_TILE_ID.fullmatch(expected)
            or not expected.endswith("-1")
            or owner.get("pre_click_cards_observed") is not True
            or not isinstance(before_cards, list)
            or any(
                not isinstance(cid, str)
                or not OPAQUE_ID_RE.fullmatch(cid)
                or cid.startswith(expected[:-1])
                or cid == verified
                for cid in before_cards
            )
            or not valid_duration
        ):
            return False
        if require_prompt and (
            not isinstance(prompt, str) or not prompt.strip() or not _video_receipt_matches(owner, prompt)
        ):
            return False
        if not require_prompt and prompt is not None and (
            not isinstance(prompt, str) or not prompt.strip() or not _video_receipt_matches(owner, prompt)
        ):
            return False
        return True

    def _can_return_hd_download_submitted(
        self,
        pending: Mapping[str, Any] | None,
        owner: Mapping[str, Any] | None,
        *,
        attempt_id: str,
        output_dir: pathlib.Path | None,
        prompt: str | None = None,
        task_id: str | None = None,
        require_prompt: bool = True,
        active_transfer: bool = False,
    ) -> bool:
        """只有明确已点、唯一任务与 verified_editor/真实身份已核对、无异常且未超过有界冷却窗的 HD 原下载才可返回 submitted。"""
        if not pending or not owner:
            return False
        if pending.get("click_confirmed") is not True:
            return False
        if not _is_pending_hd_download(pending):
            return False
        if (
            pending.get("fallback_attempted") is True
            or "fallback_from_hd" in pending
            or owner.get("hd_fallback_attempted") is True
            or pending.get("capture_sha256") is not None
            or pending.get("validation_failed") is True
        ):
            return False
        if not self._is_verified_pending_video_owner(
            pending,
            owner,
            attempt_id=attempt_id,
            output_dir=output_dir,
            prompt=prompt,
            task_id=task_id,
            require_prompt=require_prompt,
        ):
            return False
        raw = self._video_raw_dir(attempt_id, output_dir)
        if self._video_stage_candidate(raw) is not None:
            return False
        started_at = self._pending_started_at(pending, owner)
        if started_at is None or self._download_timeout_s <= 0 or self._hd_reload_wait_s <= 0:
            return False
        elapsed = time.time() - started_at
        if elapsed < -60.0:
            return False
        if active_transfer:
            limit_s = self._hd_fallback_wait_s if self._hd_fallback_wait_s > 0 else self._hd_reload_wait_s
            return elapsed < limit_s
        limit_s = (
            min(self._hd_reload_wait_s, self._hd_fallback_wait_s)
            if self._hd_fallback_wait_s > 0
            else self._hd_reload_wait_s
        )
        return elapsed < limit_s

    def _guard_active_hd_pending_before_navigation(
        self, *, attempt_id: str | None = None, not_submitted: bool
    ) -> None:
        """共享导航前置保护：仅在存在他单确认有效且未过期的高清下载时阻止切页；优先补齐原单已移入文件，绝不阻塞本单/只读过期或陈旧异常标记。"""
        try:
            pending = self._read_pending_video_download()
        except UiDriverError:
            return
        if not pending:
            return
        pending_attempt_id = pending["attempt_id"]
        if attempt_id is not None and pending_attempt_id == attempt_id:
            return
        owner = self._load_attempt_meta(pending_attempt_id)
        try:
            if self._recover_moved_video(pending, owner):
                return
        except UiDriverError:
            return
        try:
            before = self._validate_pending_video_before(pending)
        except UiDriverError:
            return
        after = self._snapshot_browser_downloads()
        before_had_temps = any(name.endswith((".crdownload", ".part", ".tmp")) for name in before)
        has_active_temps = any(name.endswith((".crdownload", ".part", ".tmp")) for name in after)
        changed_videos = [
            fname
            for fname, sig in after.items()
            if not fname.startswith(".")
            and not fname.endswith((".crdownload", ".part", ".tmp"))
            and pathlib.Path(fname).suffix.lower() in (".mp4", ".webm")
            and (fname not in before or before[fname] != sig)
        ]
        is_active_hd = False
        try:
            if has_active_temps:
                if not before_had_temps:
                    is_active_hd = self._can_return_hd_download_submitted(
                        pending,
                        owner,
                        attempt_id=pending_attempt_id,
                        output_dir=None,
                        require_prompt=False,
                        active_transfer=True,
                    )
            elif after == before or bool(changed_videos):
                # 确认已点的高清下载在 180s 单次刷新后、到 300s 兜底前仍须保护原详情页不被外来任务切走；
                # 统一采用 _hd_fallback_wait_s（默认 300s）有界保护窗，到窗或原单兜底/释放后自动放行，绝不永久锁死。
                is_active_hd = self._can_return_hd_download_submitted(
                    pending,
                    owner,
                    attempt_id=pending_attempt_id,
                    output_dir=None,
                    require_prompt=False,
                    active_transfer=True,
                )
        except UiDriverError:
            return
        if not is_active_hd:
            return
        if not_submitted:
            # 核价/新提交尚未点击官方按钮：必须明确标 not_submitted=True，绝不误判为已扣费。
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=True)
        raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)

    @staticmethod
    def _build_pending_hd_submitted_result(
        req: UiQueryRequest,
        pending: Mapping[str, Any],
        meta_record: Mapping[str, Any],
        *,
        bound_id: str | None = None,
        credits_quoted: int | float | None = None,
        obs_before: int | float | None = None,
    ) -> UiTaskResult:
        opt_code = meta_record.get("download_option_code")
        pending_opt = pending.get("download_option")
        if opt_code not in VALID_VIDEO_DOWNLOAD_OPTIONS and isinstance(pending_opt, Mapping):
            raw_code = pending_opt.get("code")
            if isinstance(raw_code, str) and raw_code in VALID_VIDEO_DOWNLOAD_OPTIONS:
                opt_code = raw_code
        dl_bal = meta_record.get("download_balance_before")
        if dl_bal is None:
            raw_bal = pending.get("download_balance_before")
            if (
                isinstance(raw_bal, (int, float))
                and not isinstance(raw_bal, bool)
                and math.isfinite(raw_bal)
                and raw_bal >= 0
            ):
                dl_bal = raw_bal
        return UiTaskResult(
            state="submitted",
            task_id=bound_id or req.task_id or meta_record.get("task_id"),
            credits_quoted=credits_quoted if credits_quoted is not None else meta_record.get("credits_quoted"),
            observed_balance_before=obs_before if obs_before is not None else meta_record.get("observed_balance_before"),
            download_option=opt_code if isinstance(opt_code, str) and opt_code in VALID_VIDEO_DOWNLOAD_OPTIONS else None,
            download_balance_before=dl_bal,
            not_submitted=False,
            flow_video_stage="download_pending",
        )

    def _stage_and_finish_editor_capture(
        self,
        *,
        captured: pathlib.Path,
        pending: dict[str, Any],
        editor_meta: dict[str, Any],
        output_dir: pathlib.Path,
        attempt_id: str,
        channel: str,
    ) -> tuple[pathlib.Path, str]:
        """原子记录 capture_sha256、移入受控 raw 目录、probe 校验并清理 pending；错片与 probe 超时均保持保守。"""
        ext = captured.suffix.lower()
        content_type = _CONTENT_TYPE_BY_EXT.get((channel, ext))
        if content_type is None:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        raw = self._video_raw_dir(attempt_id, output_dir)
        raw.mkdir(parents=True, exist_ok=True)
        os.chmod(raw, 0o700)
        staged = raw / f"receipt_{attempt_id}{ext}"
        tmp_staged = raw / f".receipt_{attempt_id}{ext}.tmp"
        if (
            captured.is_symlink()
            or captured.stat().st_nlink != 1
            or self._video_stage_candidate(raw) is not None
        ):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        # 跨卷移动可能中途退出。先记录完整源文件摘要，重启后也能辨认完整的临时文件。
        pending["capture_sha256"] = sha256_file(captured)
        pending.pop("validation_failed", None)
        self._save_private_json(self._pending_video_path, pending)
        shutil.move(str(captured), str(tmp_staged))
        os.chmod(tmp_staged, 0o600)
        tmp_staged.replace(staged)
        try:
            self._finish_editor_video(pending, editor_meta, staged, staged)
        except MediaProbeTimeoutError as exc:
            # ffprobe 有界超时不代表文件无效：不删已落盘文件，保留 pending 与 capture_sha256 供同单只读恢复。
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False) from exc
        except MediaValidationError as exc:
            staged.unlink(missing_ok=True)
            # 错片/损坏文件：删除无效暂存但保留 pending 并标记校验失败，绝不退回 submitted、绝不重购或双击。
            pending["validation_failed"] = True
            self._save_private_json(self._pending_video_path, pending)
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False) from exc
        return staged, content_type

    def _short_query_confirmed_hd_pending(
        self,
        req: UiQueryRequest,
        pending: dict[str, Any],
        meta_record: dict[str, Any],
    ) -> UiTaskResult | None:
        """对已明确点击且归属完整的在途 HD 下载执行本地短查询：优先核对落盘/稳定文件与 probe 回收，不重进编辑器。"""
        if pending.get("click_confirmed") is not True:
            return None
        if (
            not _is_pending_hd_download(pending)
            or pending.get("fallback_attempted") is True
            or "fallback_from_hd" in pending
            or meta_record.get("hd_fallback_attempted") is True
        ):
            return None
        if pending.get("capture_sha256") is not None or pending.get("validation_failed") is True:
            return None
        raw = self._video_raw_dir(req.attempt_id, req.output_dir)
        before = self._validate_pending_video_before(pending)
        if not self._is_verified_pending_video_owner(
            pending,
            meta_record,
            attempt_id=req.attempt_id,
            output_dir=req.output_dir,
            prompt=req.prompt,
            task_id=req.task_id,
        ):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        if self._video_stage_candidate(raw) is not None:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)

        allowed_exts = (".mp4", ".webm")
        after = self._snapshot_browser_downloads()
        before_had_temps = any(name.endswith((".crdownload", ".part", ".tmp")) for name in before)
        active_temps = [name for name in after if name.endswith((".crdownload", ".part", ".tmp"))]
        changed_videos = [
            self._browser_downloads_dir / fname
            for fname, sig in after.items()
            if not fname.startswith(".")
            and not fname.endswith((".crdownload", ".part", ".tmp"))
            and pathlib.Path(fname).suffix.lower() in allowed_exts
            and (fname not in before or before[fname] != sig)
        ]

        if not active_temps and len(changed_videos) > 1:
            raise UiDriverError("CONFLICT", state="unknown", not_submitted=False)

        captured: pathlib.Path | None = None
        if not active_temps and len(changed_videos) == 1:
            cand = changed_videos[0]
            try:
                s1 = cand.stat().st_size
                time.sleep(0.15)
                if cand.is_file():
                    s2 = cand.stat().st_size
                    if s1 > 0 and s1 == s2 and self._snapshot_browser_downloads() == after:
                        captured = cand
            except OSError:
                captured = None
            if captured is None:
                short_wait = min(self._download_timeout_s, self._HD_QUERY_ACTIVE_SHORT_WAIT_S)
                if short_wait > 0:
                    captured = self._wait_for_browser_download(
                        before=before,
                        editor=pending["editor"],
                        allowed_exts=allowed_exts,
                        timeout_s=short_wait,
                    )
        elif active_temps:
            if before_had_temps:
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
            short_wait = min(self._download_timeout_s, self._HD_QUERY_ACTIVE_SHORT_WAIT_S)
            if short_wait > 0:
                captured = self._wait_for_browser_download(
                    before=before,
                    editor=pending["editor"],
                    allowed_exts=allowed_exts,
                    timeout_s=short_wait,
                )

        if captured is not None and captured.is_file():
            staged, content_type = self._stage_and_finish_editor_capture(
                captured=captured,
                pending=pending,
                editor_meta=meta_record,
                output_dir=raw,
                attempt_id=req.attempt_id,
                channel="flow_video",
            )
            return UiTaskResult(
                state="succeeded",
                task_id=req.task_id or meta_record.get("task_id"),
                credits_quoted=meta_record.get("credits_quoted"),
                credits_spent=meta_record.get("credits_spent"),
                observed_balance_before=meta_record.get("observed_balance_before"),
                observed_balance_after=meta_record.get("observed_balance_after"),
                download_option=meta_record.get("download_option_code"),
                download_balance_before=meta_record.get("download_balance_before"),
                media_path=staged,
                content_type=content_type,
                not_submitted=False,
            )

        if active_temps or changed_videos:
            after_wait = self._snapshot_browser_downloads()
            if (
                not before_had_temps
                and any(name.endswith((".crdownload", ".part", ".tmp")) for name in after_wait)
                and self._can_return_hd_download_submitted(
                    pending,
                    meta_record,
                    attempt_id=req.attempt_id,
                    output_dir=req.output_dir,
                    prompt=req.prompt,
                    task_id=req.task_id,
                    active_transfer=True,
                )
            ):
                return self._build_pending_hd_submitted_result(req, pending, meta_record)
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)

        if after == before:
            if self._can_return_hd_download_submitted(
                pending,
                meta_record,
                attempt_id=req.attempt_id,
                output_dir=req.output_dir,
                prompt=req.prompt,
                task_id=req.task_id,
                active_transfer=False,
            ):
                return self._build_pending_hd_submitted_result(req, pending, meta_record)
            # 已超过 HD 冷却/停滞窗口（默认 180s）：不再盲返 submitted，交回原有停滞刷新/5 分钟 720p 兜底链。
            return None

        # 共享下载目录被无关文件污染或基线变动：绝不返回 submitted，保守报 unknown。
        raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)

    def _pending_started_at(
        self, pending: Mapping[str, Any] | None, meta: Mapping[str, Any] | None = None,
    ) -> float | None:
        for candidate in (
            pending.get("started_at") if isinstance(pending, Mapping) else None,
            meta.get("download_started_at") if isinstance(meta, Mapping) else None,
        ):
            if (
                isinstance(candidate, (int, float))
                and not isinstance(candidate, bool)
                and math.isfinite(candidate)
                and candidate > 0
            ):
                return float(candidate)
        try:
            st = self._pending_video_path.lstat()
        except OSError:
            return None
        if stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and math.isfinite(st.st_mtime) and st.st_mtime > 0:
            return float(st.st_mtime)
        return None

    def _recover_stalled_video_download(
        self,
        attempt_id: str,
        editor: str,
        prompt: str,
        before: Mapping[str, tuple[int, int, int]],
        *,
        pending: Mapping[str, Any] | None = None,
    ) -> None:
        meta = self._load_attempt_meta(attempt_id)
        if not meta or not meta.get("submitted") or meta.get("staged_media_path") or meta.get("download_reloaded"):
            return
        project, asset = meta.get("project_id"), meta.get("verified_asset_id")
        if (not project or not asset or not meta.get("verified_tile_id")
                or editor != f"flow.google.com/project/{project}/edit/{asset}"):
            return
        if not meta.get("download_stalled"):
            self._save_attempt_meta(attempt_id, {**meta, "download_stalled": True})
            return

        active_pending = pending if pending is not None else self._read_pending_video_download()
        if (
            _is_pending_hd_download(active_pending)
            and not (isinstance(active_pending, Mapping) and active_pending.get("fallback_attempted"))
            and self._hd_reload_wait_s > 0
        ):
            started_at = self._pending_started_at(active_pending, meta)
            if started_at is None or (time.time() - started_at) < self._hd_reload_wait_s:
                return

        # 多次等待超时才刷新一次原详情页，仍须核验原成品和任务时长。
        snap = self._snapshot(not_submitted=False)
        if _project_route(snap) != (project, asset) or not _editor_duration_matches(
            snap,
            meta.get("duration_seconds", 8),
            allow_edit_duration=meta.get("video_mode") in ("edit", "extend"),
            video_mode=meta.get("video_mode"),
            source_duration_ms=meta.get("source_duration_ms"),
        ):
            return
        if not _editor_history_matches(snap, prompt) or not _video_receipt_matches(meta, prompt):
            return
        for ctrl in snap.get("controls", []):
            states = set(ctrl.get("states", []))
            if {"focused", "editable"} <= states or ctrl.get("in_menu"):
                return
            if "multi line" in states and str(ctrl.get("text", "")).strip(" \n\t\ufffc\u200b"):
                return
        if any(_VIDEO_DOWNLOAD_ACTIVE_TEXT_RE.search(t) for t in snap.get("texts", []) if isinstance(t, str)):
            return
        if self._snapshot_browser_downloads() != before:
            return
        self._save_attempt_meta(attempt_id, {**meta, "download_reloaded": True})
        self._press_key("ctrl+r", not_submitted=False)

    def _can_consider_hd_fallback(
        self,
        pending: Mapping[str, Any] | None,
        meta: Mapping[str, Any] | None,
        before: Mapping[str, tuple[int, int, int]],
        output_dir: pathlib.Path,
    ) -> bool:
        if not pending or not meta or self._hd_fallback_wait_s <= 0:
            return False
        if not _is_pending_hd_download(pending):
            return False
        if (
            pending.get("fallback_attempted") is True
            or "fallback_from_hd" in pending
            or pending.get("capture_sha256") is not None
            or meta.get("hd_fallback_attempted") is True
            or meta.get("hd_download_attempt") is not None
            or meta.get("staged_media_path") is not None
        ):
            return False
        if any(name.endswith((".crdownload", ".part", ".tmp")) for name in before):
            return False
        if self._video_stage_candidate(output_dir) is not None:
            return False
        started_at = self._pending_started_at(pending, meta)
        if started_at is None:
            return False
        return (time.time() - started_at) >= self._hd_fallback_wait_s

    @staticmethod
    def _has_video_download_resolution_menu(snap: Mapping[str, Any]) -> bool:
        """Return True when an open menu exposes concrete 720p/1080p/4K/original download items."""
        for ctrl in snap.get("controls", []):
            if not isinstance(ctrl, Mapping) or not ctrl.get("in_menu") or ctrl.get("role") != "menu item":
                continue
            low = " ".join(
                str(ctrl.get(k) or "").strip() for k in ("name", "text", "description")
            ).lower()
            if any(tok in low for tok in ("720p", "1080p", "4k", "原始尺寸", "original", "高清重塑", "upscaled")):
                return True
        return False

    def _open_video_download_menu(
        self,
        snap: dict[str, Any],
        *,
        route: tuple[str, str],
        editor: str,
        abort_check: Any = None,
        retry_direct_open: bool = False,
    ) -> tuple[bool, dict[str, Any]]:
        """Open video detail download resolution menu via direct button OR `更多 -> 悬停下载` cascading submenu."""
        if self._has_video_download_resolution_menu(snap):
            return True, snap
        if abort_check is not None and not abort_check(snap):
            return False, snap

        def _find_unique_editor_btn(cur: Mapping[str, Any], names: tuple[str, ...]) -> dict[str, Any] | None:
            matches = [
                c
                for c in cur.get("controls", [])
                if isinstance(c, Mapping)
                and not c.get("in_grid")
                and not c.get("in_menu")
                and c.get("role") in ("button", "push button")
                and str(c.get("name", "")).strip().casefold() in names
                and {"enabled", "sensitive"} <= set(c.get("states", ()))
            ]
            return {**matches[0], "verified_editor": editor} if len(matches) == 1 else None

        def _find_unique_download_submenu_item(cur: Mapping[str, Any]) -> Mapping[str, Any] | None:
            matches = [
                c
                for c in cur.get("controls", [])
                if isinstance(c, Mapping)
                and not c.get("in_grid")
                and c.get("in_menu")
                and c.get("role") == "menu item"
                and str(c.get("name", "")).strip().casefold() in ("下载", "download")
                and {"enabled", "sensitive"} <= set(c.get("states", ()))
            ]
            return matches[0] if len(matches) == 1 else None

        # 路径 1：直达「下载媒体内容 / Download media」按钮
        direct_btn = _find_unique_editor_btn(snap, ("下载媒体内容", "download media"))
        if direct_btn is not None:
            self._click_control(direct_btn, not_submitted=False)
            snap = self._snapshot(not_submitted=False)
            check_auth_and_region_gates(snap, not_submitted=False)
            if _project_route(snap) != route or (abort_check is not None and not abort_check(snap)):
                return False, snap
            if retry_direct_open and not any(c.get("in_menu") for c in snap.get("controls", [])):
                time.sleep(0.25)
                snap = self._snapshot(not_submitted=False)
                check_auth_and_region_gates(snap, not_submitted=False)
                if _project_route(snap) != route or (abort_check is not None and not abort_check(snap)):
                    return False, snap
            if self._has_video_download_resolution_menu(snap):
                _emit_stage_diag("video_menu_open", path="direct")
                return True, snap
            return True, snap

        # 路径 2：先确认是否已在「更多」一级菜单内，否则点击唯一「更多 / 更多选项 / More」按钮
        dl_item = _find_unique_download_submenu_item(snap)
        if dl_item is None:
            if any(c.get("in_menu") for c in snap.get("controls", [])):
                return False, snap
            more_btn = _find_unique_editor_btn(snap, ("更多", "更多选项", "more", "more options"))
            if more_btn is None:
                return False, snap
            self._click_control(more_btn, not_submitted=False)
            for poll_i in range(2):
                if poll_i > 0:
                    time.sleep(0.25)
                snap = self._snapshot(not_submitted=False)
                check_auth_and_region_gates(snap, not_submitted=False)
                if _project_route(snap) != route or (abort_check is not None and not abort_check(snap)):
                    return False, snap
                if self._has_video_download_resolution_menu(snap):
                    _emit_stage_diag("video_menu_open", path="more_direct")
                    return True, snap
                dl_item = _find_unique_download_submenu_item(snap)
                if dl_item is not None:
                    break
            if dl_item is None:
                _emit_stage_diag("video_menu_open", path="more_no_download_item")
                return False, snap

        # 悬停唯一「下载 / Download」菜单项展开 720p/1080p 子菜单；弹出坐标偏移时按新 live bbox 至多再悬停 1 次。
        for hover_attempt in range(2):
            live_bbox = _valid_positive_bbox(dl_item.get("bbox"))
            if live_bbox is None or not _card_center_within_viewport(live_bbox, snap):
                _emit_stage_diag("video_menu_open", path="more_hover_bad_bbox", attempt=hover_attempt)
                return False, snap
            hx = live_bbox[0] + live_bbox[2] // 2
            hy = live_bbox[1] + live_bbox[3] // 2
            self._move_mouse(hx, hy, not_submitted=False)
            time.sleep(0.25)
            snap = self._snapshot(not_submitted=False)
            check_auth_and_region_gates(snap, not_submitted=False)
            if _project_route(snap) != route or (abort_check is not None and not abort_check(snap)):
                return False, snap
            if self._has_video_download_resolution_menu(snap):
                _emit_stage_diag("video_menu_open", path="more_hover", rehover=hover_attempt)
                return True, snap
            dl_item = _find_unique_download_submenu_item(snap)
            if dl_item is None:
                break
        _emit_stage_diag("video_menu_open", path="more_hover_timeout")
        return False, snap

    def _try_fallback_stalled_hd_to_720p(
        self,
        *,
        attempt_id: str,
        editor: str,
        verified_prompt: str,
        pending: dict[str, Any],
        before: Mapping[str, tuple[int, int, int]],
        output_dir: pathlib.Path,
        editor_meta: dict[str, Any] | None,
    ) -> dict[str, Any] | None:
        """高清长时间无回传且无任何部分/新增文件时，在严格身份核验下仅一次免单兜底下载原生 720p。"""
        meta = self._load_attempt_meta(attempt_id)
        if not self._can_consider_hd_fallback(pending, meta, before, output_dir) or meta is None:
            return None
        project, asset = meta.get("project_id"), meta.get("verified_asset_id")
        verified_tile = meta.get("verified_tile_id")
        expected_tile = meta.get("expected_tile_id", meta.get("task_id"))
        task_id = meta.get("task_id")
        pre_cards = meta.get("pre_click_card_ids")
        duration = meta.get("duration_seconds", 8)
        video_mode = meta.get("video_mode")
        is_source_video_task = video_mode in ("edit", "extend")
        source_duration_ms = meta.get("source_duration_ms")
        valid_duration = (
            isinstance(duration, int) and not isinstance(duration, bool) and 1 <= duration <= 15
            if is_source_video_task
            else duration in (8, 15)
        )
        if (
            meta.get("submitted") is not True
            or meta.get("attempt_id", attempt_id) != attempt_id
            or meta.get("channel", "flow_video") != "flow_video"
            or meta.get("is_grid_tile") is False
            or not isinstance(project, str) or not project
            or not isinstance(asset, str) or not asset
            or editor != f"flow.google.com/project/{project}/edit/{asset}"
            or pending.get("editor") != editor
            or not isinstance(verified_tile, str) or not OPAQUE_ID_RE.fullmatch(verified_tile)
            or verified_tile in (meta.get("downloaded_tile_ids") or ())
            or task_id not in (expected_tile, verified_tile)
            or not isinstance(expected_tile, str) or not _GRID_TILE_ID.fullmatch(expected_tile) or not expected_tile.endswith("-1")
            or meta.get("pre_click_cards_observed") is not True
            or not isinstance(pre_cards, list)
            or any(
                not isinstance(cid, str) or not OPAQUE_ID_RE.fullmatch(cid)
                or cid.startswith(expected_tile[:-1]) or cid == verified_tile
                for cid in pre_cards
            )
            or not verified_prompt.strip()
            or not _video_receipt_matches(meta, verified_prompt)
            or not valid_duration
        ):
            return None
        if self._snapshot_browser_downloads() != before:
            return None

        snap = self._snapshot(not_submitted=False)
        check_auth_and_region_gates(snap, not_submitted=False)

        def _page_safe_for_fallback(page: Mapping[str, Any]) -> bool:
            if _project_route(page) != (project, asset):
                return False
            if not _editor_duration_matches(
                page,
                duration,
                allow_edit_duration=is_source_video_task,
                video_mode=video_mode,
                source_duration_ms=source_duration_ms,
            ) or not _editor_history_matches(page, verified_prompt):
                return False
            if any(_VIDEO_DOWNLOAD_ACTIVE_TEXT_RE.search(t) for t in page.get("texts", []) if isinstance(t, str)):
                return False
            for ctrl in page.get("controls", []):
                states = set(ctrl.get("states", []))
                if {"focused", "editable"} <= states:
                    return False
                if "multi line" in states and str(ctrl.get("text", "")).strip(" \n\t\ufffc\u200b"):
                    return False
            return True

        if not _page_safe_for_fallback(snap):
            return None

        def _valid_bal(val: Any) -> int | float | None:
            if isinstance(val, bool) or not isinstance(val, (int, float)):
                return None
            return val if math.isfinite(val) and val >= 0 else None

        fallback_bal = _valid_bal(_extract_observed_balance(snap))

        if not self._has_video_download_resolution_menu(snap):
            opened, snap = self._open_video_download_menu(
                snap,
                route=(project, asset),
                editor=editor,
                abort_check=lambda cur: _page_safe_for_fallback(cur) and self._snapshot_browser_downloads() == before,
                retry_direct_open=True,
            )
            if not opened or not _page_safe_for_fallback(snap) or self._snapshot_browser_downloads() != before:
                return None
            fresh_bal = _valid_bal(_extract_observed_balance(snap))
            if fresh_bal is not None:
                fallback_bal = fresh_bal

        obs_fallback_dur = snap.get("video_duration_seconds")
        effective_fallback_duration = (
            obs_fallback_dur
            if is_source_video_task and isinstance(obs_fallback_dur, int) and not isinstance(obs_fallback_dur, bool)
            else duration
        )
        choice, _ = _video_download_options(
            snap.get("controls", []),
            duration_seconds=effective_fallback_duration,
            native_720p_only=True,
            allow_edit_duration=is_source_video_task,
            video_mode=video_mode,
            source_duration_seconds=duration if is_source_video_task else None,
        )
        if not choice or choice.get("download_option") != "720p_original" or choice.get("download_pricing") != "native_original":
            return None
        if self._snapshot_browser_downloads() != before or self._video_stage_candidate(output_dir) is not None:
            return None

        started_at = self._pending_started_at(pending, meta)
        fallback_now = time.time()
        hd_attempt: dict[str, Any] = {
            "name": str(pending.get("name", "")),
            "download_option": pending.get("download_option"),
            "download_balance_before": pending.get("download_balance_before"),
            "started_at": started_at,
            "fallback_at": fallback_now,
            "fallback_balance_before": fallback_bal,
        }
        fallback_opt_record: dict[str, Any] = {
            "name": str(choice["name"]),
            "tier": "720p",
            "pricing": "native_original",
            "code": "720p_original",
        }
        original_pending = dict(pending)
        original_meta_snapshot = dict(meta)
        next_pending: dict[str, Any] = {
            "attempt_id": attempt_id,
            "editor": editor,
            "name": str(choice["name"]),
            "download_option": fallback_opt_record,
            "download_balance_before": pending.get("download_balance_before"),
            "started_at": fallback_now,
            "before": pending["before"],
            "capture_sha256": None,
            "fallback_from_hd": hd_attempt,
            "fallback_attempted": True,
        }
        fallback_policy: dict[str, Any] = {
            "duration_seconds": effective_fallback_duration,
            "download_option": "720p_original",
            "native_720p_only": True,
        }
        if is_source_video_task:
            fallback_policy["allow_edit_duration"] = True
            fallback_policy["video_mode"] = video_mode
            fallback_policy["source_duration_seconds"] = duration
        fallback_choice: dict[str, Any] = {
            **choice,
            "verified_editor": editor,
            "duration_seconds": effective_fallback_duration,
            "hd_download_policy": fallback_policy,
        }
        # 点击前先原子登记单次兜底标记并转移 pending，确保崩溃/重启后绝不重复点击 720p 或再次点击收费高清。
        meta["hd_fallback_attempted"] = True
        meta["hd_download_attempt"] = hd_attempt
        meta["hd_fallback_started_at"] = fallback_now
        self._save_attempt_meta(attempt_id, meta)
        if editor_meta is not None:
            editor_meta.update(meta)
        self._save_private_json(self._pending_video_path, next_pending)
        try:
            self._click_control(fallback_choice, not_submitted=False)
        except UiDriverError as err:
            if err.code == "MEDIA_UNAVAILABLE":
                # 桥接器明确未执行 doAction：安全还原原 pending 与兜底标记，不丢原单跟踪。
                self._save_private_json(self._pending_video_path, original_pending)
                self._save_attempt_meta(attempt_id, original_meta_snapshot)
                if editor_meta is not None:
                    editor_meta.clear()
                    editor_meta.update(original_meta_snapshot)
                return None
            raise
        return next_pending

    def _wait_for_browser_download(
        self,
        *,
        before: Mapping[str, tuple[int, int, int]],
        editor: str | None,
        allowed_exts: tuple[str, ...],
        timeout_s: float | None = None,
    ) -> pathlib.Path | None:
        wait_s = self._download_timeout_s if timeout_s is None else max(0.0, float(timeout_s))
        deadline = time.monotonic() + wait_s
        while time.monotonic() < deadline:
            time.sleep(0.25)
            after = self._snapshot_browser_downloads()
            if editor and any(name.endswith((".crdownload", ".part", ".tmp")) for name in after):
                continue
            # 只考察本次点击之后新增或重写的非临时文件
            changed: list[pathlib.Path] = []
            for fname, sig in after.items():
                if fname.startswith(".") or fname.endswith((".crdownload", ".part", ".tmp")):
                    continue
                if pathlib.Path(fname).suffix.lower() not in allowed_exts:
                    continue
                if fname not in before or before[fname] != sig:
                    changed.append(self._browser_downloads_dir / fname)
            if len(changed) > 1:
                raise UiDriverError("CONFLICT", state="unknown", not_submitted=False)
            if len(changed) == 1:
                cand = changed[0]
                s1 = cand.stat().st_size
                time.sleep(0.15)
                if cand.is_file():
                    s2 = cand.stat().st_size
                    if s1 > 0 and s1 == s2 and (not editor or self._snapshot_browser_downloads() == after):
                        return cand
        return None

    def _download_bound_card_to_output_dir(
        self,
        *,
        download_controls: list[Mapping[str, Any]],
        output_dir: pathlib.Path,
        attempt_id: str,
        channel: str,
        verified_prompt: str | None = None,
        editor_meta: dict[str, Any] | None = None,
        allow_pending_hd_return: bool = False,
    ) -> tuple[pathlib.Path, str]:
        """Trigger download strictly from the bound card's control and move the resulting file into `output_dir`."""
        (chosen,) = download_controls
        if "receipt_id" not in chosen and "verified_editor" not in chosen:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        editor = chosen.get("verified_editor") if channel == "flow_video" else None
        if channel == "flow_video":
            pending = self._pending_video_download(attempt_id, editor)
        else:
            # 音乐或其他通道绝不能在视频 pending_video_download 在途时争用共享下载目录或接走文件。
            self._ensure_no_foreign_pending_video_download(attempt_id)
            pending = None
        if editor:
            output_dir = self._video_raw_dir(attempt_id, output_dir)
            if pending:
                owner = self._load_attempt_meta(attempt_id)
                recovered = self._recover_moved_video(pending, owner, output_dir=output_dir, prompt=verified_prompt)
                if recovered:
                    if editor_meta is not None and owner is not None:
                        editor_meta.update(owner)
                    return recovered
            elif self._video_stage_candidate(output_dir):
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        output_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(output_dir, 0o700)
        before = self._snapshot_browser_downloads()
        freshly_clicked = False
        if pending:
            before = self._validate_pending_video_before(pending)
        else:
            if not editor and any(name.endswith((".crdownload", ".part", ".tmp")) for name in before):
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
            if editor:
                if chosen.get("resume") or any(name.endswith((".crdownload", ".part", ".tmp")) for name in before):
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
                raw_opt_name = str(chosen["name"])
                opt_low = raw_opt_name.strip().casefold()
                opt_code = chosen.get("download_option")
                opt_code = opt_code if isinstance(opt_code, str) and opt_code in VALID_VIDEO_DOWNLOAD_OPTIONS else None
                opt_pricing = chosen.get("download_pricing") if isinstance(chosen.get("download_pricing"), str) else None
                opt_record = {
                    "name": raw_opt_name,
                    "tier": "1080p" if opt_low.startswith("1080p") else ("720p" if opt_low.startswith("720p") else None),
                    "pricing": opt_pricing,
                    "code": opt_code,
                }
                if isinstance(chosen.get("hd_max_credits"), int) and not isinstance(chosen.get("hd_max_credits"), bool):
                    opt_record["hd_max_credits"] = chosen["hd_max_credits"]
                if isinstance(chosen.get("download_expected_credits"), int) and not isinstance(chosen.get("download_expected_credits"), bool):
                    opt_record["expected_credits"] = chosen["download_expected_credits"]
                raw_dl_bal = chosen.get("download_balance_before")
                dl_bal_before = (
                    raw_dl_bal
                    if isinstance(raw_dl_bal, (int, float))
                    and not isinstance(raw_dl_bal, bool)
                    and math.isfinite(raw_dl_bal)
                    and raw_dl_bal >= 0
                    else None
                )
                started_at = time.time()
                # 账号锁只涵盖单次调用。先原子登记未确认点击的共享目录归属，崩溃/异常绝不视为明确已点且绝不双击。
                pending = {
                    "attempt_id": attempt_id,
                    "editor": editor,
                    "name": raw_opt_name,
                    "download_option": opt_record,
                    "download_balance_before": dl_bal_before,
                    "started_at": started_at,
                    "before": before,
                    "capture_sha256": None,
                    "click_confirmed": False,
                }
                self._save_private_json(self._pending_video_path, pending)
            try:
                self._click_control(chosen, not_submitted=False)
            except UiDriverError as err:
                if editor and err.code == "MEDIA_UNAVAILABLE":
                    # 只有桥接器明确未调用 doAction 才能释放这次下载。
                    self._pending_video_path.unlink(missing_ok=True)
                elif editor and editor_meta is not None:
                    editor_meta["download_option"] = pending["download_option"]
                    editor_meta["download_option_code"] = pending["download_option"]["code"]
                    editor_meta["download_balance_before"] = pending["download_balance_before"]
                    editor_meta["download_started_at"] = pending["started_at"]
                    self._save_attempt_meta(attempt_id, editor_meta)
                raise
            if editor:
                freshly_clicked = True
                pending["click_confirmed"] = True
                self._save_private_json(self._pending_video_path, pending)
                if editor_meta is not None:
                    editor_meta["download_option"] = pending["download_option"]
                    editor_meta["download_option_code"] = pending["download_option"]["code"]
                    editor_meta["download_balance_before"] = pending["download_balance_before"]
                    editor_meta["download_started_at"] = pending["started_at"]
                    self._save_attempt_meta(attempt_id, editor_meta)

        allowed_exts = ("." + chosen["format"],) if "receipt_id" in chosen or channel == "flow_music" else (".mp4", ".webm")
        is_active_hd_wait = (
            channel == "flow_video"
            and bool(editor)
            and pending is not None
            and _is_pending_hd_download(pending)
            and pending.get("fallback_attempted") is not True
            and "fallback_from_hd" not in pending
        )
        wait_timeout_s = (
            min(
                self._download_timeout_s,
                self._HD_CLICK_SHORT_WAIT_S if freshly_clicked else self._HD_QUERY_ACTIVE_SHORT_WAIT_S,
            )
            if is_active_hd_wait
            else self._download_timeout_s
        )
        captured: pathlib.Path | None = None
        fallback_triggered = False
        already_past_hd_wait = (
            channel == "flow_video"
            and bool(editor)
            and bool(verified_prompt)
            and pending is not None
            and self._can_consider_hd_fallback(pending, self._load_attempt_meta(attempt_id), before, output_dir)
            and self._snapshot_browser_downloads() == before
        )
        if already_past_hd_wait and pending is not None and editor and verified_prompt:
            # 高清挂起已超过 5 分钟且下载目录与基线完全一致：跳过无意义空等，直接核验身份并尝试单次 720p 原片兜底。
            next_pending = self._try_fallback_stalled_hd_to_720p(
                attempt_id=attempt_id,
                editor=editor,
                verified_prompt=verified_prompt,
                pending=pending,
                before=before,
                output_dir=output_dir,
                editor_meta=editor_meta,
            )
            if next_pending is not None:
                pending = next_pending
                fallback_triggered = True
                captured = self._wait_for_browser_download(before=before, editor=editor, allowed_exts=allowed_exts)
            else:
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        else:
            captured = self._wait_for_browser_download(
                before=before, editor=editor, allowed_exts=allowed_exts, timeout_s=wait_timeout_s
            )

        if captured is None or not captured.is_file():
            if (
                allow_pending_hd_return
                and not fallback_triggered
                and is_active_hd_wait
                and pending is not None
                and captured is None
            ):
                after_wait = self._snapshot_browser_downloads()
                before_had_temps = any(name.endswith((".crdownload", ".part", ".tmp")) for name in before)
                has_active_temps = any(name.endswith((".crdownload", ".part", ".tmp")) for name in after_wait)
                owner_for_wait = editor_meta if editor_meta is not None else self._load_attempt_meta(attempt_id)
                if after_wait == before and self._can_return_hd_download_submitted(
                    pending,
                    owner_for_wait,
                    attempt_id=attempt_id,
                    output_dir=output_dir,
                    prompt=verified_prompt,
                    active_transfer=False,
                ):
                    raise self._PendingHdDownloadInProgress(pending)
                if (
                    has_active_temps
                    and not before_had_temps
                    and self._can_return_hd_download_submitted(
                        pending,
                        owner_for_wait,
                        attempt_id=attempt_id,
                        output_dir=output_dir,
                        prompt=verified_prompt,
                        active_transfer=True,
                    )
                ):
                    raise self._PendingHdDownloadInProgress(pending)
            if (
                not fallback_triggered
                and channel == "flow_video"
                and chosen.get("verified_editor")
                and verified_prompt
                and captured is None
                and not any(name.endswith((".crdownload", ".part", ".tmp")) for name in before)
                and self._snapshot_browser_downloads() == before
            ):
                if pending is not None and self._can_consider_hd_fallback(
                    pending, self._load_attempt_meta(attempt_id), before, output_dir
                ):
                    next_pending = self._try_fallback_stalled_hd_to_720p(
                        attempt_id=attempt_id,
                        editor=chosen["verified_editor"],
                        verified_prompt=verified_prompt,
                        pending=pending,
                        before=before,
                        output_dir=output_dir,
                        editor_meta=editor_meta,
                    )
                    if next_pending is not None:
                        pending = next_pending
                        fallback_triggered = True
                        captured = self._wait_for_browser_download(before=before, editor=editor, allowed_exts=allowed_exts)
                if captured is None and not fallback_triggered:
                    self._recover_stalled_video_download(
                        attempt_id, chosen["verified_editor"], verified_prompt, before, pending=pending,
                    )
            if captured is None or not captured.is_file():
                raise UiDriverError(
                    "MEDIA_UNAVAILABLE",
                    state="unknown" if editor else None,
                    not_submitted=False,
                )

        if editor:
            if not pending or not editor_meta:
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
            return self._stage_and_finish_editor_capture(
                captured=captured,
                pending=pending,
                editor_meta=editor_meta,
                output_dir=output_dir,
                attempt_id=attempt_id,
                channel=channel,
            )

        ext = captured.suffix.lower()
        content_type = _CONTENT_TYPE_BY_EXT.get((channel, ext))
        if content_type is None:
            raise UiDriverError("MEDIA_UNAVAILABLE", not_submitted=False)

        staged = output_dir / f"receipt_{attempt_id}{ext}"
        tmp_staged = output_dir / f".receipt_{attempt_id}{ext}.tmp"
        shutil.move(str(captured), str(tmp_staged))
        os.chmod(tmp_staged, 0o600)
        tmp_staged.replace(staged)
        self._record_pending_probe_stage(
            attempt_id=attempt_id,
            channel=channel,
            staged=staged,
            content_type=content_type,
        )

        try:
            if channel == "flow_video":
                verify_media_file(staged, "video", probe_timeout_s=self._probe_timeout_s)
            else:
                _verify_flow_music_audio(staged, probe_timeout_s=self._probe_timeout_s)
        except MediaProbeTimeoutError as exc:
            # ffprobe 有界超时不代表文件无效：不删已落盘文件，保留归属登记并返回 unknown 供同单只读恢复。
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False) from exc
        except MediaValidationError as exc:
            staged.unlink(missing_ok=True)
            self._clear_pending_probe_stage(attempt_id)
            raise UiDriverError("MEDIA_UNAVAILABLE", not_submitted=False) from exc

        return staged, content_type

    def _resolve_bound_card(
        self,
        snap: Mapping[str, Any],
        *,
        attempt_id: str,
        explicit_task_id: str | None,
        meta_record: dict[str, Any] | None,
        during_submit: bool = False,
    ) -> tuple[str | None, Mapping[str, Any] | None]:
        """Locate ONLY the receipt card bound to `attempt_id` (never falling back to latest unrelated card)."""
        cards = [c for c in snap.get("cards", []) if isinstance(c, Mapping) and isinstance(c.get("card_id"), str)]
        bound_id: str | None = explicit_task_id
        if not bound_id and meta_record is not None and isinstance(meta_record.get("task_id"), str):
            bound_id = meta_record["task_id"]

        if bound_id:
            for card in cards:
                if card["card_id"] == bound_id:
                    return bound_id, card
            return bound_id, None

        if meta_record is None:
            return None, None
        before = meta_record.get("pre_click_card_ids")
        if not isinstance(before, list) or not all(
            isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in before
        ):
            return None, None
        pre_ids = set(before)
        observed = meta_record.get("pre_click_cards_observed") is True
        expected = meta_record.get("expected_tile_id")
        # 前一镜可能在本次点击后才改名或出现。只按完整提示生成的唯一 ID 认领项目网格卡。
        if expected and meta_record.get("project_id") and any(c.get("is_grid_tile") for c in cards):
            prefix = expected[:-1]
            matches = [c for c in cards if c.get("is_grid_tile") and c["card_id"].startswith(prefix)]
            if (not observed or any(cid.startswith(prefix) for cid in pre_ids)
                    or len(matches) != 1 or matches[0]["card_id"] != expected):
                return None, None
            meta_record.update(is_grid_tile=True, task_id=expected)
            self._save_attempt_meta(attempt_id, meta_record)
            return expected, matches[0]
        # 旧快照缺少采集标记，只能证明当时可见同类 ID。
        prior_kinds = {_GRID_TILE_ID.fullmatch(cid) is not None for cid in pre_ids}
        new_cards = [
            card for card in cards
            if OPAQUE_ID_RE.fullmatch(card["card_id"]) and card["card_id"] not in pre_ids
            and (during_submit or not card.get("is_grid_tile"))
            and (observed or bool(card.get("is_grid_tile")) in prior_kinds)
        ]
        if not new_cards:
            return None, None
        # 只有在首次提交的点击后轮询中，才可凭唯一新增卡直接绑定。
        if not during_submit or len(new_cards) != 1:
            raw_prompt = meta_record.get("prompt_snippet")
            if not isinstance(raw_prompt, str) or not raw_prompt.strip():
                return None, None
            new_cards = [card for card in new_cards if _card_matches_prompt(card, raw_prompt)]
        if len(new_cards) != 1:
            return None, None
        card = new_cards[0]
        cid = card["card_id"]
        meta_record["is_grid_tile"] = bool(card.get("is_grid_tile"))
        meta_record["task_id"] = cid
        self._save_attempt_meta(attempt_id, meta_record)
        return cid, card

    # --- 原生 GTK 文件选择器驱动与官方可见媒体挂载 / 视频编辑器操作 --------------------------

    def _cleanup_attempt_input_files(self, req: UiSubmitRequest) -> None:
        """Remove temporary staged input files inside this attempt's controlled `inputs/` dir only."""
        controlled_inputs = (self._media_root / req.attempt_id / "inputs").resolve(strict=False)
        candidates: list[pathlib.Path] = [p for _, p in req.image_paths]
        if req.source_video_path is not None:
            candidates.append(req.source_video_path)
        for path in candidates:
            try:
                resolved = path.resolve(strict=False)
                resolved.relative_to(controlled_inputs)
            except ValueError:
                continue
            try:
                if resolved.is_file() and not resolved.is_symlink():
                    resolved.unlink(missing_ok=True)
            except OSError:
                continue
        try:
            if controlled_inputs.is_dir() and not any(controlled_inputs.iterdir()):
                controlled_inputs.rmdir()
        except OSError:
            pass

    def _cancel_open_file_dialog(
        self,
        *,
        not_submitted: bool = True,
        expected_x11_dialog_wid: int | None = None,
        expected_x11_pid: int | None = None,
        cancel_x11: bool = True,
    ) -> None:
        """Close our open native GTK file chooser (AT-SPI2 or owned verified X11) without touching unrelated windows."""
        atspi_found = False
        try:
            res = self._run_atspi("file_dialog_act", "cancel", not_submitted=not_submitted)
            atspi_found = bool(res.get("found"))
            if atspi_found and not res.get("do_action"):
                self._press_escape(not_submitted=not_submitted)
        except UiDriverError:
            atspi_found = False

        if atspi_found:
            deadline = time.monotonic() + 1.5
            while time.monotonic() < deadline:
                time.sleep(0.12)
                try:
                    chk = self._run_atspi("inspect_file_dialog", not_submitted=not_submitted)
                except UiDriverError:
                    return
                if not chk.get("found"):
                    return
                self._press_escape(not_submitted=not_submitted)
            return

        if not cancel_x11:
            return

        # AT-SPI2 未暴露弹窗时，仅当活动窗口严格匹配已确认归属的本浏览器 Open File 弹窗（或其瞬态告警框）才发 Escape。
        def _is_cancellable_x11_dialog() -> bool:
            cur_x11 = self._inspect_x11_file_dialog()
            if cur_x11.get("found"):
                if expected_x11_dialog_wid is not None and cur_x11.get("window_id") != expected_x11_dialog_wid:
                    return False
                if expected_x11_pid is not None and cur_x11.get("pid") != expected_x11_pid:
                    return False
                return True
            if expected_x11_dialog_wid is None or expected_x11_pid is None:
                return False
            active_wid = self._get_active_x11_window_id()
            if active_wid is None or active_wid == expected_x11_dialog_wid:
                return False
            props = self._read_x11_window_props(active_wid, _X11_XPROP_ACTIVE_FIELDS)
            return bool(
                props is not None
                and props.get("pid") == expected_x11_pid
                and props.get("transient_for") == expected_x11_dialog_wid
                and "_NET_WM_WINDOW_TYPE_DIALOG" in props.get("window_types", ())
            )

        if not _is_cancellable_x11_dialog():
            return
        deadline = time.monotonic() + 2.0
        while True:
            try:
                self._press_escape(not_submitted=not_submitted)
            except UiDriverError:
                return
            time.sleep(0.15)
            if not _is_cancellable_x11_dialog() or time.monotonic() >= deadline:
                return

    def _select_file_in_x11_dialog(self, x11_dlg: Mapping[str, Any], want_path: str) -> None:
        """Drive a strictly verified active Chromium GTK file-chooser X11 window with verbatim clipboard readback."""
        if (
            not isinstance(want_path, str)
            or not want_path.startswith("/")
            or any(ch in want_path for ch in ("\n", "\r", "\x00"))
            or _validate_single_canonical_local_file_path(pathlib.Path(want_path)) != want_path
        ):
            raise UiDriverError("INVALID_INPUT", not_submitted=True)
        dialog_wid = int(x11_dlg["window_id"])
        parent_wid = int(x11_dlg["parent_window_id"])
        browser_pid = int(x11_dlg["pid"])

        def _require_same_dialog() -> None:
            cur = self._inspect_x11_file_dialog()
            if (
                not cur.get("found")
                or cur.get("window_id") != dialog_wid
                or cur.get("parent_window_id") != parent_wid
                or cur.get("pid") != browser_pid
            ):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        clipboard_dirty = False
        try:
            verified = False
            for attempt in range(2):
                _require_same_dialog()
                # 实机 3 次连续选片已验证：GTK3 中 Ctrl+L 可稳定聚焦 Location 路径输入框。
                self._press_key("ctrl+l", not_submitted=True)
                time.sleep(0.25 if attempt == 0 else 0.35)
                _require_same_dialog()

                clipboard_dirty = True
                if not self._set_and_verify_clipboard(want_path, not_submitted=True):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                _require_same_dialog()
                # 不能插中间 BackSpace：清空瞬间 GTK3 会对同目录触发自动补全下拉层并抢占按键，导致后续 alt+o 被吞。
                self._press_keys(("ctrl+a", "ctrl+v"), not_submitted=True)
                time.sleep(0.25)

                # 先用每次唯一的随机哨兵覆盖剪贴板并回读确认，彻底防止沿用此前剪贴板里的同一串路径误通过。
                sentinel = f"__frame_x11_path_readback_{secrets.token_hex(16)}__"
                if not self._set_and_verify_clipboard(sentinel, not_submitted=True):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

                _require_same_dialog()
                self._press_keys(("ctrl+a", "ctrl+c"), not_submitted=True)
                readback: str | None = None
                poll_deadline = time.monotonic() + 0.6
                while True:
                    time.sleep(0.12)
                    readback = self._read_clipboard(not_submitted=True)
                    if readback is not None and readback != sentinel:
                        break
                    if time.monotonic() >= poll_deadline:
                        break
                if readback == want_path:
                    verified = True
                    break

            if not verified:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            # 逐字回读完全一致且活动窗口仍为同一已核实 Open File 窗口后，仅按一次 GTK 助记符 alt+o 确认（绝不自动补发按键）。
            _require_same_dialog()
            self._press_key("alt+o", not_submitted=True)

            close_deadline = time.monotonic() + 4.0
            while time.monotonic() < close_deadline:
                time.sleep(0.15)
                active_wid = self._get_active_x11_window_id()
                if active_wid is None or active_wid == dialog_wid:
                    continue
                if active_wid == parent_wid:
                    if not self._is_x11_window_mapped_dialog(dialog_wid):
                        return
                    continue
                other_props = self._read_x11_window_props(active_wid, _X11_XPROP_ACTIVE_FIELDS)
                if (
                    other_props is not None
                    and other_props.get("pid") == browser_pid
                    and "_NET_WM_WINDOW_TYPE_DIALOG" in other_props.get("window_types", ())
                ):
                    raise UiDriverError("INVALID_INPUT", not_submitted=True)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        except BaseException:
            self._cancel_open_file_dialog(
                not_submitted=True,
                expected_x11_dialog_wid=dialog_wid,
                expected_x11_pid=browser_pid,
            )
            raise
        finally:
            if clipboard_dirty:
                with contextlib.suppress(UiDriverError):
                    self._set_clipboard("", not_submitted=True)

    def _select_file_in_native_dialog(
        self,
        file_path: pathlib.Path,
        *,
        timeout_s: float = 8.0,
        owned_x11_dialog: Mapping[str, Any] | None = None,
    ) -> None:
        """Drive Linux GTK3/GTK4 file chooser via AT-SPI2 (primary) or strictly verified X11 fallback."""
        want_path = _validate_single_canonical_local_file_path(file_path)

        if owned_x11_dialog is not None:
            self._select_file_in_x11_dialog(owned_x11_dialog, want_path)
            return

        deadline = time.monotonic() + timeout_s
        dlg: dict[str, Any] | None = None
        x11_dlg: dict[str, Any] | None = None
        first = True
        while True:
            if not first:
                time.sleep(0.15)
            first = False
            info = self._run_atspi("inspect_file_dialog", not_submitted=True)
            if info.get("found"):
                dlg = info
                break
            x11_info = self._inspect_x11_file_dialog()
            if x11_info.get("found"):
                x11_dlg = x11_info
                break
            if time.monotonic() >= deadline:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        if x11_dlg is not None:
            self._select_file_in_x11_dialog(x11_dlg, want_path)
            return

        assert dlg is not None
        try:
            # GTK3 文件选择器默认可能隐藏位置栏，先按 Ctrl+L 显式呼出路径输入框。
            if not dlg.get("location_entries"):
                self._press_key("ctrl+l", not_submitted=True)
                loc_deadline = time.monotonic() + 2.0
                while time.monotonic() < loc_deadline:
                    time.sleep(0.12)
                    info = self._run_atspi("inspect_file_dialog", not_submitted=True)
                    if not info.get("found"):
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    if info.get("location_entries"):
                        dlg = info
                        break
            if not dlg.get("location_entries"):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            set_res = self._run_atspi("file_dialog_act", "set_path", want_path, not_submitted=True)
            if not set_res.get("found") or not set_res.get("has_entry"):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            readback = str(set_res.get("text") or "").strip()
            if readback != want_path:
                bbox = set_res.get("bbox")
                if _valid_bbox(bbox):
                    self._click_bbox(bbox, not_submitted=True)
                    time.sleep(0.08)
                self._press_key("ctrl+a", not_submitted=True)
                time.sleep(0.05)
                self._paste_text(want_path, not_submitted=True)
                time.sleep(0.12)
                verify_dlg = self._run_atspi("inspect_file_dialog", not_submitted=True)
                entries = [e for e in verify_dlg.get("location_entries", []) if isinstance(e, Mapping)]
                matched_entry = next(
                    (e for e in entries if str(e.get("text") or "").strip() == want_path),
                    None,
                )
                if matched_entry is None:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            confirm_res = self._run_atspi("file_dialog_act", "confirm", not_submitted=True)
            if not confirm_res.get("found"):
                return
            if not confirm_res.get("do_action"):
                c_bbox = confirm_res.get("bbox")
                if _valid_bbox(c_bbox):
                    self._click_bbox(c_bbox, not_submitted=True)
                else:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            close_deadline = time.monotonic() + 4.0
            while time.monotonic() < close_deadline:
                time.sleep(0.15)
                after = self._run_atspi("inspect_file_dialog", not_submitted=True)
                if not after.get("found"):
                    return
                if after.get("error_texts"):
                    raise UiDriverError("INVALID_INPUT", not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        except BaseException:
            self._cancel_open_file_dialog(not_submitted=True)
            raise

    def _trigger_upload_and_select_file(
        self,
        snap: dict[str, Any],
        trigger_ctrl: Mapping[str, Any],
        file_path: pathlib.Path,
        *,
        media_kind: str,
    ) -> dict[str, Any]:
        """Click official slot/upload trigger (1-step dialog OR 2-step menu->Upload) and pick verified local file."""
        if snap.get("file_dialogs") or self._inspect_x11_file_dialog(allow_any_title=True).get("found"):
            # 点击上传入口前若已有模态文件窗，绝不盲点，也绝不擅自关闭非本次打开的窗口。
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        pre_click_x11_wid = self._get_active_x11_window_id()
        self._click_control(trigger_ctrl, not_submitted=True)
        deadline = time.monotonic() + 4.0
        dialog_ready = False
        owned_x11_dlg: dict[str, Any] | None = None
        popover_clicked = False
        saw_menu = False
        first = True
        while True:
            if not first:
                time.sleep(0.15)
            first = False
            dlg_info = self._run_atspi("inspect_file_dialog", not_submitted=True)
            if dlg_info.get("found"):
                dialog_ready = True
                break
            x11_dlg = self._inspect_x11_file_dialog()
            if x11_dlg.get("found") and x11_dlg.get("window_id") != pre_click_x11_wid:
                owned_x11_dlg = x11_dlg
                dialog_ready = True
                break
            cur_snap = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(cur_snap, not_submitted=True)
            if cur_snap.get("file_dialogs"):
                recheck_atspi = self._run_atspi("inspect_file_dialog", not_submitted=True)
                if recheck_atspi.get("found"):
                    dialog_ready = True
                    break
                recheck_x11 = self._inspect_x11_file_dialog()
                if recheck_x11.get("found") and recheck_x11.get("window_id") != pre_click_x11_wid:
                    owned_x11_dlg = recheck_x11
                    dialog_ready = True
                    break
                # 出现了非受支持标题或非本次新开的模态文件窗：直接中止，不继续点击网页也不擅自关闭。
                break
            if any(isinstance(c, Mapping) and c.get("in_menu") for c in cur_snap.get("controls", [])):
                saw_menu = True
            if not popover_clicked:
                upload_action = _find_upload_popover_action(cur_snap, media_kind=media_kind)
                if upload_action is not None and upload_action.get("index") != trigger_ctrl.get("index"):
                    popover_clicked = True
                    pre_click_x11_wid = self._get_active_x11_window_id()
                    self._click_control(upload_action, not_submitted=True)
                    deadline = time.monotonic() + 4.0
                    continue
            if time.monotonic() >= deadline:
                break
        if not dialog_ready:
            # 仅对确认为本次点击之后新映射的本浏览器 Open File 弹窗执行取消清理，绝不误关既有或非目标窗口。
            late_x11 = self._inspect_x11_file_dialog()
            if late_x11.get("found") and late_x11.get("window_id") != pre_click_x11_wid:
                self._cancel_open_file_dialog(
                    not_submitted=True,
                    expected_x11_dialog_wid=int(late_x11["window_id"]),
                    expected_x11_pid=int(late_x11["pid"]),
                )
            elif not self._inspect_x11_file_dialog(allow_any_title=True).get("found"):
                self._cancel_open_file_dialog(not_submitted=True, cancel_x11=False)
                if popover_clicked or saw_menu:
                    self._press_escape(not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        self._select_file_in_native_dialog(file_path, owned_x11_dialog=owned_x11_dlg)
        return self._snapshot(not_submitted=True)

    def _ensure_image_composer_mode(
        self, snap: dict[str, Any], image_inputs: list[dict[str, str]]
    ) -> dict[str, Any]:
        """Select explicit Frames or Reference/Ingredients mode if the official page exposes a mode switcher."""
        want_mode = "reference" if all(item["role"] == "reference" for item in image_inputs) else "frames"
        mode_ctrl = _find_image_mode_control(snap, want_mode)
        if mode_ctrl is not None and not ({"checked", "selected", "pressed"} & set(mode_ctrl.get("states", ()))):
            self._click_control(mode_ctrl, not_submitted=True)
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                time.sleep(0.15)
                snap = self._snapshot(not_submitted=True)
                check_auth_and_region_gates(snap, not_submitted=True)
                refreshed = _find_image_mode_control(snap, want_mode)
                if refreshed is None or ({"checked", "selected", "pressed"} & set(refreshed.get("states", ()))):
                    break
        if not _has_image_mode_capability(snap, image_inputs):
            if snap.get("snapshot_mode") == "quote" and int(snap.get("skipped_grid_tiles") or 0) > 0:
                snap = self._snapshot_full(not_submitted=True, reason="missing_image_mode_capability")
                check_auth_and_region_gates(snap, not_submitted=True)
        if not _has_image_mode_capability(snap, image_inputs):
            err = UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if (
                want_mode == "frames"
                and _has_image_mode_capability(snap, [{"role": "reference", "sha256": "0" * 64}])
            ):
                err.capability_hint = CAPABILITY_HINT_FIRST_FRAME_UNAVAILABLE  # type: ignore[attr-defined]
                _emit_stage_diag("image_mode_capability", want=want_mode, hint=CAPABILITY_HINT_FIRST_FRAME_UNAVAILABLE)
            else:
                _emit_stage_diag("image_mode_capability", want=want_mode, hint="none")
            raise err
        return snap

    def _wait_for_picker_attach_confirmed(
        self,
        *,
        before_slots: Mapping[str, Any],
        evidence: Sequence[Mapping[str, Any]],
        img_path: pathlib.Path,
        initial_project_id: str | None,
        deadline: float,
        step_idx: int = 0,
    ) -> tuple[dict[str, Any], dict[str, Any], list[tuple[int, int, int, int]]]:
        """Wait after clicking `添加到提示` until popover closes, project is unchanged, and prompt-box chips grow by +1."""
        wait_start = time.monotonic()
        polls = 0
        while True:
            time.sleep(0.15)
            polls += 1
            snap = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(snap, not_submitted=True)
            if snap.get("file_dialogs"):
                _emit_stage_diag("picker_fail", reason="file_dialog_attach", step=step_idx, polls=polls)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            after_slots = _inspect_composer_media_slots(snap)
            if after_slots["upload_error"] is not None:
                _emit_stage_diag("picker_fail", reason="upload_error_attach", step=step_idx, polls=polls)
                raise UiDriverError(after_slots["upload_error"], not_submitted=True)
            picker_open = _is_reference_picker_open(snap, filename=img_path.name, stem=img_path.stem)
            cur_route = _project_route(snap)
            same_project = (
                (cur_route is None or cur_route[1] is None)
                and (initial_project_id is None or cur_route == (initial_project_id, None))
            )
            if not same_project:
                _emit_stage_diag("picker_fail", reason="project_drift_attach", step=step_idx, polls=polls)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if (
                not picker_open
                and not after_slots["uploading"]
                and not after_slots["first_frame_slots"]
                and not after_slots["last_frame_slots"]
                and after_slots["reference_slots"] == before_slots["reference_slots"]
            ):
                ok_cont, new_chip, updated_prior_bboxes = _match_prompt_box_chips_continuity(
                    after_slots["prompt_box_asset_chips"],
                    evidence,
                    entry_bbox=_find_prompt_box_entry_bbox(snap),
                    allow_extra_one=True,
                )
                if ok_cont and new_chip is not None:
                    _emit_stage_diag(
                        "picker_attach_confirmed",
                        mode="path_a",
                        step=step_idx,
                        chips=len(after_slots["prompt_box_asset_chips"]),
                        polls=polls,
                        elapsed_s=max(0.0, time.monotonic() - wait_start),
                    )
                    return snap, new_chip, updated_prior_bboxes
            if time.monotonic() >= deadline:
                _emit_stage_diag(
                    "picker_fail",
                    reason="attach_confirm_timeout",
                    step=step_idx,
                    picker_open=picker_open,
                    chips=len(after_slots["prompt_box_asset_chips"]),
                    polls=polls,
                    elapsed_s=max(0.0, time.monotonic() - wait_start),
                )
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _select_uploaded_reference_in_picker(
        self,
        target_row: Mapping[str, Any],
        *,
        before_slots: Mapping[str, Any],
        evidence: Sequence[Mapping[str, Any]],
        img_path: pathlib.Path,
        initial_project_id: str | None,
        total_deadline: float,
        select_window_s: float = FLOW_IMAGE_PICKER_SELECT_WINDOW_S,
        attach_window_s: float = FLOW_IMAGE_PICKER_ATTACH_WINDOW_S,
        step_idx: int = 0,
    ) -> tuple[dict[str, Any], dict[str, Any], list[tuple[int, int, int, int]]]:
        """Select the unique uploaded image row via live AT-SPI verification, handling both Flow picker paths safely.

        - Uses fresh live AT-SPI matching (exact filename+nonce+image type, same project, viewport bbox) instead of
          stale indices/bboxes from an earlier snapshot.
        - Path A (first selection / focus moved): row becomes uniquely `focused` (without requiring `selected`) with
          zero ambiguity on other picker rows and `添加到提示` becomes uniquely enabled -> live-verified click on
          `添加到提示`, then verify popover closed, same project, and strictly +1 prompt-box chip.
        - Path B (reopened picker with prior selection): clicking the exact row closes the popover directly and adds
          +1 prompt-box chip -> verify strictly without clicking `添加到提示`.
        - Safe single re-locate: ONLY when post-click snapshot proves the exact image row is uniquely ready,
          project/prior chips unchanged, and target row is STILL provably unselected (e.g. focus remained on an old
          video row), allow AT MOST 1 live-verified pointer click on its fresh in-viewport bbox. Ambiguity or unknown
          immediately stops without clicking.
        """
        proj_arg = initial_project_id or ""
        sel_res = self._run_atspi(
            "picker_select_image_row", proj_arg, img_path.name, img_path.stem, "action", not_submitted=True
        )
        if not sel_res.get("do_action"):
            if sel_res.get("action_attempted") is False and sel_res.get("reason") is None:
                live_bb = sel_res.get("bbox")
                if sel_res.get("in_viewport") is True and _valid_positive_bbox(live_bb) is not None:
                    self._click_bbox(live_bb, not_submitted=True)
                else:
                    _emit_stage_diag("picker_fail", reason="initial_select_no_viewport_bbox", step=step_idx)
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            else:
                _emit_stage_diag("picker_fail", reason="initial_select_rejected", step=step_idx)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        click_started_at = time.monotonic()
        post_click_deadline = min(click_started_at + select_window_s, total_deadline)
        relocated = False
        unselected_polls = 0
        polls = 0
        while True:
            time.sleep(0.15)
            polls += 1
            snap = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(snap, not_submitted=True)
            if snap.get("file_dialogs"):
                _emit_stage_diag("picker_fail", reason="file_dialog_select", step=step_idx, relocated=relocated, polls=polls)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            after_slots = _inspect_composer_media_slots(snap)
            if after_slots["upload_error"] is not None:
                _emit_stage_diag("picker_fail", reason="upload_error_select", step=step_idx, relocated=relocated, polls=polls)
                raise UiDriverError(after_slots["upload_error"], not_submitted=True)

            picker_open = _is_reference_picker_open(snap, filename=img_path.name, stem=img_path.stem)
            cur_route = _project_route(snap)
            same_project = (
                (cur_route is None or cur_route[1] is None)
                and (initial_project_id is None or cur_route == (initial_project_id, None))
            )
            if not same_project:
                _emit_stage_diag("picker_fail", reason="project_drift_select", step=step_idx, relocated=relocated, polls=polls)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            # 路径 B：点击精确 list item 后弹层已直接关闭且严格新增 1 枚提示框“素材”片 -> 绝不补点“添加到提示”。
            if (
                not picker_open
                and not after_slots["uploading"]
                and not after_slots["first_frame_slots"]
                and not after_slots["last_frame_slots"]
                and after_slots["reference_slots"] == before_slots["reference_slots"]
            ):
                ok_cont, new_chip, updated_prior_bboxes = _match_prompt_box_chips_continuity(
                    after_slots["prompt_box_asset_chips"],
                    evidence,
                    entry_bbox=_find_prompt_box_entry_bbox(snap),
                    allow_extra_one=True,
                )
                if ok_cont and new_chip is not None:
                    _emit_stage_diag(
                        "picker_attach_confirmed",
                        mode="path_b",
                        step=step_idx,
                        relocated=relocated,
                        chips=len(after_slots["prompt_box_asset_chips"]),
                        polls=polls,
                    )
                    return snap, new_chip, updated_prior_bboxes

            # 路径 A：弹层仍在且前序 chip 必须完整保持
            if picker_open:
                prior_ok, _, _ = _match_prompt_box_chips_continuity(
                    after_slots["prompt_box_asset_chips"],
                    evidence,
                    entry_bbox=_find_prompt_box_entry_bbox(snap),
                    allow_extra_one=False,
                )
                if not prior_ok or after_slots["first_frame_slots"] or after_slots["last_frame_slots"] or after_slots["reference_slots"] != before_slots["reference_slots"]:
                    _emit_stage_diag("picker_fail", reason="prior_chip_changed", step=step_idx, relocated=relocated, polls=polls)
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

                post_rows = _inspect_reference_picker_rows(snap, filename=img_path.name, stem=img_path.stem)
                total_matches = (
                    len(post_rows["ready_rows"])
                    + len(post_rows["uploading_rows"])
                    + len(post_rows["other_matching_rows"])
                )
                if total_matches > 1:
                    _emit_stage_diag("picker_fail", reason="duplicate_match_select", step=step_idx, relocated=relocated, polls=polls)
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if len(post_rows["ready_rows"]) == 1 and not post_rows["uploading_rows"] and not post_rows["other_matching_rows"]:
                    picked = post_rows["ready_rows"][0]
                    picked_states = set(picked.get("states", ()))
                    if {"focused", "selected"} & picked_states:
                        unselected_polls = 0
                        ambiguous_other = False
                        for other in post_rows["all_picker_list_items"]:
                            if other.get("index") == picked.get("index"):
                                continue
                            other_states = set(other.get("states", ()))
                            if "focused" in other_states:
                                ambiguous_other = True
                                break
                            if "selected" in other_states and (
                                "selectable" in other_states or _looks_like_media_picker_list_item(other)
                            ):
                                ambiguous_other = True
                                break
                        if not ambiguous_other:
                            add_btn = _find_picker_add_to_prompt_button(snap, require_enabled=True)
                            if add_btn is not None:
                                add_res = self._run_atspi(
                                    "picker_click_add_to_prompt", proj_arg, img_path.name, img_path.stem, not_submitted=True
                                )
                                if not add_res.get("do_action"):
                                    if add_res.get("reason") == "NOT_FOCUSED" and not relocated and time.monotonic() < total_deadline:
                                        unselected_polls = 2
                                    elif (
                                        add_res.get("action_attempted") is False
                                        and add_res.get("reason") is None
                                        and add_res.get("in_viewport") is True
                                        and _valid_positive_bbox(add_res.get("bbox")) is not None
                                    ):
                                        self._click_bbox(add_res["bbox"], not_submitted=True)
                                    else:
                                        _emit_stage_diag("picker_fail", reason="add_click_rejected", step=step_idx, relocated=relocated, polls=polls)
                                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                                if add_res.get("do_action") or (
                                    add_res.get("action_attempted") is False
                                    and add_res.get("reason") is None
                                    and add_res.get("in_viewport") is True
                                ):
                                    attach_deadline = min(time.monotonic() + attach_window_s, total_deadline)
                                    return self._wait_for_picker_attach_confirmed(
                                        before_slots=before_slots,
                                        evidence=evidence,
                                        img_path=img_path,
                                        initial_project_id=initial_project_id,
                                        deadline=attach_deadline,
                                        step_idx=step_idx,
                                    )
                    else:
                        # 仅当目标图片行明确就绪、项目与前序 chip 未变、且目标行仍证实未获 focused/selected（例如焦点停在旧视频行）时，允许至多一次安全重定位。
                        unselected_polls += 1
                        now_t = time.monotonic()
                        elapsed_since_click = now_t - click_started_at
                        can_relocate_now = (
                            not relocated
                            and not after_slots["uploading"]
                            and now_t < total_deadline
                            and (unselected_polls >= 2 or elapsed_since_click >= 1.0 or (post_click_deadline - now_t) < 0.3)
                        )
                        if can_relocate_now:
                            bbox_res = self._run_atspi(
                                "picker_select_image_row", proj_arg, img_path.name, img_path.stem, "bbox", not_submitted=True
                            )
                            live_bb = bbox_res.get("bbox")
                            if (
                                bbox_res.get("ready_for_bbox_click") is True
                                and bbox_res.get("in_viewport") is True
                                and _valid_positive_bbox(live_bb) is not None
                            ):
                                _emit_stage_diag("picker_relocate", reason="unselected_after_action", step=step_idx, polls=polls)
                                self._click_bbox(live_bb, not_submitted=True)
                                relocated = True
                                unselected_polls = 0
                                click_started_at = time.monotonic()
                                post_click_deadline = min(click_started_at + select_window_s, total_deadline)
                                continue
                            if bbox_res.get("reason") != "ALREADY_FOCUSED":
                                _emit_stage_diag("picker_fail", reason="relocate_verify_failed", step=step_idx, polls=polls)
                                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            if time.monotonic() >= post_click_deadline:
                _emit_stage_diag(
                    "picker_fail",
                    reason="select_window_timeout",
                    step=step_idx,
                    relocated=relocated,
                    picker_open=picker_open,
                    polls=polls,
                )
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _attach_and_verify_images(
        self,
        snap: dict[str, Any],
        *,
        image_inputs: list[dict[str, str]],
        image_paths: tuple[tuple[str, pathlib.Path], ...],
        upload_timeout_s: float = 45.0,
        total_timeout_s: float | None = None,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """Attach each verified image to its named Flow slot or verified reference picker chip."""
        if len(image_paths) != len(image_inputs):
            raise UiDriverError("INVALID_INPUT", not_submitted=True)
        for idx, (role, img_path) in enumerate(image_paths):
            if (
                role != image_inputs[idx]["role"]
                or not img_path.is_file()
                or img_path.is_symlink()
                or sha256_file(img_path) != image_inputs[idx]["sha256"]
            ):
                raise UiDriverError("INVALID_INPUT", not_submitted=True)

        snap = self._ensure_image_composer_mode(snap, image_inputs)
        if _has_non_empty_user_draft(snap):
            # 挂载图片前已有用户文本草稿，绝不覆盖或在其上追加素材。
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        initial_route = _project_route(snap)
        if initial_route is not None and initial_route[1] is not None:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        initial_project_id = initial_route[0] if initial_route is not None else None

        initial_slots = _inspect_composer_media_slots(snap)
        if (
            initial_slots["first_frame_attached"]
            or initial_slots["last_frame_attached"]
            or initial_slots["reference_items"]
            or initial_slots["prompt_box_asset_chips"]
            or initial_slots["uploading"]
            or _is_reference_picker_open(snap)
        ):
            # 严禁在已有遗留附件、脏素材片或未关闭弹层的页面上继续挂载，防止错图混入或覆盖用户原草稿。
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        loop_start = time.monotonic()
        if total_timeout_s is not None:
            effective_total_s = total_timeout_s
        else:
            # 真实慢快照（3.9~7s）下需为选图/重定位/确认挂片保留足够余量，且总预算封顶 220s（低于 TS 3 图 275s 读超时）。
            per_step_overhead = min(35.0, max(0.0, upload_timeout_s))
            effective_total_s = min((upload_timeout_s + per_step_overhead) * max(1, len(image_paths)), 220.0)
        total_deadline = loop_start + effective_total_s
        picker_select_window_s = (
            FLOW_IMAGE_PICKER_SELECT_WINDOW_S if upload_timeout_s >= 8.0 else max(0.6, upload_timeout_s)
        )
        picker_attach_window_s = (
            FLOW_IMAGE_PICKER_ATTACH_WINDOW_S if upload_timeout_s >= 8.0 else max(0.6, upload_timeout_s)
        )

        evidence: list[dict[str, Any]] = []
        for idx, (role, img_path) in enumerate(image_paths):
            if time.monotonic() >= total_deadline:
                _emit_stage_diag("picker_fail", reason="total_timeout_before_step", step=idx)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if idx > 0:
                # 挂载第 2/3 张前复核前序已挂槽位/素材片仍在同一提示框中且未被清掉。
                self._verify_attached_images_ready(snap, image_inputs[:idx], expected_evidence=evidence)

            before_slots = _inspect_composer_media_slots(snap)
            trigger = _find_image_slot_upload_trigger(snap, role)
            if trigger is None:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            snap = self._trigger_upload_and_select_file(snap, trigger, img_path, media_kind="image")

            # 逐槽等待上传结束并核验真实可见槽位占用 + 文件身份对应证据（上传超时与上传后选图确认窗口分开计，但同受总预算约束）。
            upload_deadline = min(time.monotonic() + upload_timeout_s, total_deadline)
            matched_slot: dict[str, Any] | None = None
            updated_prior_bboxes: list[tuple[int, int, int, int]] | None = None
            first = True
            while True:
                if not first:
                    time.sleep(0.2)
                    snap = self._snapshot(not_submitted=True)
                first = False
                check_auth_and_region_gates(snap, not_submitted=True)
                cur_route = _project_route(snap)
                same_project = (
                    (cur_route is None or cur_route[1] is None)
                    and (initial_project_id is None or cur_route == (initial_project_id, None))
                )
                if not same_project:
                    _emit_stage_diag("picker_fail", reason="project_drift_upload", step=idx)
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                after_slots = _inspect_composer_media_slots(snap)
                if after_slots["upload_error"] is not None:
                    raise UiDriverError(after_slots["upload_error"], not_submitted=True)
                if snap.get("file_dialogs"):
                    if time.monotonic() >= upload_deadline:
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    continue
                if role == "reference":
                    picker_rows = _inspect_reference_picker_rows(snap, filename=img_path.name, stem=img_path.stem)
                    total_picker_matches = (
                        len(picker_rows["uploading_rows"])
                        + len(picker_rows["ready_rows"])
                        + len(picker_rows["other_matching_rows"])
                    )
                    if total_picker_matches > 1:
                        # 存在多条同名匹配项时存在歧义，严格拒绝，绝不猜测。
                        _emit_stage_diag("picker_fail", reason="duplicate_match_upload", step=idx)
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    picker_open = _is_reference_picker_open(snap, filename=img_path.name, stem=img_path.stem)
                    if picker_open or total_picker_matches > 0:
                        if (
                            len(picker_rows["ready_rows"]) == 1
                            and not picker_rows["uploading_rows"]
                            and not picker_rows["other_matching_rows"]
                            and not after_slots["uploading"]
                        ):
                            prior_ok, _, _ = _match_prompt_box_chips_continuity(
                                after_slots["prompt_box_asset_chips"],
                                evidence,
                                entry_bbox=_find_prompt_box_entry_bbox(snap),
                                allow_extra_one=False,
                            )
                            if not prior_ok:
                                _emit_stage_diag("picker_fail", reason="prior_chip_lost_before_select", step=idx)
                                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                            if time.monotonic() >= total_deadline:
                                _emit_stage_diag("picker_fail", reason="total_timeout_before_select", step=idx)
                                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                            snap, matched_slot, updated_prior_bboxes = self._select_uploaded_reference_in_picker(
                                picker_rows["ready_rows"][0],
                                before_slots=before_slots,
                                evidence=evidence,
                                img_path=img_path,
                                initial_project_id=initial_project_id,
                                total_deadline=total_deadline,
                                select_window_s=picker_select_window_s,
                                attach_window_s=picker_attach_window_s,
                                step_idx=idx,
                            )
                            break
                        if time.monotonic() >= upload_deadline:
                            _emit_stage_diag("picker_fail", reason="upload_wait_timeout", step=idx, matches=total_picker_matches)
                            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                        continue
                if after_slots["uploading"]:
                    if time.monotonic() >= upload_deadline:
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    continue
                if role == "first_frame":
                    if (
                        len(after_slots["first_frame_slots"]) == 1
                        and len(before_slots["first_frame_slots"]) == 0
                        and after_slots["last_frame_slots"] == before_slots["last_frame_slots"]
                        and after_slots["reference_slots"] == before_slots["reference_slots"]
                        and not after_slots["prompt_box_asset_chips"]
                    ):
                        cand = after_slots["first_frame_slots"][0]
                        if _slot_file_identity_matches(
                            cand,
                            expected_role="first_frame",
                            expected_filename=img_path.name,
                            expected_stem=img_path.stem,
                        ):
                            matched_slot = cand
                elif role == "last_frame":
                    if (
                        len(after_slots["last_frame_slots"]) == 1
                        and len(before_slots["last_frame_slots"]) == 0
                        and after_slots["first_frame_slots"] == before_slots["first_frame_slots"]
                        and after_slots["reference_slots"] == before_slots["reference_slots"]
                        and not after_slots["prompt_box_asset_chips"]
                    ):
                        cand = after_slots["last_frame_slots"][0]
                        if _slot_file_identity_matches(
                            cand,
                            expected_role="last_frame",
                            expected_filename=img_path.name,
                            expected_stem=img_path.stem,
                        ):
                            matched_slot = cand
                elif role == "reference":
                    if (
                        not any(ev.get("slot_kind") == "prompt_box_asset_chip" for ev in evidence)
                        and not after_slots["prompt_box_asset_chips"]
                        and len(after_slots["reference_slots"]) == len(before_slots["reference_slots"]) + 1
                        and after_slots["first_frame_slots"] == before_slots["first_frame_slots"]
                        and after_slots["last_frame_slots"] == before_slots["last_frame_slots"]
                    ):
                        # 兼容旧版直接上屏的实名参考图槽位：逐个复核此前已挂槽位仍在，剩余唯一新增槽位必须精确匹配当前文件。
                        remaining = list(after_slots["reference_slots"])
                        prev_ok = True
                        for prev in evidence:
                            hit_idx = next(
                                (
                                    ri
                                    for ri, s in enumerate(remaining)
                                    if s["signature"] == prev["slot_signature"]
                                    and _slot_file_identity_matches(
                                        s,
                                        expected_role="reference",
                                        expected_filename=prev["filename"],
                                        expected_stem=prev["stem"],
                                    )
                                ),
                                None,
                            )
                            if hit_idx is None:
                                prev_ok = False
                                break
                            remaining.pop(hit_idx)
                        if prev_ok and len(remaining) == 1:
                            cand = remaining[0]
                            if _slot_file_identity_matches(
                                cand,
                                expected_role="reference",
                                expected_filename=img_path.name,
                                expected_stem=img_path.stem,
                            ):
                                matched_slot = cand
                if matched_slot is not None:
                    break
                if time.monotonic() >= upload_deadline:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            if updated_prior_bboxes is not None:
                for prev_ev, new_bbox in zip(evidence, updated_prior_bboxes):
                    prev_ev["bbox"] = new_bbox

            ev_record: dict[str, Any] = {
                "role": role,
                "sha256": image_inputs[idx]["sha256"],
                "filename": img_path.name,
                "stem": img_path.stem,
                "slot_kind": matched_slot.get("slot_kind", "named_remove_slot"),
                "slot_signature": matched_slot["signature"],
            }
            if matched_slot.get("slot_kind") == "prompt_box_asset_chip":
                ev_record["bbox"] = matched_slot["bbox"]
                ev_record["project_id"] = initial_project_id
                ev_record["picker_verified_filename"] = img_path.name
            evidence.append(ev_record)
        return snap, evidence

    def _verify_attached_images_ready(
        self,
        snap: Mapping[str, Any],
        image_inputs: list[dict[str, str]],
        *,
        expected_evidence: list[dict[str, Any]] | None = None,
    ) -> None:
        """Final pre-click verification of exact role exclusivity and per-slot file identity (never count-only)."""
        if snap.get("file_dialogs"):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        slots = _inspect_composer_media_slots(snap)
        if slots["uploading"]:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        if slots["upload_error"] is not None:
            raise UiDriverError(slots["upload_error"], not_submitted=True)

        roles = [item["role"] for item in image_inputs]
        first_slots = list(slots["first_frame_slots"])
        last_slots = list(slots["last_frame_slots"])
        ref_slots = list(slots["reference_slots"])
        prompt_box_chips = list(slots["prompt_box_asset_chips"])

        using_prompt_box_chips = bool(
            expected_evidence is not None
            and any(ev.get("slot_kind") == "prompt_box_asset_chip" for ev in expected_evidence)
        )
        if using_prompt_box_chips:
            # 仅限纯 reference 且必须持有本轮经精确文件名弹层核验的链路证据，绝不接受孤立无身份按钮。
            if (
                not all(r == "reference" for r in roles)
                or expected_evidence is None
                or len(expected_evidence) != len(image_inputs)
                or first_slots
                or last_slots
                or ref_slots
            ):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            check_pairs: list[tuple[str, str]] = []
            expected_project_id: str | None = None
            for idx, ev in enumerate(expected_evidence):
                if (
                    ev.get("slot_kind") != "prompt_box_asset_chip"
                    or ev.get("role") != "reference"
                    or ev.get("sha256") != image_inputs[idx]["sha256"]
                    or not isinstance(ev.get("filename"), str)
                    or not ev.get("filename")
                    or ev.get("picker_verified_filename") != ev.get("filename")
                ):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                ev_pid = ev.get("project_id")
                if ev_pid is not None:
                    if expected_project_id is None:
                        expected_project_id = str(ev_pid)
                    elif expected_project_id != str(ev_pid):
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if isinstance(ev.get("stem"), str) and ev.get("stem"):
                    check_pairs.append((ev["filename"], ev["stem"]))
            if _is_reference_picker_open(snap, check_filenames=check_pairs):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            cur_route = _project_route(snap)
            if cur_route is not None and cur_route[1] is not None:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if expected_project_id is not None and cur_route != (expected_project_id, None):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            ok_cont, _, _ = _match_prompt_box_chips_continuity(
                prompt_box_chips,
                expected_evidence,
                entry_bbox=_find_prompt_box_entry_bbox(snap),
                allow_extra_one=False,
            )
            if not ok_cont:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            return

        if prompt_box_chips:
            # 未持本轮弹层精确绑定证据时（或首尾帧/实名参考图模式），绝不把无文件名素材片视为已绑定或忽略。
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        if all(r == "reference" for r in roles):
            if first_slots or last_slots or len(ref_slots) != len(roles):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        elif roles == ["first_frame"]:
            if len(first_slots) != 1 or last_slots or ref_slots:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        elif len(roles) == 2 and set(roles) == {"first_frame", "last_frame"}:
            if len(first_slots) != 1 or len(last_slots) != 1 or ref_slots:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        else:
            raise UiDriverError("INVALID_INPUT", not_submitted=True)

        buckets: dict[str, list[dict[str, Any]]] = {
            "first_frame": first_slots,
            "last_frame": last_slots,
            "reference": ref_slots,
        }

        if expected_evidence is not None:
            if len(expected_evidence) != len(image_inputs):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            for idx, ev in enumerate(expected_evidence):
                if ev.get("role") != image_inputs[idx]["role"] or ev.get("sha256") != image_inputs[idx]["sha256"]:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                bucket = buckets[ev["role"]]
                hit_idx = next(
                    (
                        bi
                        for bi, slot in enumerate(bucket)
                        if slot["signature"] == ev.get("slot_signature")
                        and _slot_file_identity_matches(
                            slot,
                            expected_role=ev["role"],
                            expected_filename=ev.get("filename"),
                            expected_stem=ev.get("stem"),
                        )
                    ),
                    None,
                )
                if hit_idx is None:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                bucket.pop(hit_idx)
        else:
            for idx, item in enumerate(image_inputs):
                role = item["role"]
                sha8 = str(item.get("sha256") or "")[:8].lower()
                if len(sha8) != 8:
                    raise UiDriverError("INVALID_INPUT", not_submitted=True)
                bucket = buckets[role]
                hit_idx = next(
                    (
                        bi
                        for bi, slot in enumerate(bucket)
                        if _slot_file_identity_matches(
                            slot,
                            expected_role=role,
                            expected_sha8=sha8,
                        )
                    ),
                    None,
                )
                if hit_idx is None:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                bucket.pop(hit_idx)

        if any(buckets.values()):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _upload_source_video_and_prepare_editor(
        self,
        snap: dict[str, Any],
        *,
        req: UiSubmitRequest,
        video_mode: str,
        source_video_sha256: str,
        expected_tile_id: str | None = None,
        upload_timeout_s: float = 30.0,
    ) -> tuple[dict[str, Any], str, str, Mapping[str, Any], dict[str, Any], int | float | None, list[str]]:
        """Upload authorized source MP4, select uploaded clip into visible editor, choose edit/extend, verify quote."""
        src = req.source_video_path
        if src is None or not src.is_file() or src.is_symlink() or sha256_file(src) != source_video_sha256:
            raise UiDriverError("INVALID_INPUT", not_submitted=True)

        route = _project_route(snap)
        if route is None:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        project_id, cur_asset_id = route
        pre_upload_asset_ids: set[str] = {cur_asset_id} if cur_asset_id else set()
        if cur_asset_id is not None:
            snap = self._return_from_asset_detail_to_project_grid(snap, project_id=project_id, not_submitted=True)
            if _project_route(snap) != (project_id, None):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        snap = self._dismiss_flow_feature_tour_overlay(snap, not_submitted=True)
        snap = self._recover_native_video_project_mode(snap, not_submitted=True)
        snap = self._switch_new_agent_to_direct_video_mode(snap, not_submitted=True)
        if _is_global_flow_settings_open(snap):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        pre_upload_checked = _checked_pre_click_card_ids(snap, expected_tile_id, req.prompt)
        pre_upload_card_ids = {
            cid for cid in pre_upload_checked if isinstance(cid, str) and cid
        }
        pre_cards = [c for c in snap.get("cards", []) if isinstance(c, Mapping)]
        pre_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        pre_upload_had_same_source_name = any(
            _card_matches_uploaded_source(c, pre_controls, src.stem) for c in pre_cards
        )
        uploaded_card_ids: set[str] = set()
        upload_trigger = _find_video_upload_trigger(snap)
        if upload_trigger is None:
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        snap = self._trigger_upload_and_select_file(snap, upload_trigger, src, media_kind="video")

        # 等待源视频上传完成并按本次唯一文件名/精确绑定证据定位进入对应编辑页，绝不误点历史或无关片段。
        deadline = time.monotonic() + upload_timeout_s
        max_polls = max(3, int(upload_timeout_s / 0.25) + 2)
        source_asset_id: str | None = None
        clip_clicked = False
        mismatched_editor_polls = 0
        missing_title_editor_polls = 0
        polls = 0
        first = True
        while True:
            if not first:
                time.sleep(0.25)
                snap = self._snapshot(not_submitted=True)
            first = False
            polls += 1
            check_auth_and_region_gates(snap, not_submitted=True)
            upload_err = _classify_upload_error(
                [str(t) for t in snap.get("texts", []) if isinstance(t, str)],
                [c for c in snap.get("controls", []) if isinstance(c, Mapping)],
            )
            if upload_err is not None:
                raise UiDriverError(upload_err, not_submitted=True)
            bound, asset_id, bind_reason = _verify_editor_bound_to_source_video(
                snap,
                project_id=project_id,
                source_filename_stem=src.stem,
                excluded_asset_ids=pre_upload_asset_ids,
            )
            if bound and asset_id:
                # 若未点击本次新增卡片而是页面自动跳入编辑器，仅在项目上传前无同名旧卡且编辑器标题精确绑定本次源文件名时放行。
                if clip_clicked or not pre_upload_had_same_source_name:
                    source_asset_id = asset_id
                    break
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if bind_reason in ("wrong_title", "wrong_asset"):
                mismatched_editor_polls += 1
                if mismatched_editor_polls >= 2:
                    if clip_clicked and asset_id is not None:
                        with contextlib.suppress(UiDriverError):
                            self._return_from_asset_detail_to_project_grid(snap, project_id=project_id, not_submitted=True)
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            elif bind_reason == "missing_title":
                missing_title_editor_polls += 1
                if missing_title_editor_polls >= 12:
                    if clip_clicked and asset_id is not None:
                        with contextlib.suppress(UiDriverError):
                            self._return_from_asset_detail_to_project_grid(snap, project_id=project_id, not_submitted=True)
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            else:
                mismatched_editor_polls = 0
                missing_title_editor_polls = 0

            if not clip_clicked and bind_reason == "not_editor":
                clip_target, ambiguous = _inspect_uploaded_video_clip_targets(
                    snap,
                    pre_upload_card_ids=pre_upload_card_ids,
                    source_filename_stem=src.stem,
                )
                if ambiguous:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if clip_target is not None:
                    if isinstance(clip_target.get("card_id"), str) and clip_target["card_id"]:
                        uploaded_card_ids.add(clip_target["card_id"])
                    clip_clicked = True
                    if clip_target["kind"] == "card_bbox":
                        self._click_bbox(clip_target["bbox"], not_submitted=True)
                    else:
                        self._click_control(clip_target["control"], not_submitted=True)
                    continue
            if time.monotonic() >= deadline or polls >= max_polls:
                cur_route = _project_route(snap)
                if clip_clicked and cur_route is not None and cur_route[1] is not None:
                    with contextlib.suppress(UiDriverError):
                        self._return_from_asset_detail_to_project_grid(snap, project_id=project_id, not_submitted=True)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        assert source_asset_id is not None
        pre_click_grid_card_ids = sorted(
            cid for cid in (pre_upload_card_ids | uploaded_card_ids) if OPAQUE_ID_RE.fullmatch(cid)
        )
        if expected_tile_id and any(cid.startswith(expected_tile_id[:-1]) for cid in pre_click_grid_card_ids):
            raise UiDriverError("CONFLICT", not_submitted=True)

        def _assert_same_bound_editor(cur_snap: Mapping[str, Any]) -> None:
            still_bound, _, _ = _verify_editor_bound_to_source_video(
                cur_snap,
                project_id=project_id,
                source_filename_stem=src.stem,
                expected_asset_id=source_asset_id,
                excluded_asset_ids=pre_upload_asset_ids,
            )
            if not still_bound:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        # 确认并切入目标编辑动作：edit 对应「描述如何编辑此视频…」，extend 对应「添加片段」/「延伸」。
        try:
            if video_mode == "edit":
                editor_entry = _find_editor_prompt_entry(snap, video_mode="edit")
                if editor_entry is None:
                    edit_trigger = _find_editor_mode_trigger(snap, video_mode="edit")
                    if edit_trigger is None:
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    self._click_control(edit_trigger, not_submitted=True)
                    mode_deadline = time.monotonic() + 3.0
                    while time.monotonic() < mode_deadline:
                        time.sleep(0.15)
                        snap = self._snapshot(not_submitted=True)
                        editor_entry = _find_editor_prompt_entry(snap, video_mode="edit")
                        if editor_entry is not None:
                            break
                if editor_entry is None:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            else:
                # video_mode == "extend"：显式定位并点击「添加片段」/「延伸」入口，再核验延伸提示框出现。
                extend_trigger = _find_editor_mode_trigger(snap, video_mode="extend")
                if extend_trigger is None:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if not ({"checked", "selected", "pressed"} & set(extend_trigger.get("states", ()))):
                    self._click_control(extend_trigger, not_submitted=True)
                    mode_deadline = time.monotonic() + 3.0
                    while time.monotonic() < mode_deadline:
                        time.sleep(0.15)
                        snap = self._snapshot(not_submitted=True)
                        if _find_editor_prompt_entry(snap, video_mode="extend") is not None:
                            break
                if _find_editor_prompt_entry(snap, video_mode="extend") is None:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            # 在可见编辑器内复核活跃模型、参数与实时积分报价，防止未核价或涨价直接提交。
            controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
            settings_btn, is_popover_trigger = _find_settings_trigger_button(controls, official_flow_project=True)
            if _is_settings_popover_open(snap) or (is_popover_trigger and settings_btn is not None):
                editor_params = dict(req.parameters)
                if editor_params.get("durationSeconds") not in (8, 15):
                    editor_params.pop("durationSeconds", None)
                snap, verified_model_label, is_popover = self._ensure_settings_and_apply_parameters(
                    snap,
                    channel=req.channel,
                    model_id=req.model_id,
                    parameters=editor_params,
                    output_count=req.output_count,
                )
                try:
                    live_quote = extract_verifiable_quote(
                        snap,
                        channel=req.channel,
                        model_id=req.model_id,
                        verified_model_label=verified_model_label,
                    )
                finally:
                    if is_popover:
                        snap = self._close_settings_popover(snap, not_submitted=True)
            else:
                verified_model_label = verify_active_model_in_snapshot(snap, channel=req.channel, model_id=req.model_id)
                live_quote = extract_verifiable_quote(
                    snap,
                    channel=req.channel,
                    model_id=req.model_id,
                    verified_model_label=verified_model_label,
                )

            live_credits = live_quote["credits"]
            actual_outputs = (
                live_quote["observed_output_count"]
                if live_quote["observed_output_count"] is not None
                else req.output_count
            )
            if actual_outputs != req.output_count:
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
            if live_credits is None or req.max_credits is None:
                raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)
            if live_credits > req.max_credits:
                raise UiDriverError("PRICE_EXCEEDED", not_submitted=True)
            obs_before = live_quote["observed_balance"]
            if obs_before is None:
                obs_before, snap = self._read_balance_from_account_panel(snap, not_submitted=True)
            if obs_before is not None and obs_before < live_credits:
                raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)

            # 填入编辑/延伸指令并复核仍停留在同一源片段编辑器中（严格绑定编辑器提示框与本次源文件名，绝不命中标题「可编辑文本」或串片）。
            _assert_same_bound_editor(snap)

            def _resolve_editor_entry(cur_snap: Mapping[str, Any]) -> Mapping[str, Any]:
                entry = _find_editor_prompt_entry(cur_snap, video_mode=video_mode)
                if entry is None:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                return entry

            target_entry = _resolve_editor_entry(snap)
            if not _is_editable_entry_verified_blank(target_entry):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            snap = self._enter_prompt(snap, req.prompt, resolve_entry=_resolve_editor_entry)
            _assert_same_bound_editor(snap)
            gen_btn, snap = self._wait_for_generate_button(snap, timeout_s=FLOW_GENERATE_BUTTON_WAIT_S)
            self._verify_entered_prompt_matches(snap, req.prompt, resolve_entry=_resolve_editor_entry)
            _assert_same_bound_editor(snap)
            return snap, project_id, source_asset_id, gen_btn, live_quote, obs_before, pre_click_grid_card_ids
        except BaseException:
            # 编辑器内任意提交前失败：尽力关闭弹层并退出回项目网格，防止残留状态污染下一次任务。
            with contextlib.suppress(UiDriverError):
                cur = self._snapshot(not_submitted=True)
                if _is_settings_popover_open(cur):
                    cur = self._close_settings_popover(cur, not_submitted=True)
                if _project_route(cur) == (project_id, source_asset_id):
                    self._return_from_asset_detail_to_project_grid(cur, project_id=project_id, not_submitted=True)
            raise

    # --- FlowUiDriver 4-Method Contract -------------------------------------------------------

    def quote(self, req: UiQuoteRequest) -> UiQuoteResult:
        if req.channel not in CHANNEL_TO_UNIT or not (1 <= req.output_count <= 8) or not req.prompt.strip():
            raise UiDriverError("INVALID_INPUT", not_submitted=True)

        image_inputs: list[dict[str, str]] | None = None
        video_mode: str | None = None
        source_video_sha256: str | None = None
        if req.channel == "flow_video":
            try:
                image_inputs, video_mode, source_video_sha256 = normalize_flow_video_media_parameters(req.parameters)
            except ValueError as err:
                raise UiDriverError("INVALID_INPUT", not_submitted=True) from err
        elif any(k in req.parameters for k in ("imageInputs", "videoMode", "sourceVideoSha256")):
            raise UiDriverError("INVALID_INPUT", not_submitted=True)

        if req.channel == "flow_video" and video_mode is not None:
            raw_q_dur = req.parameters.get("durationSeconds")
            if isinstance(raw_q_dur, bool) or not isinstance(raw_q_dur, int) or raw_q_dur <= 0:
                raise UiDriverError("INVALID_INPUT", not_submitted=True)
            if raw_q_dur > 15:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        if "hdMaxCredits" in req.parameters:
            if req.channel != "flow_video":
                raise UiDriverError("INVALID_INPUT", not_submitted=True)
            req_duration = req.parameters.get("durationSeconds", 8)
            if _parse_hd_max_credits(
                req.parameters.get("hdMaxCredits"),
                duration_seconds=req_duration,
                allow_edit_duration=video_mode is not None,
            ) is None:
                raise UiDriverError("INVALID_INPUT", not_submitted=True)

        # 旧版无摘要的裸标记（hasFirstFrame/hasLastFrame/referenceImageCount）仍同步拦截，不接触浏览器。
        if image_inputs is None and (
            req.parameters.get("hasFirstFrame")
            or req.parameters.get("hasLastFrame")
            or req.parameters.get("referenceImageCount")
        ):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        with self._quote_snapshot_scope(enabled=(req.channel == "flow_video"), channel=req.channel):
            snap = self._navigate_to_channel(req.channel, preserve_if_same_origin=True, not_submitted=True)
            if req.channel == "flow_music" and _is_flow_music_official_side_chat_view(snap):
                return self._quote_flow_music_side_chat(req, snap)

            quote_params = dict(req.parameters)
            if req.channel == "flow_video" and (image_inputs is not None or video_mode is not None):
                if _is_global_flow_settings_open(snap):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                snap = self._dismiss_flow_feature_tour_overlay(snap, not_submitted=True)
                if _inspect_flow_feature_tour(snap)[0]:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                snap = self._recover_native_video_project_mode(snap, not_submitted=True)
                snap = self._switch_new_agent_to_direct_video_mode(snap, not_submitted=True)
                if image_inputs is not None:
                    snap = self._ensure_image_composer_mode(snap, image_inputs)
                elif video_mode is not None:
                    in_editor, _ = _is_verified_video_editor_view(snap)
                    if not in_editor and _find_video_upload_trigger(snap) is None:
                        if snap.get("snapshot_mode") == "quote" and int(snap.get("skipped_grid_tiles") or 0) > 0:
                            snap = self._snapshot_full(not_submitted=True, reason="missing_video_upload_trigger")
                            check_auth_and_region_gates(snap, not_submitted=True)
                            in_editor, _ = _is_verified_video_editor_view(snap)
                    if not in_editor and _find_video_upload_trigger(snap) is None:
                        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                    # 源视频 edit 时长如非 8/15s（如 10s），核价时按不低于原片的上界档位（<=8 取 8，9..15 取 15）取真实网页价，绝不低报。
                    raw_dur = quote_params.get("durationSeconds")
                    if isinstance(raw_dur, int) and not isinstance(raw_dur, bool) and raw_dur not in (8, 15):
                        quote_params["durationSeconds"] = 8 if raw_dur <= 8 else 15

            snap, verified_model_label, is_popover = self._ensure_settings_and_apply_parameters(
                snap,
                channel=req.channel,
                model_id=req.model_id,
                parameters=quote_params,
                output_count=req.output_count,
            )
            try:
                try:
                    parsed = extract_verifiable_quote(
                        snap,
                        channel=req.channel,
                        model_id=req.model_id,
                        verified_model_label=verified_model_label,
                    )
                except UiDriverError as quote_err:
                    if (
                        quote_err.code == "QUOTE_UNAVAILABLE"
                        and snap.get("snapshot_mode") == "quote"
                        and int(snap.get("skipped_grid_tiles") or 0) > 0
                    ):
                        full_snap = self._snapshot_full(not_submitted=True, reason="quote_unavailable")
                        parsed = extract_verifiable_quote(
                            full_snap,
                            channel=req.channel,
                            model_id=req.model_id,
                            verified_model_label=verified_model_label,
                        )
                        snap = full_snap
                    else:
                        raise
            finally:
                if is_popover:
                    snap = self._close_settings_popover(snap, not_submitted=True)

            actual_outputs = parsed["observed_output_count"] if parsed["observed_output_count"] is not None else req.output_count
            if not (1 <= actual_outputs <= 8):
                raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)
            if req.channel == "flow_video" and req.output_count == 1 and actual_outputs != req.output_count:
                # 生产侧车单笔仅下载并归档 1 件成片：新 x1 视频核价若页面无 x1 切换且固定产出 x2+，明确停止，绝不静默丢弃其余成品。
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

            obs_bal = parsed["observed_balance"]
            if obs_bal is None:
                obs_bal, snap = self._read_balance_from_account_panel(snap, not_submitted=True)
            if parsed["credits"] is None:
                if obs_bal is None or actual_outputs != 1:
                    raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)
                if obs_bal <= 0:
                    raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)
            elif obs_bal is not None and obs_bal < parsed["credits"]:
                raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)

            # 严格保持调用方核心参数键集合，仅回填真实 outputCount，确保 compute_input_digest 一致
            out_params = dict(req.parameters)
            out_params["outputCount"] = actual_outputs
            return UiQuoteResult(
                channel=req.channel,
                credits=parsed["credits"],
                unit=CHANNEL_TO_UNIT[req.channel],
                output_count=actual_outputs,
                parameters=out_params,
                observed_balance=obs_bal,
            )

    def submit(self, req: UiSubmitRequest) -> UiTaskResult:
        try:
            return self._submit_impl(req)
        finally:
            self._cleanup_attempt_input_files(req)

    def _submit_impl(self, req: UiSubmitRequest) -> UiTaskResult:
        existing_meta = self._load_attempt_meta(req.attempt_id)
        if existing_meta is not None and existing_meta.get("submitted"):
            # 防双扣硬约束：若同一 attempt_id 已执行过点击，绝不再次点击，直接转只读 query
            return self.query(
                UiQueryRequest(
                    attempt_id=req.attempt_id,
                    channel=req.channel,
                    unit=req.unit,
                    model_id=req.model_id,
                    parameters=req.parameters,
                    task_id=existing_meta.get("task_id"),
                    prompt=req.prompt,
                    output_dir=req.output_dir,
                    meta={},
                )
            )

        image_inputs: list[dict[str, str]] | None = None
        video_mode: str | None = None
        source_video_sha256: str | None = None
        if req.channel == "flow_video":
            try:
                image_inputs, video_mode, source_video_sha256 = normalize_flow_video_media_parameters(req.parameters)
            except ValueError as err:
                raise UiDriverError("INVALID_INPUT", not_submitted=True) from err
        elif any(k in req.parameters for k in ("imageInputs", "videoMode", "sourceVideoSha256")) or req.source_video_path is not None:
            raise UiDriverError("INVALID_INPUT", not_submitted=True)

        if "hdMaxCredits" in req.parameters:
            if req.channel != "flow_video":
                raise UiDriverError("INVALID_INPUT", not_submitted=True)
            submit_duration = req.parameters.get("durationSeconds", 8)
            if _parse_hd_max_credits(
                req.parameters.get("hdMaxCredits"),
                duration_seconds=submit_duration,
                allow_edit_duration=video_mode is not None,
            ) is None:
                raise UiDriverError("INVALID_INPUT", not_submitted=True)

        # 未带合法 imageInputs 摘要的旧式 image_paths 或裸标记，不接触浏览器直接拒绝。
        if image_inputs is None and (
            req.image_paths
            or req.parameters.get("hasFirstFrame")
            or req.parameters.get("hasLastFrame")
            or req.parameters.get("referenceImageCount")
        ):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        if image_inputs is not None:
            if req.source_video_path is not None or len(req.image_paths) != len(image_inputs):
                raise UiDriverError("INVALID_INPUT", not_submitted=True)
            for idx, (role, img_path) in enumerate(req.image_paths):
                if (
                    role != image_inputs[idx]["role"]
                    or not img_path.is_file()
                    or img_path.is_symlink()
                    or sha256_file(img_path) != image_inputs[idx]["sha256"]
                ):
                    raise UiDriverError("INVALID_INPUT", not_submitted=True)
        source_duration_ms: int | None = None
        if video_mode is not None:
            submit_duration = req.parameters.get("durationSeconds")
            if isinstance(submit_duration, bool) or not isinstance(submit_duration, int) or submit_duration <= 0:
                raise UiDriverError("INVALID_INPUT", not_submitted=True)
            if submit_duration > 15:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if (
                req.image_paths
                or req.source_video_path is None
                or not req.source_video_path.is_file()
                or req.source_video_path.is_symlink()
                or sha256_file(req.source_video_path) != source_video_sha256
            ):
                raise UiDriverError("INVALID_INPUT", not_submitted=True)
            try:
                src_facts = verify_media_file(req.source_video_path, "video", probe_timeout_s=self._probe_timeout_s)
            except MediaProbeTimeoutError as err:
                raise UiDriverError("INTERNAL_ERROR", not_submitted=True) from err
            except MediaValidationError as err:
                raise UiDriverError("INVALID_INPUT", not_submitted=True) from err
            src_dur_ms = src_facts.get("duration_ms")
            src_video_dur_ms = src_facts.get("video_duration_ms")
            has_ffprobe = shutil.which("ffprobe") is not None
            src_dur_valid = (
                isinstance(src_dur_ms, int) and not isinstance(src_dur_ms, bool) and 1 <= src_dur_ms <= MAX_SOURCE_VIDEO_DURATION_MS
            )
            src_video_valid = (
                isinstance(src_video_dur_ms, int)
                and not isinstance(src_video_dur_ms, bool)
                and 1 <= src_video_dur_ms <= MAX_SOURCE_VIDEO_DURATION_MS
            )
            canonical_src_ms = src_video_dur_ms if src_video_valid else (src_dur_ms if (not has_ffprobe and src_dur_valid) else None)
            if (
                src_facts.get("mime_type") != "video/mp4"
                or src_facts.get("sha256") != source_video_sha256
                or (src_dur_ms is not None and not src_dur_valid)
                or (src_video_dur_ms is not None and not src_video_valid)
                or (has_ffprobe and (not src_dur_valid or not src_video_valid))
            ):
                raise UiDriverError("INVALID_INPUT", not_submitted=True)
            if canonical_src_ms is not None:
                if submit_duration != source_video_request_duration_seconds(canonical_src_ms):
                    raise UiDriverError("INVALID_INPUT", not_submitted=True)
                source_duration_ms = canonical_src_ms
        elif req.source_video_path is not None:
            raise UiDriverError("INVALID_INPUT", not_submitted=True)

        pure_text_fast_path = (
            req.channel == "flow_video"
            and image_inputs is None
            and video_mode is None
            and source_video_sha256 is None
            and not req.image_paths
            and req.source_video_path is None
        )
        submit_started = time.perf_counter()
        submit_metrics: dict[str, Any] = {
            "fast_path": pure_text_fast_path,
            "setup_ms": None,
            "pre_click_ms": None,
            "post_bind_ms": None,
            "post_bind_polls": 0,
            "post_bind_extra_polls": 0,
            "bound": False,
            "flow_stage": None,
            "result_state": None,
        }
        # 先保持全量完成导航与完整旧卡冲突检查，再在纯文本早期设参阶段开启前台剪枝（不新加轮次、不盲清空草稿）。
        with self._quote_snapshot_scope(enabled=False, channel=req.channel, emit_summary=False) as submit_diag:
            try:
                res = self._submit_validated_browser_phase(
                    req=req,
                    image_inputs=image_inputs,
                    video_mode=video_mode,
                    source_video_sha256=source_video_sha256,
                    source_duration_ms=source_duration_ms,
                    pure_text_fast_path=pure_text_fast_path,
                    submit_started=submit_started,
                    submit_metrics=submit_metrics,
                )
                submit_metrics["result_state"] = res.state
                submit_metrics["bound"] = bool(res.task_id)
                submit_metrics["flow_stage"] = res.flow_video_stage
                return res
            finally:
                _emit_stage_diag(
                    "submit_summary",
                    channel=req.channel,
                    fast_path=submit_metrics["fast_path"],
                    quote_snaps=submit_diag["quote_snaps"],
                    full_snaps=submit_diag["full_snaps"],
                    fallbacks=submit_diag["fallbacks"],
                    skipped_tiles=submit_diag["skipped_tiles"],
                    walk_nodes=submit_diag["walk_nodes"],
                    setup_ms=submit_metrics["setup_ms"],
                    pre_click_ms=submit_metrics["pre_click_ms"],
                    post_bind_ms=submit_metrics["post_bind_ms"],
                    post_bind_polls=submit_metrics["post_bind_polls"],
                    post_bind_extra_polls=submit_metrics["post_bind_extra_polls"],
                    bound=submit_metrics["bound"],
                    flow_stage=submit_metrics["flow_stage"],
                    result_state=submit_metrics["result_state"],
                    duration_ms=int(round((time.perf_counter() - submit_started) * 1000.0)),
                )

    def _submit_validated_browser_phase(
        self,
        *,
        req: UiSubmitRequest,
        image_inputs: list[dict[str, str]] | None,
        video_mode: str | None,
        source_video_sha256: str | None,
        source_duration_ms: int | None,
        pure_text_fast_path: bool,
        submit_started: float,
        submit_metrics: dict[str, Any],
    ) -> UiTaskResult:
        snap = self._navigate_to_channel(
            req.channel,
            preserve_if_same_origin=True,
            not_submitted=True,
            attempt_id=req.attempt_id,
        )
        if req.channel == "flow_music" and _is_flow_music_official_side_chat_view(snap):
            return self._submit_flow_music_side_chat(req, snap)
        expected_tile_id = _video_tile_id(req.prompt) if req.channel == "flow_video" else None

        # --- 分支 A：授权源视频上传进入可见编辑器进行 edit / extend ---
        if req.channel == "flow_video" and video_mode is not None and source_video_sha256 is not None:
            snap, project_id, source_asset_id, gen_btn, live_quote, obs_before, pre_click_grid_card_ids = (
                self._upload_source_video_and_prepare_editor(
                    snap,
                    req=req,
                    video_mode=video_mode,
                    source_video_sha256=source_video_sha256,
                    expected_tile_id=expected_tile_id,
                )
            )
            live_credits = live_quote["credits"]
            recaptcha_unreachable = has_recaptcha_service_unreachable(snap)
            if recaptcha_unreachable:
                print("flow_submit_recaptcha_unreachable=1", file=sys.stderr, flush=True)
            editor_card_ids = _checked_pre_click_card_ids(snap, expected_tile_id, req.prompt)
            pre_click_card_ids = sorted(set(pre_click_grid_card_ids) | {cid for cid in editor_card_ids if OPAQUE_ID_RE.fullmatch(cid)})
            pre_click_texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]
            pre_click_history = [str(t) for t in snap.get("history_texts", []) if isinstance(t, str)]
            meta_record: dict[str, Any] = {
                "attempt_id": req.attempt_id,
                "channel": req.channel,
                "model_id": req.model_id,
                "output_count": req.output_count,
                "requested_format": None,
                "submitted": True,
                "clicked_at_ns": time.time_ns(),
                "credits_quoted": live_credits,
                "observed_balance_before": obs_before,
                "pre_click_card_ids": pre_click_card_ids,
                "pre_click_cards_observed": True,
                "pre_click_texts": pre_click_texts,
                "pre_click_history_texts": pre_click_history,
                "recaptcha_service_unreachable": recaptcha_unreachable,
                "prompt_snippet": req.prompt.strip()[:_PROMPT_SNIPPET_LENGTH],
                "task_id": None,
                "staged_media_path": None,
                "content_type": None,
                "duration_seconds": req.parameters.get("durationSeconds", 8),
                "expected_tile_id": expected_tile_id,
                "project_id": project_id,
                "video_mode": video_mode,
                "source_video_sha256": source_video_sha256,
                "source_asset_id": source_asset_id,
                **({"source_duration_ms": source_duration_ms} if source_duration_ms is not None else {}),
                "hd_max_credits": (
                    _parse_hd_max_credits(
                        req.parameters.get("hdMaxCredits"),
                        duration_seconds=req.parameters.get("durationSeconds", 8),
                        allow_edit_duration=True,
                    )
                    if "hdMaxCredits" in req.parameters
                    else None
                ),
            }
            check_auth_and_region_gates(snap, not_submitted=True)
            self._save_attempt_meta(req.attempt_id, meta_record)
            self._click_control(gen_btn, not_submitted=False, submitting=True)

            bound_id: str | None = None
            target_card: Mapping[str, Any] | None = None
            post_snap: dict[str, Any] | None = None
            observed_page_fail: str | None = None
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                time.sleep(0.3)
                post_snap = self._snapshot(not_submitted=False)
                post_route = _project_route(post_snap)
                if post_route and post_route[0] == project_id and post_route[1] and post_route[1] != source_asset_id:
                    # 编辑器生成新产物并切入新片段 ID（严格排除源视频 source_asset_id），直接绑定用于后续只读取片。
                    if _editor_history_matches(post_snap, req.prompt):
                        bound_id = expected_tile_id
                        meta_record["verified_asset_id"] = post_route[1]
                        meta_record["verified_tile_id"] = expected_tile_id
                        meta_record["task_id"] = expected_tile_id
                        meta_record["is_grid_tile"] = True
                        self._save_attempt_meta(req.attempt_id, meta_record)
                        break
                if post_route == (project_id, None):
                    bound_id, target_card = self._resolve_bound_card(
                        post_snap,
                        attempt_id=req.attempt_id,
                        explicit_task_id=None,
                        meta_record=meta_record,
                        during_submit=True,
                    )
                    if bound_id is not None:
                        break
                page_fail = _detect_post_click_page_failure(post_snap, meta_record)
                if page_fail is not None:
                    observed_page_fail = page_fail
                    break

            if post_snap is None:
                return UiTaskResult(
                    state="unknown",
                    credits_quoted=live_credits,
                    observed_balance_before=obs_before,
                    code="BROWSER_UNAVAILABLE",
                    not_submitted=False,
                )
            obs_after = _extract_observed_balance(post_snap)
            if observed_page_fail is not None and target_card is None:
                if obs_after is None:
                    obs_after, post_snap = self._read_balance_from_account_panel(post_snap, not_submitted=False)
                meta_record["submit_page_failure_code"] = observed_page_fail
                if obs_after is not None:
                    meta_record["observed_balance_after"] = obs_after
                self._save_attempt_meta(req.attempt_id, meta_record)
                return UiTaskResult(
                    state="failed",
                    task_id=bound_id,
                    credits_quoted=live_credits,
                    observed_balance_before=obs_before,
                    observed_balance_after=obs_after,
                    code=observed_page_fail,
                    not_submitted=False,
                )
            return UiTaskResult(
                state="submitted",
                task_id=bound_id,
                credits_quoted=live_credits,
                observed_balance_before=obs_before,
                observed_balance_after=obs_after,
                not_submitted=False,
            )

        # --- 分支 B：纯文本 / 带实名槽位图片（1-3 参考图或首帧/首尾帧）视频 & 音乐 ---
        if expected_tile_id and _project_route(snap):
            _checked_pre_click_card_ids(snap, expected_tile_id, req.prompt)
        if pure_text_fast_path:
            self._quote_skip_grid_tiles = True

        attached_image_evidence: list[dict[str, Any]] = []
        if req.channel == "flow_video" and image_inputs is not None:
            if _is_global_flow_settings_open(snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            snap = self._dismiss_flow_feature_tour_overlay(snap, not_submitted=True)
            if _inspect_flow_feature_tour(snap)[0]:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            snap = self._recover_native_video_project_mode(snap, not_submitted=True)
            snap = self._switch_new_agent_to_direct_video_mode(snap, not_submitted=True)
            snap, attached_image_evidence = self._attach_and_verify_images(
                snap,
                image_inputs=image_inputs,
                image_paths=req.image_paths,
            )

        snap, verified_model_label, is_popover = self._ensure_settings_and_apply_parameters(
            snap,
            channel=req.channel,
            model_id=req.model_id,
            parameters=req.parameters,
            output_count=req.output_count,
        )
        music_title = None
        if req.channel == "flow_music" and req.max_credits is None:
            prompt_entry = self._find_prompt_entry(snap)
            if not _is_editable_entry_verified_blank(prompt_entry) or _has_non_empty_user_draft(snap):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            music_title = "Frame " + os.urandom(8).hex()
            snap = self._name_music_take(snap, music_title)
        enter_kwargs = {"allow_music_title": music_title} if music_title else {}
        if is_popover:
            try:
                try:
                    live_quote = extract_verifiable_quote(
                        snap,
                        channel=req.channel,
                        model_id=req.model_id,
                        verified_model_label=verified_model_label,
                    )
                except UiDriverError as quote_err:
                    if (
                        quote_err.code == "QUOTE_UNAVAILABLE"
                        and snap.get("snapshot_mode") == "quote"
                        and int(snap.get("skipped_grid_tiles") or 0) > 0
                    ):
                        full_snap = self._snapshot_full(not_submitted=True, reason="quote_unavailable")
                        live_quote = extract_verifiable_quote(
                            full_snap,
                            channel=req.channel,
                            model_id=req.model_id,
                            verified_model_label=verified_model_label,
                        )
                        snap = full_snap
                    else:
                        raise
            finally:
                snap = self._close_settings_popover(snap, not_submitted=True)
            live_credits = live_quote["credits"]
            actual_outputs = (
                live_quote["observed_output_count"]
                if live_quote["observed_output_count"] is not None
                else req.output_count
            )
            if actual_outputs != req.output_count:
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
            if (live_credits is None) != (req.max_credits is None):
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
            if live_credits is not None and live_credits > req.max_credits:
                raise UiDriverError("PRICE_EXCEEDED", not_submitted=True)
            obs_before = live_quote["observed_balance"]
            if obs_before is None:
                obs_before, snap = self._read_balance_from_account_panel(snap, not_submitted=True)
            if live_credits is not None and obs_before is not None and obs_before < live_credits:
                raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)
            if req.channel == "flow_video":
                if image_inputs is not None:
                    self._verify_attached_images_ready(snap, image_inputs, expected_evidence=attached_image_evidence)
                elif _inspect_composer_media_slots(snap)["prompt_box_asset_chips"]:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            submit_metrics["setup_ms"] = int(round((time.perf_counter() - submit_started) * 1000.0))
            snap = self._enter_prompt(snap, req.prompt, **enter_kwargs)
            self._quote_skip_grid_tiles = False
        else:
            if req.channel == "flow_video":
                if image_inputs is not None:
                    self._verify_attached_images_ready(snap, image_inputs, expected_evidence=attached_image_evidence)
                elif _inspect_composer_media_slots(snap)["prompt_box_asset_chips"]:
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            submit_metrics["setup_ms"] = int(round((time.perf_counter() - submit_started) * 1000.0))
            snap = self._enter_prompt(snap, req.prompt, **enter_kwargs)
            self._quote_skip_grid_tiles = False
            live_quote = extract_verifiable_quote(
                snap,
                channel=req.channel,
                model_id=req.model_id,
                verified_model_label=verified_model_label,
            )
            live_credits = live_quote["credits"]
            obs_before = live_quote["observed_balance"]
            actual_outputs = (
                live_quote["observed_output_count"]
                if live_quote["observed_output_count"] is not None
                else req.output_count
            )
            if actual_outputs != req.output_count:
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
            if (live_credits is None) != (req.max_credits is None):
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
            if live_credits is not None and live_credits > req.max_credits:
                raise UiDriverError("PRICE_EXCEEDED", not_submitted=True)
            if obs_before is None:
                obs_before, snap = self._read_balance_from_account_panel(snap, not_submitted=True)
            if live_credits is not None and obs_before is not None and obs_before < live_credits:
                raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)

        # 点击前基线强制为完整快照（含全部历史卡片与提示框控件索引），严禁沿用任何轻量快照。
        if snap.get("snapshot_mode") == "quote":
            snap = self._snapshot_full(not_submitted=True, reason="pre_click_baseline")
        pre_click_started = time.perf_counter()

        # 点击生成前最终复核已挂图片槽位与文件对应证据，防止切换设置或填词导致附件丢失/替换/混入。
        if req.channel == "flow_video" and image_inputs is not None:
            self._verify_attached_images_ready(snap, image_inputs, expected_evidence=attached_image_evidence)

        gen_btn, snap = self._wait_for_generate_button(snap, timeout_s=FLOW_GENERATE_BUTTON_WAIT_S)
        self._verify_entered_prompt_matches(snap, req.prompt)
        if req.channel == "flow_video":
            self._verify_settings_trigger_summary_matches(
                snap,
                parameters=req.parameters,
                output_count=req.output_count,
            )
            if image_inputs is not None:
                self._verify_attached_images_ready(snap, image_inputs, expected_evidence=attached_image_evidence)
            elif _inspect_composer_media_slots(snap)["prompt_box_asset_chips"]:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        if req.channel == "flow_music":
            # 报价模式变化也需重新确认。未标价只允许会员单次提交且必须能对账。
            button_credits = _music_generation_credits(gen_btn)
            if button_credits is None:
                if req.max_credits is not None or req.output_count != 1 or not _unpriced_music_button(snap, gen_btn):
                    raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)
                if obs_before is None or obs_before <= 0:
                    raise UiDriverError("INSUFFICIENT_CREDITS", not_submitted=True)
            elif req.max_credits is None:
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
            elif button_credits > req.max_credits:
                raise UiDriverError("PRICE_EXCEEDED", not_submitted=True)
            if button_credits != live_credits:
                raise UiDriverError("QUOTE_MISMATCH", not_submitted=True)
        if music_title:
            page = self._music_page(snap)
            if (not page or not any(c.get("role") == "entry" and c.get("text") == music_title for c in snap["controls"])
                    or not any(c.get("name") == "Sound description" and c.get("text", "").strip() == req.prompt.strip()
                               for c in snap["controls"])):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            gen_btn = {**gen_btn, "verified_editor": page}
        recaptcha_unreachable = has_recaptcha_service_unreachable(snap)
        if recaptcha_unreachable:
            print("flow_submit_recaptcha_unreachable=1", file=sys.stderr, flush=True)

        pre_click_card_ids = _checked_pre_click_card_ids(snap, expected_tile_id, req.prompt)
        # 仅存本机 ui_attempts 用于点击后新增告警文本差分，绝不经 UDS 回传网页原文
        pre_click_texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]

        meta_record: dict[str, Any] = {
            "attempt_id": req.attempt_id,
            "channel": req.channel,
            "model_id": req.model_id,
            "output_count": req.output_count,
            "requested_format": req.parameters.get("format") if req.channel == "flow_music" else None,
            "submitted": True,
            "clicked_at_ns": time.time_ns(),
            "credits_quoted": live_credits,
            "observed_balance_before": obs_before,
            "pre_click_card_ids": pre_click_card_ids,
            "pre_click_cards_observed": True,
            "pre_click_texts": pre_click_texts,
            "recaptcha_service_unreachable": recaptcha_unreachable,
            "prompt_snippet": req.prompt.strip()[:_PROMPT_SNIPPET_LENGTH],
            "task_id": None,
            "staged_media_path": None,
            "content_type": None,
        }
        if req.channel == "flow_video":
            meta_record["duration_seconds"] = req.parameters.get("durationSeconds", 8)
            meta_record["expected_tile_id"] = expected_tile_id
            if attached_image_evidence:
                meta_record["attached_images"] = [
                    {
                        "role": ev["role"],
                        "sha256": ev["sha256"],
                        "filename": ev["filename"],
                    }
                    for ev in attached_image_evidence
                ]
            if "hdMaxCredits" in req.parameters:
                parsed_hd = _parse_hd_max_credits(
                    req.parameters.get("hdMaxCredits"),
                    duration_seconds=meta_record["duration_seconds"],
                )
                if parsed_hd is None:
                    raise UiDriverError("INVALID_INPUT", not_submitted=True)
                meta_record["hd_max_credits"] = parsed_hd
            else:
                meta_record["hd_max_credits"] = None
        if music_title:
            meta_record["music_title"] = music_title
            meta_record["music_page"] = self._music_page(snap)
        project = _project_route(snap)
        if project and project[1] is None:
            meta_record["project_id"] = project[0]
        check_auth_and_region_gates(snap, not_submitted=True)
        submit_metrics["pre_click_ms"] = int(round((time.perf_counter() - pre_click_started) * 1000.0))
        # 点击前先持久化尝试状态：一旦发出点击，任何异常都绝不再返回 not_submitted=True
        self._save_attempt_meta(req.attempt_id, meta_record)
        self._click_control(gen_btn, not_submitted=False, submitting=True)

        bound_id: str | None = None
        target_card: Mapping[str, Any] | None = None
        post_snap: dict[str, Any] | None = None
        observed_page_fail: str | None = None
        post_wall_started = time.perf_counter()
        post_started = time.monotonic()
        base_deadline = post_started + FLOW_SUBMIT_POST_BIND_WAIT_S
        max_deadline = post_started + FLOW_SUBMIT_SLOW_BIND_MAX_WAIT_S
        post_polls = 0
        extra_polls = 0
        last_snap_elapsed = 0.0
        ambiguous_observed = False
        project_drift_observed = False
        now = post_started
        while True:
            if post_polls > 0 and now >= base_deadline:
                can_extra_poll = (
                    req.channel == "flow_video"
                    and post_polls == 1
                    and extra_polls < FLOW_SUBMIT_SLOW_BIND_MAX_EXTRA_POLLS
                    and last_snap_elapsed >= FLOW_SUBMIT_SLOW_BIND_MIN_SNAP_S
                    and not ambiguous_observed
                    and not project_drift_observed
                    and now < max_deadline
                )
                if not can_extra_poll:
                    break
                extra_polls += 1
            time.sleep(0.3)
            # 仅统计 _snapshot 本身的真实单调耗时，排除 sleep、进程调度与上一轮处理时间。
            snap_started = time.monotonic()
            post_snap = self._snapshot(not_submitted=False)
            now = time.monotonic()
            last_snap_elapsed = max(0.0, now - snap_started)
            post_polls += 1
            if req.channel == "flow_video":
                post_project = _project_route(post_snap)
                if meta_record.get("project_id") and post_project != (meta_record["project_id"], None):
                    project_drift_observed = True
                    continue
                if post_project and not meta_record.get("project_id"):
                    meta_record["project_id"] = post_project[0]
                    self._save_attempt_meta(req.attempt_id, meta_record)
            bound_id, target_card = self._resolve_bound_card(
                post_snap,
                attempt_id=req.attempt_id,
                explicit_task_id=None,
                meta_record=meta_record,
                during_submit=True,
            )
            if bound_id is not None:
                break
            page_fail = _detect_post_click_page_failure(post_snap, meta_record)
            if page_fail is not None:
                observed_page_fail = page_fail
                break
            if _has_post_click_bind_ambiguity(post_snap, meta_record):
                ambiguous_observed = True
                break
        submit_metrics["post_bind_polls"] = post_polls
        submit_metrics["post_bind_extra_polls"] = extra_polls
        submit_metrics["post_bind_ms"] = int(round((time.perf_counter() - post_wall_started) * 1000.0))

        if post_snap is None:
            return UiTaskResult(
                state="unknown",
                credits_quoted=live_credits,
                observed_balance_before=obs_before,
                code="BROWSER_UNAVAILABLE",
                not_submitted=False,
            )

        obs_after = _extract_observed_balance(post_snap)
        if target_card is None:
            if observed_page_fail is not None:
                if obs_after is None:
                    obs_after, post_snap = self._read_balance_from_account_panel(post_snap, not_submitted=False)
                meta_record["submit_page_failure_code"] = observed_page_fail
                if obs_after is not None:
                    meta_record["observed_balance_after"] = obs_after
                self._save_attempt_meta(req.attempt_id, meta_record)
                return UiTaskResult(
                    state="failed",
                    task_id=bound_id,
                    credits_quoted=live_credits,
                    observed_balance_before=obs_before,
                    observed_balance_after=obs_after,
                    code=observed_page_fail,
                    not_submitted=False,
                )
            return UiTaskResult(
                state="submitted",
                task_id=bound_id,
                credits_quoted=live_credits,
                observed_balance_before=obs_before,
                observed_balance_after=obs_after,
                not_submitted=False,
            )

        c_status = self._receipt_status(target_card, post_snap, req.channel, req.parameters, prompt=req.prompt)
        if c_status["state"] == "succeeded" and c_status["download_controls"]:
            staged_path, content_type = self._download_bound_card_to_output_dir(
                download_controls=c_status["download_controls"],
                output_dir=req.output_dir,
                attempt_id=req.attempt_id,
                channel=req.channel,
            )
            meta_record["staged_media_path"] = str(staged_path)
            meta_record["content_type"] = content_type
            meta_record["observed_balance_after"] = obs_after
            self._save_attempt_meta(req.attempt_id, meta_record)
            if obs_after is None:
                obs_after, post_snap = self._read_balance_from_account_panel(
                    post_snap, not_submitted=False, refresh_before_click=True
                )
                if obs_after is not None:
                    meta_record["observed_balance_after"] = obs_after
                    self._save_attempt_meta(req.attempt_id, meta_record)
            return UiTaskResult(
                state="succeeded",
                task_id=bound_id,
                credits_quoted=live_credits,
                observed_balance_before=obs_before,
                observed_balance_after=obs_after,
                media_path=staged_path,
                content_type=content_type,
                not_submitted=False,
            )

        state = c_status["state"]
        if state == "failed":
            failed_snap = post_snap
            if obs_after is None:
                obs_after, post_snap = self._read_balance_from_account_panel(post_snap, not_submitted=False)
            self._persist_confirmed_bound_card_failure(
                attempt_id=req.attempt_id,
                channel=req.channel,
                meta_record=meta_record,
                bound_id=bound_id,
                target_card=target_card,
                snap=failed_snap,
                c_status=c_status,
                obs_after=obs_after,
                source="submit",
                prompt=req.prompt,
            )
        flow_video_stage: str | None = None
        if (
            req.channel == "flow_video"
            and state in ("submitted", "unknown")
            and self._is_verified_generating_bound_grid_tile(
                post_snap,
                target_card,
                meta_record,
                bound_id,
                attempt_id=req.attempt_id,
                prompt=req.prompt,
                parameters=req.parameters,
                image_paths=req.image_paths,
                source_video_path=req.source_video_path,
                output_count=req.output_count,
            )
        ):
            state = "submitted"
            flow_video_stage = "generating_bound"
        elif state == "unknown" and target_card.get("is_grid_tile"):
            state = "submitted"
        return UiTaskResult(
            state=state,
            task_id=bound_id,
            credits_quoted=live_credits,
            observed_balance_before=obs_before,
            observed_balance_after=obs_after,
            code=c_status["code"],
            not_submitted=False,
            flow_video_stage=flow_video_stage,
        )

    @staticmethod
    def _is_clean_succeeded_video_grid_tile(card: Mapping[str, Any], stripped_title: str) -> bool:
        """判断网格卡是否为无失败信号的可见成功视频卡（供同名旧卡锚点与新顶卡校验共用）。"""
        if card.get("is_grid_tile") is not True or card.get("video_thumbnail") is not True:
            return False
        status_texts = [
            t.strip() for t in card.get("texts", ())
            if isinstance(t, str) and t.strip() and t.strip() != stripped_title
        ]
        return (
            _classify_strong_failed_grid_tile(card) is None
            and _classify_failure_code(status_texts, exclude_unreachable_banner=False) is None
            and not any(t.lower() in _EXPLICIT_FAILED_TILE_HEADINGS for t in status_texts)
        )

    _STANDALONE_IN_PROGRESS_LABELS: frozenset[str] = frozenset({
        "generating",
        "generating...",
        "generating…",
        "creating",
        "creating...",
        "creating…",
        "queued",
        "queued...",
        "queued…",
        "rendering",
        "rendering...",
        "rendering…",
        "in progress",
        "in progress...",
        "in progress…",
        "生成中",
        "生成中...",
        "生成中…",
        "正在生成",
        "正在生成...",
        "正在生成…",
        "排队中",
        "排队中...",
        "排队中…",
        "渲染中",
        "渲染中...",
        "渲染中…",
    })

    @staticmethod
    def _is_explicit_percent_progress(text: str) -> bool:
        m = re.fullmatch(r"\s*(\d{1,3})\s*%", text)
        return m is not None and 0 <= int(m.group(1)) <= 100

    @staticmethod
    def _extract_grid_tile_status_texts(
        card: Mapping[str, Any], *, prompt: str | None = None
    ) -> list[str]:
        """剥离网格卡自身标题/完整 prompt 文本，仅保留独立状态文案（禁止 prompt 自带字触发状态）。"""
        card_name = str(card.get("name") or "").strip()
        prompt_stripped = prompt.strip() if isinstance(prompt, str) else ""
        status_texts: list[str] = []
        skipped_prompt = False
        for raw_t in card.get("texts", ()):
            if not isinstance(raw_t, str):
                continue
            piece = raw_t.strip()
            if not piece:
                continue
            if not skipped_prompt and (
                (card_name and piece == card_name) or (prompt_stripped and piece == prompt_stripped)
            ):
                skipped_prompt = True
                continue
            status_texts.append(piece)
        return status_texts

    @classmethod
    def _has_explicit_independent_generating_status(cls, status_texts: Sequence[str]) -> bool:
        """必须具备页面独立生成中文案（如单独“生成中”/“Generating”）或 0..100% 百分比进度，绝不以无失败/无缩略图代替。"""
        return any(
            cls._is_explicit_percent_progress(t) or t.strip().casefold() in cls._STANDALONE_IN_PROGRESS_LABELS
            for t in status_texts
        )

    @staticmethod
    def _is_pure_text_x1_video_attempt(
        meta_record: Mapping[str, Any] | None,
        *,
        parameters: Mapping[str, Any] | None = None,
        image_paths: Sequence[Any] = (),
        source_video_path: Any = None,
        output_count: int | None = None,
    ) -> bool:
        """校验任务为纯文本、单份 x1 的已提交 flow_video 任务（严格排除图生/首尾帧/参考图/edit/extend 及非 x1）。"""
        if (
            not meta_record
            or meta_record.get("submitted") is not True
            or meta_record.get("channel", "flow_video") != "flow_video"
            or image_paths
            or source_video_path is not None
        ):
            return False
        if any(
            meta_record.get(k) is not None
            for k in ("video_mode", "source_video_sha256", "source_asset_id", "source_duration_ms")
        ):
            return False
        attached = meta_record.get("attached_images")
        if attached is not None and attached != []:
            return False
        raw_meta_out = meta_record.get("output_count")
        if isinstance(raw_meta_out, bool) or raw_meta_out != 1:
            return False
        if output_count is not None and (isinstance(output_count, bool) or output_count != 1):
            return False
        if parameters is not None:
            if not isinstance(parameters, Mapping):
                return False
            if "outputCount" in parameters:
                req_out = parameters.get("outputCount")
                if isinstance(req_out, bool) or req_out != 1:
                    return False
            if any(
                parameters.get(k)
                for k in ("videoMode", "sourceVideoSha256", "hasFirstFrame", "hasLastFrame", "referenceImageCount")
            ):
                return False
            req_imgs = parameters.get("imageInputs")
            if req_imgs is not None and req_imgs != []:
                return False
        return True

    def _is_verified_generating_bound_grid_tile(
        self,
        snap: Mapping[str, Any],
        target_card: Mapping[str, Any] | None,
        meta_record: Mapping[str, Any] | None,
        bound_id: str | None,
        *,
        attempt_id: str,
        prompt: str | None = None,
        parameters: Mapping[str, Any] | None = None,
        image_paths: Sequence[Any] = (),
        source_video_path: Any = None,
        output_count: int | None = None,
    ) -> bool:
        """严格门控 generating_bound：仅纯文本 x1 同项目、唯一非空完整 prompt 实卡、非旧卡、明确独立生成中状态、无故障/未明收费/歧义且无 pending 时放行。"""
        if not meta_record or target_card is None or not isinstance(bound_id, str) or not bound_id:
            return False
        if not self._is_pure_text_x1_video_attempt(
            meta_record,
            parameters=parameters,
            image_paths=image_paths,
            source_video_path=source_video_path,
            output_count=output_count,
        ):
            return False
        if (
            meta_record.get("staged_media_path") is not None
            or meta_record.get("verified_asset_id") is not None
            or meta_record.get("verified_tile_id") is not None
            or meta_record.get("submit_page_failure_code") is not None
            or _load_verified_failure(
                meta_record, attempt_id=attempt_id, explicit_task_id=bound_id, prompt=prompt
            ) is not None
            or self._load_confirmed_bound_card_failure(
                meta_record, attempt_id=attempt_id, explicit_task_id=bound_id
            ) is not None
            or target_card.get("is_grid_tile") is not True
            or target_card.get("video_thumbnail") is True
            or target_card.get("receipt_incomplete")
        ):
            return False
        try:
            if self._read_pending_video_download() is not None:
                return False
        except UiDriverError:
            return False
        project_id = meta_record.get("project_id")
        if (
            not isinstance(project_id, str)
            or not project_id
            or _project_route(snap) != (project_id, None)
            or snap.get("file_dialogs")
            or _is_global_flow_settings_open(snap)
        ):
            return False
        if not isinstance(prompt, str) or not prompt.strip():
            return False
        prompt_stripped = prompt.strip()
        expected = meta_record.get("expected_tile_id")
        if (
            not isinstance(expected, str)
            or not _GRID_TILE_ID.fullmatch(expected)
            or not expected.endswith("-1")
            or _video_tile_id(prompt) != expected
            or bound_id != expected
            or target_card.get("card_id") != expected
        ):
            return False
        raw_name = target_card.get("name")
        if (
            not isinstance(raw_name, str)
            or not raw_name.strip()
            or raw_name.strip() != prompt_stripped
            or (_video_tile_id(raw_name) != expected and _video_tile_id(raw_name.strip()) != expected)
        ):
            return False
        before = meta_record.get("pre_click_card_ids")
        prefix = expected[:-1]
        if (
            meta_record.get("pre_click_cards_observed") is not True
            or not isinstance(before, list)
            or not all(isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in before)
            or any(cid.startswith(prefix) for cid in before)
            or expected in (meta_record.get("downloaded_tile_ids") or ())
        ):
            return False
        all_cards = [c for c in snap.get("cards", ()) if isinstance(c, Mapping) and isinstance(c.get("card_id"), str)]
        all_ids = [c["card_id"] for c in all_cards]
        if len(set(all_ids)) != len(all_ids):
            return False
        same_prefix = [c for c in all_cards if c.get("is_grid_tile") is True and c["card_id"].startswith(prefix)]
        if len(same_prefix) != 1 or same_prefix[0].get("card_id") != expected:
            return False
        if sum(1 for c in all_cards if str(c.get("name") or "").strip() == prompt_stripped) != 1:
            return False
        if _classify_strong_failed_grid_tile(target_card) is not None:
            return False
        status_texts = self._extract_grid_tile_status_texts(target_card, prompt=prompt)
        if not self._has_explicit_independent_generating_status(status_texts):
            return False
        non_progress_texts = [t for t in status_texts if not self._is_explicit_percent_progress(t)]
        if (
            _classify_failure_code(status_texts, exclude_unreachable_banner=False) is not None
            or _receipt_has_unassigned_fee(non_progress_texts)
        ):
            return False
        joined_lower = "\n".join(status_texts).lower()
        if (
            any(mk in joined_lower for mk in _TRANSIENT_MEDIA_LOAD_FAILURE_MARKERS)
            or any(mk in joined_lower for mk in _REFUND_NOTICE_MARKERS)
            or any(t.lower() in _EXPLICIT_FAILED_TILE_HEADINGS for t in status_texts)
        ):
            return False
        return True

    _CONFIRMED_CARD_FAILURE_CODES = frozenset(
        {"POLICY_BLOCKED", "RATE_LIMITED", "PROVIDER_REJECTED", "GENERATION_FAILED"}
    )

    @classmethod
    def _load_confirmed_bound_card_failure(
        cls,
        rec: Mapping[str, Any] | None,
        *,
        attempt_id: str | None = None,
        explicit_task_id: str | None = None,
    ) -> dict[str, Any] | None:
        """仅接受同一已绑定任务确证的卡片失败记录；已有落盘文件/已验资产、身份不符或非确证失败码一律拒收。"""
        if not isinstance(rec, Mapping) or rec.get("submitted") is not True:
            return None
        if rec.get("staged_media_path") is not None or rec.get("verified_asset_id") is not None:
            return None
        bcf = rec.get("bound_card_failure")
        if not isinstance(bcf, Mapping):
            return None
        rec_aid = rec.get("attempt_id")
        aid = attempt_id if attempt_id is not None else rec_aid
        if (
            not isinstance(aid, str)
            or OPAQUE_ID_RE.fullmatch(aid) is None
            or (rec_aid is not None and rec_aid != aid)
            or bcf.get("attempt_id") != aid
            or bcf.get("verified_via") != "bound_card_status"
            or bcf.get("source") not in ("submit", "query", "cancel")
        ):
            return None
        channel = rec.get("channel")
        if channel not in ("flow_video", "flow_music") or bcf.get("channel") != channel:
            return None
        task_id = bcf.get("task_id")
        card_id = bcf.get("card_id")
        code = bcf.get("code")
        failed_at_ns = bcf.get("failed_at_ns")
        if (
            not isinstance(task_id, str)
            or OPAQUE_ID_RE.fullmatch(task_id) is None
            or card_id != task_id
            or rec.get("task_id") != task_id
            or (explicit_task_id is not None and explicit_task_id != task_id)
            or not isinstance(code, str)
            or code not in cls._CONFIRMED_CARD_FAILURE_CODES
            or isinstance(failed_at_ns, bool)
            or not isinstance(failed_at_ns, int)
            or failed_at_ns <= 0
        ):
            return None
        if channel == "flow_video":
            proj = rec.get("project_id")
            if (
                not isinstance(proj, str)
                or not proj
                or bcf.get("project_id") != proj
                or rec.get("is_grid_tile") is False
            ):
                return None
            exp = rec.get("expected_tile_id")
            if exp is not None and exp != task_id:
                return None
        return dict(bcf)

    def _persist_confirmed_bound_card_failure(
        self,
        *,
        attempt_id: str,
        channel: str,
        meta_record: dict[str, Any] | None,
        bound_id: str | None,
        target_card: Mapping[str, Any] | None,
        snap: Mapping[str, Any] | None,
        c_status: Mapping[str, Any] | None,
        obs_after: int | float | None,
        source: str,
        prompt: str | None = None,
    ) -> None:
        """共用落盘入口：在 submit/query/cancel 确证同一已绑定卡失败时持久化失败码（读不到余额也必须保存），绝不将标题字样/进度/unknown/弱证据/已交付任务记为失败。"""
        if meta_record is None:
            return
        changed = False
        if obs_after is not None and meta_record.get("observed_balance_after") != obs_after:
            meta_record["observed_balance_after"] = obs_after
            changed = True

        fail_code = c_status.get("code") if isinstance(c_status, Mapping) else None
        card_id = target_card.get("card_id") if isinstance(target_card, Mapping) else None
        project_id = meta_record.get("project_id")
        route = _project_route(snap) if isinstance(snap, Mapping) else None
        has_confirmed_video_grid_fail = False
        if (
            channel == "flow_video"
            and isinstance(target_card, Mapping)
            and target_card.get("is_grid_tile") is True
            and target_card.get("video_thumbnail") is not True
            and not target_card.get("receipt_incomplete")
            and isinstance(fail_code, str)
        ):
            status_texts = self._extract_grid_tile_status_texts(target_card, prompt=prompt)
            joined_lower = "\n".join(status_texts).lower()
            confirmed_code = _classify_failure_code(status_texts, exclude_unreachable_banner=False)
            if confirmed_code is None and any(t.strip().lower() in ("失败", "failed") for t in status_texts):
                confirmed_code = "GENERATION_FAILED"
            has_confirmed_video_grid_fail = (
                bool(status_texts)
                and not self._has_explicit_independent_generating_status(status_texts)
                and not any(mk in joined_lower for mk in _TRANSIENT_MEDIA_LOAD_FAILURE_MARKERS)
                and confirmed_code == fail_code
            )
        can_persist_failure = (
            source in ("submit", "query", "cancel")
            and isinstance(c_status, Mapping)
            and c_status.get("state") == "failed"
            and isinstance(fail_code, str)
            and fail_code in self._CONFIRMED_CARD_FAILURE_CODES
            and meta_record.get("submitted") is True
            and meta_record.get("attempt_id", attempt_id) == attempt_id
            and meta_record.get("channel", channel) == channel
            and meta_record.get("staged_media_path") is None
            and meta_record.get("verified_asset_id") is None
            and isinstance(bound_id, str)
            and OPAQUE_ID_RE.fullmatch(bound_id) is not None
            and isinstance(card_id, str)
            and card_id == bound_id
            and meta_record.get("task_id") == bound_id
            and (
                channel != "flow_video"
                or (
                    isinstance(project_id, str)
                    and bool(project_id)
                    and route == (project_id, None)
                    and has_confirmed_video_grid_fail
                    and meta_record.get("expected_tile_id") in (None, bound_id)
                )
            )
        )
        if can_persist_failure:
            existing = meta_record.get("bound_card_failure")
            same_existing = (
                isinstance(existing, Mapping)
                and existing.get("attempt_id") == attempt_id
                and existing.get("channel") == channel
                and existing.get("task_id") == bound_id
                and existing.get("card_id") == card_id
                and existing.get("code") == fail_code
                and existing.get("verified_via") == "bound_card_status"
                and (channel != "flow_video" or existing.get("project_id") == project_id)
            )
            if not same_existing:
                record: dict[str, Any] = {
                    "attempt_id": attempt_id,
                    "channel": channel,
                    "task_id": bound_id,
                    "card_id": card_id,
                    "code": fail_code,
                    "verified_via": "bound_card_status",
                    "source": source,
                    "failed_at_ns": time.time_ns(),
                }
                if channel == "flow_video":
                    record["project_id"] = project_id
                meta_record["bound_card_failure"] = record
                changed = True
        if changed:
            self._save_attempt_meta(attempt_id, meta_record)

    @classmethod
    def _is_confirmed_terminal_non_delivery(cls, rec: Mapping[str, Any]) -> bool:
        """仅当回执明确无落盘视频/已验资产且具备受控失败或明确取消证据时，视为已终止非交付记录。"""
        if rec.get("staged_media_path") is not None or rec.get("verified_asset_id") is not None:
            return False
        aid = rec.get("attempt_id")
        if isinstance(aid, str) and _load_verified_failure(
            rec, attempt_id=aid, explicit_task_id=rec.get("task_id"), prompt=None
        ) is not None:
            return True
        if cls._load_confirmed_bound_card_failure(rec) is not None:
            return True
        page_fail = rec.get("submit_page_failure_code")
        if isinstance(page_fail, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", page_fail.strip()):
            return True
        if (
            rec.get("cancelled") is True
            or rec.get("status") == "cancelled"
            or rec.get("state") == "cancelled"
        ):
            return True
        return False

    def _verified_landed_single_output_video_record(
        self,
        rec: Mapping[str, Any],
        *,
        project: str,
        current_attempt_id: str,
    ) -> dict[str, Any] | None:
        """仅对同项目、单产出 x1、已验详情与时长、已认领并真实落盘到受控 raw 目录的视频回执返回可信证据。"""
        rec_aid = rec.get("attempt_id")
        if (
            not isinstance(rec_aid, str)
            or not OPAQUE_ID_RE.fullmatch(rec_aid)
            or rec_aid == current_attempt_id
            or rec.get("submitted") is not True
            or rec.get("channel") != "flow_video"
            or rec.get("project_id") != project
            or rec.get("is_grid_tile") is not True
            or self._is_confirmed_terminal_non_delivery(rec)
        ):
            return None
        raw_out = rec.get("output_count")
        if isinstance(raw_out, bool) or raw_out != 1:
            return None
        rec_clicked = rec.get("clicked_at_ns")
        if isinstance(rec_clicked, bool) or not isinstance(rec_clicked, int) or rec_clicked <= 0:
            return None
        exp = rec.get("expected_tile_id")
        v_tile = rec.get("verified_tile_id")
        v_asset = rec.get("verified_asset_id")
        downloaded = rec.get("downloaded_tile_ids")
        before_cards = rec.get("pre_click_card_ids")
        if (
            not isinstance(exp, str)
            or not _GRID_TILE_ID.fullmatch(exp)
            or not exp.endswith("-1")
            or not isinstance(v_tile, str)
            or not _GRID_TILE_ID.fullmatch(v_tile)
            or not v_tile.endswith("-1")
            or not isinstance(v_asset, str)
            or not OPAQUE_ID_RE.fullmatch(v_asset)
            or (rec.get("source_asset_id") and v_asset == rec.get("source_asset_id"))
            or rec.get("task_id") not in (exp, v_tile)
            or not isinstance(downloaded, list)
            or v_tile not in downloaded
            or rec.get("pre_click_cards_observed") is not True
            or not isinstance(before_cards, list)
            or not all(isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in before_cards)
            or v_tile in before_cards
        ):
            return None
        dl_sha = rec.get("download_sha256")
        dl_facts = rec.get("download_facts")
        if (
            not isinstance(dl_sha, str)
            or not SHA256_HEX_RE.fullmatch(dl_sha)
            or not isinstance(dl_facts, Mapping)
        ):
            return None
        w = dl_facts.get("width")
        h = dl_facts.get("height")
        dur_ms = dl_facts.get("duration_ms")
        if (
            any(isinstance(x, bool) or not isinstance(x, int) for x in (w, h, dur_ms))
            or w <= 0
            or h <= 0
            or min(w, h) < 720
        ):
            return None
        video_mode = rec.get("video_mode")
        is_source_mode = video_mode in ("edit", "extend")
        duration = rec.get("duration_seconds", 8)
        if isinstance(duration, bool) or not isinstance(duration, int):
            return None
        if is_source_mode:
            if not (1 <= duration <= 15 and 1 <= dur_ms <= MAX_EXTENDED_VIDEO_DURATION_MS):
                return None
        else:
            if duration not in (8, 15) or abs(dur_ms - duration * 1000) > 250:
                return None
        staged_str = rec.get("staged_media_path")
        if not isinstance(staged_str, str) or not staged_str:
            return None
        raw_dir = self._media_root / rec_aid / "raw"
        if raw_dir.parent.is_symlink() or raw_dir.is_symlink():
            return None
        allowed_paths = {str(raw_dir / f"receipt_{rec_aid}{ext}") for ext in (".mp4", ".webm")}
        if staged_str not in allowed_paths:
            return None
        staged_path = pathlib.Path(staged_str)
        try:
            st = staged_path.lstat()
        except OSError:
            return None
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
            return None
        return {
            "attempt_id": rec_aid,
            "expected_tile_id": exp,
            "verified_tile_id": v_tile,
            "verified_asset_id": v_asset,
            "clicked_at_ns": rec_clicked,
            "staged_path": staged_path,
            "download_sha256": dl_sha,
        }

    def _scan_sliding_window_project_evidence(
        self,
        *,
        project: str,
        current_attempt_id: str,
    ) -> dict[str, Any] | None:
        """只读扫描同项目回执证据：允许旧项目已终止失败/取消及老无 project_id 终态记录，但对任何损坏/未结案疑点 fail-closed 返回 None。"""
        attempts_dir = self._attempts_dir
        if attempts_dir.is_symlink() or not attempts_dir.is_dir():
            return None
        self_filename = self._attempt_meta_path(current_attempt_id).name
        try:
            with os.scandir(attempts_dir) as it:
                entries = [
                    e
                    for e in it
                    if e.name != self_filename and self._ATTEMPT_META_FILENAME_RE.fullmatch(e.name)
                ]
        except OSError:
            return None
        if len(entries) > self._MAX_HISTORY_ATTEMPT_FILES_SCAN:
            return None

        seen_aids: set[str] = set()
        claimed_assets: set[str] = set()
        same_project_records: list[dict[str, Any]] = []
        raw_witnesses: list[dict[str, Any]] = []

        for entry in entries:
            try:
                st = entry.stat(follow_symlinks=False)
                if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > self._MAX_HISTORY_ATTEMPT_FILE_BYTES:
                    return None
                raw = json.loads(pathlib.Path(entry.path).read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                return None
            if not isinstance(raw, dict):
                return None
            rec_aid = raw.get("attempt_id")
            if rec_aid == current_attempt_id:
                return None
            if isinstance(rec_aid, str):
                if rec_aid in seen_aids:
                    return None
                seen_aids.add(rec_aid)

            v_asset = raw.get("verified_asset_id")
            if v_asset is not None:
                if not isinstance(v_asset, str) or not v_asset:
                    return None
                claimed_assets.add(v_asset)
            v_bal = raw.get("verified_download_balance")
            if isinstance(v_bal, Mapping) and v_bal.get("asset_id") is not None:
                bal_asset = v_bal.get("asset_id")
                if not isinstance(bal_asset, str) or not bal_asset:
                    return None
                claimed_assets.add(bal_asset)

            rec_channel = raw.get("channel")
            if rec_channel not in (None, "flow_video"):
                continue
            if raw.get("submitted") is not True:
                continue

            has_staged_str = isinstance(raw.get("staged_media_path"), str) and bool(raw["staged_media_path"].strip())
            is_terminal_non_delivery = self._is_confirmed_terminal_non_delivery(raw)

            if rec_channel is None or raw.get("project_id") is None:
                # 无关的老旧无 project_id/channel 终态记录不永久阻断；但未结案视频提交来源不明，必须保守拒收。
                if has_staged_str or is_terminal_non_delivery or raw.get("is_grid_tile") is False:
                    continue
                return None

            if raw.get("project_id") != project:
                continue

            rec_clicked = raw.get("clicked_at_ns")
            valid_clicked = not isinstance(rec_clicked, bool) and isinstance(rec_clicked, int) and rec_clicked > 0
            if not valid_clicked and not (has_staged_str or is_terminal_non_delivery):
                return None

            same_project_records.append(raw)
            witness = self._verified_landed_single_output_video_record(
                raw,
                project=project,
                current_attempt_id=current_attempt_id,
            )
            if witness is not None:
                raw_witnesses.append(witness)

        v_tile_counts: dict[str, int] = {}
        exp_tile_counts: dict[str, int] = {}
        v_asset_counts: dict[str, int] = {}
        for w in raw_witnesses:
            v_tile_counts[w["verified_tile_id"]] = v_tile_counts.get(w["verified_tile_id"], 0) + 1
            exp_tile_counts[w["expected_tile_id"]] = exp_tile_counts.get(w["expected_tile_id"], 0) + 1
            v_asset_counts[w["verified_asset_id"]] = v_asset_counts.get(w["verified_asset_id"], 0) + 1

        tile_claimers: dict[str, set[str | None]] = {}
        for r in same_project_records:
            r_aid = r.get("attempt_id")
            owner_key = r_aid if isinstance(r_aid, str) else None
            for tid in (r.get("expected_tile_id"), r.get("verified_tile_id")):
                if isinstance(tid, str) and tid:
                    owners = tile_claimers.get(tid)
                    if owners is None:
                        tile_claimers[tid] = {owner_key}
                    elif len(owners) < 2:
                        owners.add(owner_key)

        witness_by_verified_tile: dict[str, dict[str, Any]] = {}
        witness_by_expected_tile: dict[str, dict[str, Any]] = {}
        witness_by_attempt_id: dict[str, dict[str, Any]] = {}
        for w in raw_witnesses:
            w_aid = w["attempt_id"]
            w_vtile = w["verified_tile_id"]
            w_exp = w["expected_tile_id"]
            w_vasset = w["verified_asset_id"]
            if (
                v_tile_counts[w_vtile] != 1
                or exp_tile_counts[w_exp] != 1
                or v_asset_counts[w_vasset] != 1
            ):
                continue
            if tile_claimers.get(w_vtile) != {w_aid}:
                continue
            witness_by_verified_tile[w_vtile] = w
            witness_by_expected_tile[w_exp] = w
            witness_by_attempt_id[w_aid] = w

        digest_cache: dict[str, bool] = {}

        def _verify_witness_digest(w: Mapping[str, Any]) -> bool:
            aid = w["attempt_id"]
            cached = digest_cache.get(aid)
            if cached is not None:
                return cached
            try:
                ok = sha256_file(w["staged_path"]) == w["download_sha256"]
            except OSError:
                ok = False
            digest_cache[aid] = ok
            return ok

        return {
            "same_project_records": same_project_records,
            "claimed_assets": claimed_assets,
            "witness_by_verified_tile": witness_by_verified_tile,
            "witness_by_expected_tile": witness_by_expected_tile,
            "witness_by_attempt_id": witness_by_attempt_id,
            "verify_witness_digest": _verify_witness_digest,
        }

    def _narrow_candidates_with_landed_witnesses(
        self,
        *,
        project: str,
        attempt_id: str,
        meta: Mapping[str, Any],
        bound_id: str | None,
        expected: str,
        req_parameters: Mapping[str, Any],
        cards: Sequence[Mapping[str, Any]],
        candidates: Sequence[Mapping[str, Any]],
        before_set: set[str],
        sw_evidence: Mapping[str, Any] | None,
    ) -> tuple[list[Mapping[str, Any]], set[str], bool]:
        """仅依据同项目单产出 x1 已验详情/时长并真实落盘且校验 SHA-256 的卡消去已入库候选，保守拒绝一切疑点与第三方卡。"""
        if (
            sw_evidence is None
            or bound_id is None
            or bound_id != expected
            or meta.get("task_id") != expected
            or meta.get("expected_tile_id") != expected
            or meta.get("is_grid_tile") is not True
            or meta.get("verified_tile_id") is not None
            or meta.get("verified_asset_id") is not None
            or meta.get("staged_media_path") is not None
            or len(candidates) < 2
            or not self._is_pure_text_x1_video_attempt(meta, parameters=req_parameters)
        ):
            return list(candidates), set(), False
        cur_clicked = meta.get("clicked_at_ns")
        if (
            isinstance(cur_clicked, bool)
            or not isinstance(cur_clicked, int)
            or cur_clicked <= 0
            or meta.get("pre_click_cards_observed") is not True
        ):
            return list(candidates), set(), False

        witness_by_verified_tile = sw_evidence["witness_by_verified_tile"]
        witness_by_expected_tile = sw_evidence["witness_by_expected_tile"]
        witness_by_attempt_id = sw_evidence["witness_by_attempt_id"]
        verify_witness = sw_evidence["verify_witness_digest"]
        same_project_records = sw_evidence["same_project_records"]
        live_card_ids = {c["card_id"] for c in cards}

        eliminated_tiles: set[str] = set()
        for c in candidates:
            cid = c["card_id"]
            w = witness_by_verified_tile.get(cid)
            if w is None:
                continue
            if (
                cid == expected
                or cid.startswith(expected[:-1])
                or w["expected_tile_id"] == expected
                or w["expected_tile_id"].startswith(expected[:-1])
                or (w["expected_tile_id"] != cid and w["expected_tile_id"] in live_card_ids)
            ):
                continue
            c_name = c.get("name")
            if not isinstance(c_name, str) or not c_name or c_name != c_name.strip():
                continue
            expected_cid = f"tile-{hashlib.sha256(c_name.encode()).hexdigest()[:16]}-1"
            if (
                cid != expected_cid
                or sum(x.get("name") == c_name for x in cards) != 1
                or not verify_witness(w)
            ):
                continue
            eliminated_tiles.add(cid)

        if not eliminated_tiles:
            return list(candidates), set(), False

        remaining = [c for c in candidates if c["card_id"] not in eliminated_tiles]
        if len(remaining) == 2:
            return remaining, eliminated_tiles, True
        if len(remaining) != 1:
            return list(candidates), set(), False

        # 消去后仅剩 1 张卡时，须确认同项目无同期可疑未结案或未经证明的新增交付记录。
        other_unresolved = 0
        cur_prior_ids: set[str] = set()
        for rec in same_project_records:
            r_clicked = rec.get("clicked_at_ns")
            valid_r_clicked = not isinstance(r_clicked, bool) and isinstance(r_clicked, int) and r_clicked > 0
            if not valid_r_clicked or r_clicked < cur_clicked:
                r_before_hist = rec.get("pre_click_card_ids")
                if isinstance(r_before_hist, list):
                    for cid in r_before_hist:
                        if isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid):
                            cur_prior_ids.add(cid)
            has_staged_str = isinstance(rec.get("staged_media_path"), str) and bool(rec["staged_media_path"].strip())
            if self._is_confirmed_terminal_non_delivery(rec):
                if rec.get("expected_tile_id") == remaining[0]["card_id"] or rec.get("verified_tile_id") == remaining[0]["card_id"]:
                    return list(candidates), set(), False
                continue
            if has_staged_str:
                if valid_r_clicked and r_clicked >= cur_clicked:
                    r_aid = rec.get("attempt_id")
                    rw = witness_by_attempt_id.get(r_aid) if isinstance(r_aid, str) else None
                    if rw is None or rw["verified_tile_id"] == remaining[0]["card_id"] or not verify_witness(rw):
                        return list(candidates), set(), False
                continue
            other_unresolved += 1
            if other_unresolved > 1:
                return list(candidates), set(), False
            r_exp = rec.get("expected_tile_id")
            r_before = rec.get("pre_click_card_ids")
            if (
                not valid_r_clicked
                or not self._is_pure_text_x1_video_attempt(rec)
                or rec.get("is_grid_tile") is not True
                or not isinstance(r_exp, str)
                or not _GRID_TILE_ID.fullmatch(r_exp)
                or not r_exp.endswith("-1")
                or r_exp == expected
                or r_exp[:-1] == expected[:-1]
                or rec.get("task_id") != r_exp
                or rec.get("pre_click_cards_observed") is not True
                or not isinstance(r_before, list)
                or not all(isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in r_before)
            ):
                return list(candidates), set(), False
            in_live_grid = r_exp in live_card_ids
            anchored_after_cur = r_clicked > cur_clicked and (
                expected in r_before or any(et in r_before for et in eliminated_tiles)
            )
            if not (in_live_grid or anchored_after_cur):
                return list(candidates), set(), False

        only_card = remaining[0]
        only_title = only_card.get("name")
        if not isinstance(only_title, str) or not only_title or only_title != only_title.strip():
            return list(candidates), set(), False
        only_prefix = f"tile-{hashlib.sha256(only_title.encode()).hexdigest()[:16]}-"
        if (
            only_card["card_id"] != f"{only_prefix}1"
            or not self._is_clean_succeeded_video_grid_tile(only_card, only_title)
            or sum(x.get("name") == only_title for x in cards) != 1
            or any(cid.startswith(only_prefix) for cid in before_set)
            or any(cid.startswith(only_prefix) for cid in cur_prior_ids)
            or any(cid.startswith(only_prefix) for cid in eliminated_tiles)
        ):
            return list(candidates), set(), False

        grid_cards = [c for c in cards if c.get("is_grid_tile") is True]
        live_grid_ids = {c["card_id"] for c in grid_cards}
        before_expanded = set(before_set)
        for cid in before_set:
            w = witness_by_expected_tile.get(cid)
            if (
                w is not None
                and w["clicked_at_ns"] < cur_clicked
                and w["verified_tile_id"] not in before_expanded
                and w["verified_tile_id"] in live_grid_ids
                and verify_witness(w)
            ):
                before_expanded.add(w["verified_tile_id"])
        if before_expanded:
            anchor_idx = next((i for i, c in enumerate(grid_cards) if c["card_id"] in before_expanded), None)
            only_idx = next((i for i, c in enumerate(grid_cards) if c["card_id"] == only_card["card_id"]), None)
            if anchor_idx is not None and (only_idx is None or only_idx >= anchor_idx):
                return list(candidates), set(), False

        return remaining, eliminated_tiles, True

    def _resolve_interleaved_bound_pair_candidates(
        self,
        *,
        project: str,
        attempt_id: str,
        meta: Mapping[str, Any],
        bound_id: str | None,
        expected: str,
        req_parameters: Mapping[str, Any],
        snap: Mapping[str, Any],
        cards: Sequence[Mapping[str, Any]],
        candidates: Sequence[Mapping[str, Any]],
        historical_prior_ids: set[str],
        downloaded_set: set[str],
        history_complete: bool,
        sw_evidence: Mapping[str, Any] | None = None,
        eliminated_landed_tiles: set[str] | None = None,
    ) -> list[Mapping[str, Any]] | None:
        """仅当可严格证明两张新视频卡唯一归属本项目的两条已绑定纯文本 x1 交错任务（支持滑窗前置/中段已落盘见证）时，返回有界只读核实候选（1 或 2 张）；否则 0 点击返回 None。"""
        if (
            bound_id is None
            or bound_id != expected
            or meta.get("task_id") != expected
            or meta.get("expected_tile_id") != expected
            or meta.get("is_grid_tile") is not True
            or meta.get("verified_tile_id") is not None
            or meta.get("verified_asset_id") is not None
            or meta.get("staged_media_path") is not None
            or len(candidates) != 2
            or not self._is_pure_text_x1_video_attempt(meta, parameters=req_parameters)
        ):
            return None
        cur_clicked = meta.get("clicked_at_ns")
        cur_before = meta.get("pre_click_card_ids")
        if (
            isinstance(cur_clicked, bool)
            or not isinstance(cur_clicked, int)
            or cur_clicked <= 0
            or meta.get("pre_click_cards_observed") is not True
            or not isinstance(cur_before, list)
            or not all(isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in cur_before)
        ):
            return None

        evidence = (
            sw_evidence
            if sw_evidence is not None
            else self._scan_sliding_window_project_evidence(project=project, current_attempt_id=attempt_id)
        )
        if evidence is None:
            return None

        other_records = evidence["same_project_records"]
        witness_by_verified_tile = evidence["witness_by_verified_tile"]
        witness_by_expected_tile = evidence["witness_by_expected_tile"]
        witness_by_attempt_id = evidence["witness_by_attempt_id"]
        verify_witness = evidence["verify_witness_digest"]
        elim_tiles = set(eliminated_landed_tiles or ())
        cand_ids = {c["card_id"] for c in candidates}
        live_grid_ids = {c["card_id"] for c in cards if c.get("is_grid_tile") is True}
        cand_prefixes = tuple(
            f"tile-{hashlib.sha256(c['name'].encode()).hexdigest()[:16]}-"
            for c in candidates
            if isinstance(c.get("name"), str) and c["name"]
        )

        def _valid_pair_anchor(
            partner_rec: Mapping[str, Any],
        ) -> tuple[Mapping[str, Any], Mapping[str, Any], set[str], set[str], set[str]] | None:
            p_aid = partner_rec.get("attempt_id")
            p_exp = partner_rec.get("expected_tile_id")
            p_before = partner_rec.get("pre_click_card_ids")
            p_clicked = partner_rec.get("clicked_at_ns")
            if (
                not isinstance(p_aid, str)
                or not p_aid
                or p_aid == attempt_id
                or not self._is_pure_text_x1_video_attempt(partner_rec)
                or partner_rec.get("is_grid_tile") is not True
                or not isinstance(p_exp, str)
                or not _GRID_TILE_ID.fullmatch(p_exp)
                or not p_exp.endswith("-1")
                or p_exp == expected
                or p_exp[:-1] == expected[:-1]
                or partner_rec.get("task_id") != p_exp
                or self._is_confirmed_terminal_non_delivery(partner_rec)
                or partner_rec.get("pre_click_cards_observed") is not True
                or not isinstance(p_before, list)
                or not all(isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in p_before)
                or isinstance(p_clicked, bool)
                or not isinstance(p_clicked, int)
                or p_clicked <= 0
                or p_clicked == cur_clicked
            ):
                return None
            if partner_rec.get("staged_media_path") is not None:
                # 已声明落盘的记录绝不作为未落盘活跃兄弟镜放行；仅在完整落盘证据与真实文件 SHA-256 均通过时才允许窄化，否则 0 点击拒绝。
                w_partner = witness_by_attempt_id.get(p_aid)
                if (
                    w_partner is None
                    or partner_rec.get("verified_tile_id") not in cand_ids
                    or w_partner["verified_tile_id"] != partner_rec.get("verified_tile_id")
                    or not verify_witness(w_partner)
                ):
                    return None
            first_rec, second_rec = (meta, partner_rec) if cur_clicked < p_clicked else (partner_rec, meta)
            t1 = first_rec["clicked_at_ns"]
            t2 = second_rec["clicked_at_ns"]
            e1 = first_rec["expected_tile_id"]
            e2 = second_rec["expected_tile_id"]
            b1 = first_rec["pre_click_card_ids"]
            b2 = second_rec["pre_click_card_ids"]
            b1_set, b2_set = set(b1), set(b2)
            pair_prior_ids: set[str] = set()
            for r in other_records:
                rc = r.get("clicked_at_ns")
                if isinstance(rc, bool) or not isinstance(rc, int) or rc <= 0 or rc < t1:
                    rb = r.get("pre_click_card_ids")
                    if isinstance(rb, list):
                        for cid in rb:
                            if isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid):
                                pair_prior_ids.add(cid)

            # 先执行廉价前置锚点与前缀检查，避免对无关候选伙伴展开并哈希旧视频文件。
            if (
                e1 not in b2_set
                or any(cid.startswith(e1[:-1]) or cid.startswith(e2[:-1]) for cid in b1_set)
                or any(cid.startswith(e2[:-1]) for cid in b2_set)
                or any(cid.startswith(e1[:-1]) or cid.startswith(e2[:-1]) for cid in pair_prior_ids)
            ):
                return None

            b1_expanded = set(b1_set)
            for cid in b1_set:
                w = witness_by_expected_tile.get(cid)
                if w is None or w["clicked_at_ns"] >= t1:
                    continue
                v_tile = w["verified_tile_id"]
                if v_tile in b1_expanded:
                    continue
                is_relevant = (
                    v_tile in b2_set
                    or v_tile in live_grid_ids
                    or v_tile.startswith(e1[:-1])
                    or v_tile.startswith(e2[:-1])
                    or any(v_tile.startswith(pref) for pref in cand_prefixes)
                )
                if is_relevant and verify_witness(w):
                    b1_expanded.add(v_tile)

            # 严格点击前后锚点证明：后镜点击前亲眼观测到前镜绑定卡 E1，且两镜之间任何新增差集只能来自已验落盘见证，绝不允许陌生卡插入。
            if any(cid.startswith(e1[:-1]) or cid.startswith(e2[:-1]) for cid in b1_expanded):
                return None

            bridged_mid_tiles: set[str] = set()
            extra_b2 = (b2_set - {e1}) - b1_set
            for cid in extra_b2:
                w = witness_by_verified_tile.get(cid)
                if (
                    w is None
                    or w["expected_tile_id"] in b2_set
                    or w["expected_tile_id"] in (e1, e2)
                    or not verify_witness(w)
                ):
                    return None
                if w["expected_tile_id"] in b1_set and w["clicked_at_ns"] < t1:
                    # 场景 1（A 先入库再发 C）：b1 中原有前镜 EA 在后镜点击前已改名并落盘为 RA。
                    b1_expanded.add(cid)
                elif t1 < w["clicked_at_ns"] < t2:
                    # 场景 2（B 先入库再发 C）：两镜之间的交错镜头 B 在后镜点击前已改名并落盘为 RB。
                    bridged_mid_tiles.add(cid)
                else:
                    return None

            if b1:
                top_ref: str | None = None
                if b1[0] in b2_set:
                    top_ref = b1[0]
                else:
                    w_top = witness_by_expected_tile.get(b1[0])
                    if (
                        w_top is not None
                        and w_top["clicked_at_ns"] < t1
                        and w_top["verified_tile_id"] in b2_set
                        and verify_witness(w_top)
                    ):
                        top_ref = w_top["verified_tile_id"]
                if top_ref is None or b2.index(e1) >= b2.index(top_ref):
                    return None
            return first_rec, second_rec, b1_expanded, bridged_mid_tiles, pair_prior_ids

        anchored: list[
            tuple[dict[str, Any], Mapping[str, Any], Mapping[str, Any], set[str], set[str], set[str]]
        ] = []
        for rec in other_records:
            pair = _valid_pair_anchor(rec)
            if pair is not None:
                anchored.append((rec, pair[0], pair[1], pair[2], pair[3], pair[4]))
        if len(anchored) != 1:
            return None
        partner, first_rec, second_rec, b1_expanded, bridged_mid_tiles, pair_prior_ids = anchored[0]
        partner_aid = partner["attempt_id"]
        t1 = first_rec["clicked_at_ns"]
        t2 = second_rec["clicked_at_ns"]
        b2_set = set(second_rec["pre_click_card_ids"])

        # 同项目不得存在任何第三条未结案任务，也不得存在任何晚于后镜或未经验证落盘的同期第三单；
        # 仅放行早于 t1 的旧终态记录、早于 t2 且无交付的已确认失败/取消记录，以及 (t1, t2) 之间已落盘且被 b2 见证的中段单产出镜头。
        for rec in other_records:
            if rec.get("attempt_id") == partner_aid:
                continue
            r_clicked = rec.get("clicked_at_ns")
            valid_r_clicked = not isinstance(r_clicked, bool) and isinstance(r_clicked, int) and r_clicked > 0
            if self._is_confirmed_terminal_non_delivery(rec):
                if (
                    rec.get("expected_tile_id") in cand_ids
                    or rec.get("verified_tile_id") in cand_ids
                    or (valid_r_clicked and r_clicked >= t2)
                ):
                    return None
                continue
            has_staged_str = isinstance(rec.get("staged_media_path"), str) and bool(rec["staged_media_path"].strip())
            if not has_staged_str:
                return None
            if rec.get("verified_tile_id") in cand_ids:
                return None
            if not valid_r_clicked or r_clicked < t1:
                continue
            if t1 < r_clicked < t2:
                r_aid = rec.get("attempt_id")
                w_mid = witness_by_attempt_id.get(r_aid) if isinstance(r_aid, str) else None
                if (
                    w_mid is None
                    or w_mid["verified_tile_id"] not in b2_set
                    or w_mid["verified_tile_id"] in cand_ids
                    or not verify_witness(w_mid)
                ):
                    return None
                bridged_mid_tiles.add(w_mid["verified_tile_id"])
                continue
            return None

        e1, e2 = first_rec["expected_tile_id"], second_rec["expected_tile_id"]
        grid_cards = [c for c in cards if c.get("is_grid_tile") is True]
        if any(c["card_id"].startswith(e1[:-1]) or c["card_id"].startswith(e2[:-1]) for c in grid_cards):
            return None

        mid_landed = bridged_mid_tiles | (elim_tiles - b1_expanded)
        known_old = b1_expanded | mid_landed | pair_prior_ids | downloaded_set
        fresh_grid = [c for c in grid_cards if c["card_id"] not in known_old]
        if len(fresh_grid) != 2 or {c["card_id"] for c in fresh_grid} != cand_ids:
            return None
        if b1_expanded:
            anchor_idx = next((i for i, c in enumerate(grid_cards) if c["card_id"] in b1_expanded), None)
            if anchor_idx is None:
                return None
            before_anchor = [c for c in grid_cards[:anchor_idx] if c["card_id"] not in mid_landed]
            if len(before_anchor) != 2 or {c["card_id"] for c in before_anchor} != cand_ids:
                return None
        else:
            non_landed_grid = [c for c in grid_cards if c["card_id"] not in mid_landed]
            if len(non_landed_grid) != 2 or {c["card_id"] for c in non_landed_grid} != cand_ids:
                return None

        seen_titles: set[str] = set()
        for c in candidates:
            title = c.get("name")
            if not isinstance(title, str) or not title or title != title.strip():
                return None
            if not self._is_clean_succeeded_video_grid_tile(c, title):
                return None
            t_prefix = f"tile-{hashlib.sha256(title.encode()).hexdigest()[:16]}-"
            if (
                c["card_id"] != f"{t_prefix}1"
                or title in seen_titles
                or sum(x.get("name") == title for x in cards) != 1
                or any(cid.startswith(t_prefix) for cid in known_old)
                or not _card_center_within_viewport(c.get("bbox"), snap)
            ):
                return None
            seen_titles.add(title)

        partner_verified_tile = partner.get("verified_tile_id")
        partner_verified_asset = partner.get("verified_asset_id")
        if partner_verified_tile is not None:
            if (
                not isinstance(partner_verified_tile, str)
                or partner_verified_tile not in cand_ids
                or not isinstance(partner_verified_asset, str)
                or not partner_verified_asset
            ):
                return None
            if partner.get("staged_media_path") is not None:
                # 伙伴已声明落盘时，必须经完整落盘证据与真实文件 SHA-256 核验通过，绝不信任缺失/篡改/时长不符的伪造落盘记录。
                w_partner = witness_by_attempt_id.get(partner_aid)
                if w_partner is None or w_partner["verified_tile_id"] != partner_verified_tile or not verify_witness(w_partner):
                    return None
            remaining = [c for c in candidates if c["card_id"] != partner_verified_tile]
            return remaining if len(remaining) == 1 else None
        if partner_verified_asset is not None or partner.get("staged_media_path") is not None:
            return None
        return list(candidates)

    @classmethod
    def _match_same_title_top_grid_card(
        cls,
        cards: Sequence[Mapping[str, Any]],
        *,
        before_set: set[str],
        historical_prior_ids: set[str],
        downloaded_set: set[str],
        require_succeeded_top: bool,
        min_same_title_count: int = 1,
    ) -> tuple[Mapping[str, Any], str, int] | None:
        """校验网格顶部第一张预点击锚点上方是否恰有唯一新卡，且同名编号 1..k 连续、旧同名卡全部可见且为无歧义成功视频卡。"""
        all_cards = [c for c in cards if isinstance(c, Mapping) and isinstance(c.get("card_id"), str)]
        all_ids = [c["card_id"] for c in all_cards]
        if len(set(all_ids)) != len(all_ids):
            return None
        grid_cards = [c for c in all_cards if c.get("is_grid_tile") is True]
        if not grid_cards:
            return None

        if before_set:
            anchor_idx = next((i for i, c in enumerate(grid_cards) if c["card_id"] in before_set), None)
            if anchor_idx is None:
                return None
            before_anchor = grid_cards[:anchor_idx]
        else:
            if min_same_title_count > 1:
                return None
            anchor_idx = len(grid_cards)
            before_anchor = grid_cards

        known_old = before_set | historical_prior_ids | downloaded_set
        fresh_before_anchor = [c for c in before_anchor if c["card_id"] not in known_old]
        if len(before_anchor) != 1 or len(fresh_before_anchor) != 1 or fresh_before_anchor[0] is not grid_cards[0]:
            return None

        top_card = fresh_before_anchor[0]
        card_id = top_card["card_id"]
        raw_name = top_card.get("name")
        if not isinstance(raw_name, str):
            return None
        stripped_title = raw_name.strip()
        if not stripped_title:
            return None
        if require_succeeded_top:
            if raw_name != stripped_title or not cls._is_clean_succeeded_video_grid_tile(top_card, stripped_title):
                return None

        title_hash = hashlib.sha256(stripped_title.encode("utf-8")).hexdigest()[:16]
        title_prefix = f"tile-{title_hash}-"
        same_title_grid = [(i, c) for i, c in enumerate(grid_cards) if str(c.get("name") or "").strip() == stripped_title]
        same_k = len(same_title_grid)
        if same_k < min_same_title_count:
            return None
        if sum(str(c.get("name") or "").strip() == stripped_title for c in all_cards) != same_k:
            return None

        expected_older_ids = {f"{title_prefix}{n}" for n in range(1, same_k)}
        before_same_title_ids = {cid for cid in before_set if cid.startswith(title_prefix)}
        prior_same_title_ids = {cid for cid in historical_prior_ids if cid.startswith(title_prefix)}
        if (
            same_title_grid[0][0] != 0
            or same_title_grid[0][1] is not top_card
            or card_id != f"{title_prefix}{same_k}"
            or before_same_title_ids != expected_older_ids
            or not (prior_same_title_ids <= expected_older_ids)
            or {c["card_id"] for _, c in same_title_grid[1:]} != expected_older_ids
        ):
            return None

        for idx_in_grid, older_card in same_title_grid[1:]:
            if idx_in_grid < anchor_idx or not cls._is_clean_succeeded_video_grid_tile(older_card, stripped_title):
                return None

        return top_card, stripped_title, anchor_idx

    def _renamed_video_download(
        self, req: UiQueryRequest, snap: dict[str, Any], meta: dict[str, Any], bound_id: str | None,
    ) -> tuple[Mapping[str, Any] | None, dict[str, Any]]:
        prompt = req.prompt
        if prompt is None or not prompt.strip() or meta.get("pre_click_cards_observed") is not True:
            return None, snap
        expected = _video_tile_id(prompt)
        before = meta.get("pre_click_card_ids")
        if (
            bound_id != meta.get("task_id")
            or (bound_id is not None and not _video_receipt_matches(meta, prompt))
            or (bound_id is None and (not meta.get("submitted") or meta.get("expected_tile_id") != expected))
            or not isinstance(before, list)
            or not all(isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in before)
            or any(cid.startswith(expected[:-1]) for cid in before)
        ):
            return None, snap
        project = meta.get("project_id")
        route = _project_route(snap)
        if not project or not route or route[0] != project:
            return None, snap
        if _is_global_flow_settings_open(snap) or snap.get("file_dialogs"):
            return None, snap

        video_mode = meta.get("video_mode")
        is_source_video_task = video_mode in ("edit", "extend")
        duration = req.parameters.get("durationSeconds", meta.get("duration_seconds", 8))
        if duration != meta.get("duration_seconds", duration):
            return None, snap
        if "hd_max_credits" in meta:
            raw_meta_hd = meta["hd_max_credits"]
            if raw_meta_hd is None:
                hd_max_credits = None
            else:
                hd_max_credits = _parse_hd_max_credits(
                    raw_meta_hd, duration_seconds=duration, allow_edit_duration=is_source_video_task
                )
                if hd_max_credits is None:
                    return None, snap
            if "hdMaxCredits" in req.parameters:
                req_hd = _parse_hd_max_credits(
                    req.parameters.get("hdMaxCredits"),
                    duration_seconds=duration,
                    allow_edit_duration=is_source_video_task,
                )
                if req_hd is None or req_hd != hd_max_credits:
                    return None, snap
        elif "hdMaxCredits" in req.parameters:
            hd_max_credits = _parse_hd_max_credits(
                req.parameters.get("hdMaxCredits"),
                duration_seconds=duration,
                allow_edit_duration=is_source_video_task,
            )
            if hd_max_credits is None:
                return None, snap
        else:
            hd_max_credits = None
        model_id = meta.get("model_id") if isinstance(meta.get("model_id"), str) else req.model_id
        # 已完成过下载的成品（含仍在详情页的 refetch）绝不重开菜单或二次点击下载。
        if meta.get("staged_media_path") is not None or (
            meta.get("verified_tile_id") and meta.get("verified_tile_id") in (meta.get("downloaded_tile_ids") or ())
        ):
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        # 若其他视频镜头正在占用共享下载目录，绝不跨单操作返回按钮或切换进入本镜详情页。
        self._ensure_no_foreign_pending_video_download(req.attempt_id)

        def _valid_balance(val: Any) -> int | float | None:
            if isinstance(val, bool) or not isinstance(val, (int, float)):
                return None
            if not math.isfinite(val) or val < 0:
                return None
            return val

        pre_download_balance = _valid_balance(_extract_observed_balance(snap))

        def matching_buttons(
            page: Mapping[str, Any],
            labels: tuple[str, ...],
            *,
            require_enabled: bool = True,
        ) -> list[dict[str, Any]]:
            return [
                ctrl for ctrl in page["controls"]
                if not ctrl.get("in_grid")
                and ctrl["role"] in ("button", "push button")
                and ctrl["name"].casefold() in labels
                and (not require_enabled or {"enabled", "sensitive"} <= set(ctrl["states"]))
            ]

        def button(page: Mapping[str, Any], labels: tuple[str, ...], cur_asset: str) -> dict[str, Any] | None:
            matches = matching_buttons(page, labels)
            if len(matches) != 1:
                return None
            return {**matches[0], "verified_editor": f"flow.google.com/project/{project}/edit/{cur_asset}"}

        def _click_back_to_grid(cur_snap: dict[str, Any], cur_asset: str) -> tuple[bool, dict[str, Any]]:
            back_labels = ("返回按钮，用于前往上一页", "back", "go back")
            finish_labels = ("完成场景编辑", "finish scene editing", "done editing scene")
            all_back = matching_buttons(cur_snap, back_labels, require_enabled=False)
            enabled_back = matching_buttons(cur_snap, back_labels, require_enabled=True)
            if len(all_back) == 1 and len(enabled_back) == 1:
                back = {**enabled_back[0], "verified_editor": f"flow.google.com/project/{project}/edit/{cur_asset}"}
            elif not all_back:
                # 仅在页面不存在任何返回控件时，才沿用唯一的“完成场景编辑”兜底，绝不因多个/禁用返回按钮误点完成。
                back = button(cur_snap, finish_labels, cur_asset)
            else:
                return False, cur_snap
            if not back:
                return False, cur_snap
            self._click_control(back, not_submitted=False)
            next_snap = self._snapshot(not_submitted=False)
            if _project_route(next_snap) != (project, None):
                return False, next_snap
            return True, next_snap

        # 旧版本只记录详情 ID，首次恢复时仍需从网格核实标题。
        if route[1] and (route[1] != meta.get("verified_asset_id") or not meta.get("verified_tile_id")):
            ok_back, snap = _click_back_to_grid(snap, route[1])
            if not ok_back:
                return None, snap
            route = (project, None)
            pre_download_balance = _valid_balance(_extract_observed_balance(snap))

        before_set = set(before)
        downloaded_set = set(meta.get("downloaded_tile_ids") or ())
        raw_out_count = meta.get("output_count", req.parameters.get("outputCount"))
        is_single_output = isinstance(raw_out_count, int) and not isinstance(raw_out_count, bool) and raw_out_count == 1
        same_title_eligible = (
            req.channel == "flow_video"
            and meta.get("channel") in (None, "flow_video")
            and is_single_output
            and ("outputCount" not in req.parameters or req.parameters.get("outputCount") == 1)
        )
        history_scanned = False
        historical_prior_ids: set[str] = set()
        claimed_assets: set[str] = set()
        history_complete = False

        def _ensure_history_scanned() -> tuple[set[str], set[str], bool]:
            nonlocal history_scanned, historical_prior_ids, claimed_assets, history_complete
            if not history_scanned:
                historical_prior_ids, claimed_assets, history_complete = self._scan_project_attempt_history(
                    project_id=project,
                    current_attempt_id=req.attempt_id,
                    current_channel=meta["channel"] if "channel" in meta else req.channel,
                    current_clicked_at_ns=meta.get("clicked_at_ns"),
                )
                history_scanned = True
            return historical_prior_ids, claimed_assets, history_complete

        def _parse_same_title_tile(tile_id: Any) -> tuple[str, int] | None:
            if not isinstance(tile_id, str):
                return None
            m = _GRID_TILE_ID.fullmatch(tile_id)
            if not m:
                return None
            num = int(m.group(2))
            if num < 2:
                return None
            return f"tile-{m.group(1)}-", num

        selected_tile_id = None
        selected_title: str | None = None
        used_same_title_anchor = False
        used_landed_elimination = False
        if route[1] is None:
            cards = snap["cards"]
            ids = [card["card_id"] for card in cards]
            if len(set(ids)) != len(ids):
                return None, snap
            # 只看本次点击后出现的卡。已确认过成品时，后续镜头即使排在前面也不能替换它。
            new_ids = [cid for cid in ids if cid not in before_set and cid not in downloaded_set]
            if not new_ids:
                return None, snap
            new_id_set = set(new_ids)
            candidates = [
                card for card in cards
                if card["card_id"] in new_id_set
                and card.get("is_grid_tile")
                and card.get("video_thumbnail")
                and meta.get("verified_tile_id") in (None, card["card_id"])
            ]
            if (
                bound_id is None
                and is_single_output
                and ("outputCount" not in req.parameters or req.parameters.get("outputCount") == 1)
                and meta.get("verified_tile_id") is None
                and meta.get("verified_asset_id") is None
                and candidates
            ):
                # 未绑定单产出 x1 无论出现 1 条还是多条可见新视频候选，均用严格更早的同项目已提交记录的 pre_click_card_ids
                # 排除已知旧卡（防目标卡“视频加载失败。”且 video_thumbnail=False 时误认虚拟网格内唯一旧片）；
                # 不修改当前 pre_click_card_ids，不使用事后 verified 字段，排除后必须恰剩 1 条才继续核实完整详情。
                _ensure_history_scanned()
                if historical_prior_ids:
                    candidates = [card for card in candidates if card["card_id"] not in historical_prior_ids]
            if not candidates or (bound_id is None and len(candidates) != 1):
                return None, snap
            exact_matches = [c for c in candidates if bound_id is not None and c["card_id"] == bound_id]
            sw_evidence: dict[str, Any] | None = None
            eliminated_landed_tiles: set[str] = set()
            if (
                not exact_matches
                and bound_id is not None
                and len(candidates) >= 2
                and is_single_output
                and ("outputCount" not in req.parameters or req.parameters.get("outputCount") == 1)
                and meta.get("verified_tile_id") is None
                and meta.get("verified_asset_id") is None
                and meta.get("staged_media_path") is None
                and self._is_pure_text_x1_video_attempt(meta, parameters=req.parameters)
            ):
                # 滑窗交错多候选前置消去：仅消去同项目单产出 x1、已验详情和时长且真实落盘的已认领卡，
                # 同时合并全仓已认领资产防跨单重认；对任何可疑未结案或第三方卡保守不放行。
                sw_evidence = self._scan_sliding_window_project_evidence(
                    project=project,
                    current_attempt_id=req.attempt_id,
                )
                if sw_evidence is not None:
                    claimed_assets.update(sw_evidence["claimed_assets"])
                    candidates, eliminated_landed_tiles, used_landed_elimination = (
                        self._narrow_candidates_with_landed_witnesses(
                            project=project,
                            attempt_id=req.attempt_id,
                            meta=meta,
                            bound_id=bound_id,
                            expected=expected,
                            req_parameters=req.parameters,
                            cards=cards,
                            candidates=candidates,
                            before_set=before_set,
                            sw_evidence=sw_evidence,
                        )
                    )
            interleaved_pair_candidates: list[Mapping[str, Any]] | None = None
            if len(exact_matches) == 1:
                card = exact_matches[0]
            elif not exact_matches and len(candidates) == 1:
                card = candidates[0]
            elif not exact_matches and not is_single_output:
                # 保护旧版多产出测试兼容（未记录 outputCount=1 时仍进入首张再经完整历史与时长复核）。
                card = candidates[0]
            else:
                # 仅当可严格证明 2 张新视频卡唯一属于本项目两条已绑定纯文本 x1 交错镜头时，允许有界只读进入详情核对完整 prompt 历史；
                # 普通无归属/无法证明的多候选仍 0 点击直接返回 None。
                if bound_id is not None and len(candidates) == 2 and is_single_output:
                    if sw_evidence is None:
                        sw_evidence = self._scan_sliding_window_project_evidence(
                            project=project,
                            current_attempt_id=req.attempt_id,
                        )
                    if sw_evidence is not None:
                        claimed_assets.update(sw_evidence["claimed_assets"])
                        interleaved_pair_candidates = self._resolve_interleaved_bound_pair_candidates(
                            project=project,
                            attempt_id=req.attempt_id,
                            meta=meta,
                            bound_id=bound_id,
                            expected=expected,
                            req_parameters=req.parameters,
                            snap=snap,
                            cards=cards,
                            candidates=candidates,
                            historical_prior_ids=historical_prior_ids,
                            downloaded_set=downloaded_set,
                            history_complete=history_complete,
                            sw_evidence=sw_evidence,
                            eliminated_landed_tiles=eliminated_landed_tiles,
                        )
                if not interleaved_pair_candidates:
                    return None, snap
                card = interleaved_pair_candidates[0]

            def _open_card_and_verify_title(
                cur_snap: dict[str, Any], target_card: Mapping[str, Any], *, via_same_title: bool
            ) -> tuple[bool, dict[str, Any], tuple[str, str | None] | None]:
                nonlocal pre_download_balance
                c_title = target_card["name"]
                c_bbox = target_card["bbox"]
                if not _card_center_within_viewport(c_bbox, cur_snap):
                    return False, cur_snap, _project_route(cur_snap)
                if pre_download_balance is None and self._read_pending_video_download() is None:
                    grid_bal, snap_after_bal = self._read_balance_from_account_panel(cur_snap, not_submitted=False)
                    valid_grid_bal = _valid_balance(grid_bal)
                    if valid_grid_bal is not None:
                        pre_download_balance = valid_grid_bal
                    if snap_after_bal is not cur_snap:
                        cur_snap = snap_after_bal
                        if _project_route(cur_snap) != (project, None):
                            return False, cur_snap, _project_route(cur_snap)
                        if via_same_title:
                            rematched = self._match_same_title_top_grid_card(
                                cur_snap.get("cards", []),
                                before_set=before_set,
                                historical_prior_ids=historical_prior_ids,
                                downloaded_set=downloaded_set,
                                require_succeeded_top=True,
                                min_same_title_count=2,
                            )
                            if rematched is None or rematched[0].get("card_id") != target_card["card_id"]:
                                return False, cur_snap, _project_route(cur_snap)
                            refreshed_card = rematched[0]
                        else:
                            refreshed_card = next(
                                (
                                    c
                                    for c in cur_snap.get("cards", [])
                                    if isinstance(c, Mapping)
                                    and c.get("card_id") == target_card["card_id"]
                                    and c.get("name") == c_title
                                    and c.get("is_grid_tile")
                                    and c.get("video_thumbnail")
                                ),
                                None,
                            )
                        if refreshed_card is None:
                            return False, cur_snap, _project_route(cur_snap)
                        c_bbox = refreshed_card["bbox"]
                        if not _card_center_within_viewport(c_bbox, cur_snap):
                            return False, cur_snap, _project_route(cur_snap)
                cx, cy = c_bbox[0] + c_bbox[2] // 2, c_bbox[1] + c_bbox[3] // 2

                def _center_covered(page: Mapping[str, Any]) -> bool:
                    for ctrl in page["controls"]:
                        if ctrl.get("in_grid"):
                            x, y, width, height = ctrl["bbox"]
                            if x <= cx < x + width and y <= cy < y + height:
                                return True
                    return False

                # 点击前先移至安全空白角 (4, 4) 消除残留 hover 浮层自锁；若中心此前被遮挡则重采一次并刷新目标卡 live bbox。
                self._move_mouse(4, 4, not_submitted=False)
                if _center_covered(cur_snap):
                    time.sleep(0.15)
                    cur_snap = self._snapshot(not_submitted=False)
                    if _project_route(cur_snap) != (project, None):
                        return False, cur_snap, _project_route(cur_snap)
                    if via_same_title:
                        rematched_after_hover = self._match_same_title_top_grid_card(
                            cur_snap.get("cards", []),
                            before_set=before_set,
                            historical_prior_ids=historical_prior_ids,
                            downloaded_set=downloaded_set,
                            require_succeeded_top=True,
                            min_same_title_count=2,
                        )
                        if (
                            rematched_after_hover is None
                            or rematched_after_hover[0].get("card_id") != target_card["card_id"]
                            or rematched_after_hover[0].get("bbox") != c_bbox
                        ):
                            return False, cur_snap, _project_route(cur_snap)
                    else:
                        refreshed_after_hover = next(
                            (
                                c
                                for c in cur_snap.get("cards", [])
                                if isinstance(c, Mapping)
                                and c.get("card_id") == target_card["card_id"]
                                and c.get("name") == c_title
                                and c.get("is_grid_tile")
                                and c.get("video_thumbnail")
                            ),
                            None,
                        )
                        if refreshed_after_hover is not None and _valid_positive_bbox(refreshed_after_hover.get("bbox")) is not None:
                            c_bbox = refreshed_after_hover["bbox"]
                            cx, cy = c_bbox[0] + c_bbox[2] // 2, c_bbox[1] + c_bbox[3] // 2
                    if not _card_center_within_viewport(c_bbox, cur_snap) or _center_covered(cur_snap):
                        return False, cur_snap, _project_route(cur_snap)
                self._click_bbox(c_bbox, not_submitted=False)
                deadline = time.monotonic() + FLOW_VIDEO_DETAIL_LOAD_WAIT_S
                hydrating_polls = 0
                cur_route: tuple[str, str | None] | None = None
                while True:
                    cur_snap = self._snapshot(not_submitted=False)
                    cur_route = _project_route(cur_snap)
                    if not cur_route or cur_route[0] != project or time.monotonic() >= deadline:
                        break
                    if cur_route[1] and cur_snap["history_texts"] and not cur_snap.get("doc_busy"):
                        cur_titles = [
                            c["text"]
                            for c in cur_snap["controls"]
                            if c.get("role") == "entry"
                            and str(c.get("name", "")).casefold() in ("可编辑文本", "editable text")
                        ]
                        if cur_titles == [""] and hydrating_polls < 3:
                            hydrating_polls += 1
                        else:
                            break
                    time.sleep(0.2)
                if not cur_route or cur_route[0] != project or not cur_route[1]:
                    return False, cur_snap, cur_route

                titles = [c["text"] for c in cur_snap["controls"] if c["role"] == "entry"
                          and c["name"].casefold() in ("可编辑文本", "editable text")]
                if titles != [c_title]:
                    _emit_stage_diag("detail_title_wait", matched=False, hydrating_polls=hydrating_polls)
                    return False, cur_snap, cur_route
                return True, cur_snap, cur_route

            if interleaved_pair_candidates:
                matched_pair_card: Mapping[str, Any] | None = None
                for pair_idx, pair_cand in enumerate(interleaved_pair_candidates):
                    live_cand = pair_cand
                    if pair_idx > 0:
                        check_auth_and_region_gates(snap, not_submitted=False)
                        live_cand = next(
                            (
                                c
                                for c in snap.get("cards", [])
                                if isinstance(c, Mapping)
                                and c.get("card_id") == pair_cand["card_id"]
                                and c.get("name") == pair_cand["name"]
                                and c.get("is_grid_tile")
                                and c.get("video_thumbnail")
                            ),
                            None,
                        )
                        if live_cand is None:
                            return None, snap
                    ok_open, snap, cur_route = _open_card_and_verify_title(snap, live_cand, via_same_title=False)
                    if not ok_open or not cur_route or not cur_route[1]:
                        return None, snap
                    route = cur_route
                    if (
                        route[1] not in claimed_assets
                        and route[1] != meta.get("source_asset_id")
                        and _editor_history_matches(snap, prompt)
                        and _editor_duration_matches(
                            snap,
                            duration,
                            allow_edit_duration=is_source_video_task,
                            video_mode=video_mode,
                            source_duration_ms=meta.get("source_duration_ms"),
                        )
                    ):
                        matched_pair_card = live_cand
                        break
                    if pair_idx + 1 < len(interleaved_pair_candidates):
                        ok_back, snap = _click_back_to_grid(snap, route[1])
                        if not ok_back:
                            return None, snap
                        route = (project, None)
                if matched_pair_card is None:
                    return None, snap
                selected_tile_id = matched_pair_card["card_id"]
                selected_title = matched_pair_card["name"]
            else:
                title = card["name"]
                title_hash = hashlib.sha256(title.encode()).hexdigest()[:16]
                title_prefix = f"tile-{title_hash}-"
                is_unique_title_card = (
                    bool(title)
                    and card["card_id"] == f"{title_prefix}1"
                    and not any(cid.startswith(title_prefix) for cid in before)
                    and not any(cid.startswith(title_prefix) for cid in historical_prior_ids)
                    and sum(c["name"] == title for c in cards) == 1
                )
                is_already_verified_tile = (
                    bound_id is not None
                    and isinstance(meta.get("verified_asset_id"), str)
                    and bool(meta.get("verified_asset_id"))
                    and meta.get("verified_tile_id") == card["card_id"]
                    and bound_id == card["card_id"]
                    and bool(title)
                )
                if is_already_verified_tile:
                    parsed_verified = _parse_same_title_tile(card["card_id"])
                    if meta.get("verified_via_same_title_anchor") is True or parsed_verified is not None:
                        # 已绑定同名卡从网格重入时同样要求完整历史防重与单产出连续性校验，0 点击拒绝存疑状态。
                        _ensure_history_scanned()
                        if (
                            not same_title_eligible
                            or not history_complete
                            or meta.get("verified_asset_id") in claimed_assets
                            or parsed_verified is None
                            or card["card_id"] in before_set
                            or card["card_id"] in historical_prior_ids
                            or any(cid.startswith(expected[:-1]) for cid in historical_prior_ids)
                        ):
                            return None, snap
                if not is_unique_title_card and not is_already_verified_tile:
                    if used_landed_elimination:
                        return None, snap
                    # 同角色多镜短标题重合时，仅单产出 x1 且历史完整可核、满足严格顶部锚点、连续编号 1..k、
                    # 全部旧同名卡均在锚点下方可见且为无歧义成功视频卡时放行；任何历史残缺或存疑直接 0 点击拒绝。
                    if not (
                        same_title_eligible
                        and len(candidates) == 1
                        and candidates[0] is card
                        and (bound_id is None or bound_id == card["card_id"])
                    ):
                        return None, snap
                    _ensure_history_scanned()
                    if not history_complete:
                        return None, snap
                    if any(cid.startswith(expected[:-1]) for cid in historical_prior_ids):
                        return None, snap
                    matched_top = self._match_same_title_top_grid_card(
                        cards,
                        before_set=before_set,
                        historical_prior_ids=historical_prior_ids,
                        downloaded_set=downloaded_set,
                        require_succeeded_top=True,
                        min_same_title_count=2,
                    )
                    if matched_top is None or matched_top[0] is not card:
                        return None, snap
                    used_same_title_anchor = True
                ok_open, snap, cur_route = _open_card_and_verify_title(
                    snap, card, via_same_title=used_same_title_anchor
                )
                if not ok_open or not cur_route or not cur_route[1]:
                    return None, snap
                route = cur_route
                selected_tile_id = card["card_id"]
                selected_title = title

        if meta.get("source_asset_id") and route[1] == meta.get("source_asset_id"):
            # 严禁把刚上传的原视频当作编辑/延伸后的新成品下载交付。
            return None, snap
        if meta.get("verified_asset_id") not in (None, route[1]):
            return None, snap
        if used_landed_elimination and route[1] in claimed_assets:
            return None, snap
        verified_tile_id = selected_tile_id if selected_tile_id is not None else meta.get("verified_tile_id")
        parsed_same_title = _parse_same_title_tile(verified_tile_id)
        requires_same_title_guards = (
            used_same_title_anchor
            or meta.get("verified_via_same_title_anchor") is True
            or parsed_same_title is not None
        )
        if requires_same_title_guards:
            # 同名放宽场景（无论首次进入详情页还是已停在详情页的下一次 query）均无条件核查完整历史与已认领资产，
            # 绝不因历史残缺或跳过网格而绕过同名防重约束；原唯一标题路径保持既有找回契约不受大历史阻断。
            _ensure_history_scanned()
            if (
                not same_title_eligible
                or not history_complete
                or route[1] in claimed_assets
                or parsed_same_title is None
                or not isinstance(verified_tile_id, str)
                or verified_tile_id in before_set
                or verified_tile_id in historical_prior_ids
                or any(cid.startswith(expected[:-1]) for cid in historical_prior_ids)
            ):
                return None, snap
            st_prefix, st_num = parsed_same_title
            expected_older_ids = {f"{st_prefix}{n}" for n in range(1, st_num)}
            before_same_ids = {cid for cid in before_set if cid.startswith(st_prefix)}
            prior_same_ids = {cid for cid in historical_prior_ids if cid.startswith(st_prefix)}
            if before_same_ids != expected_older_ids or not (prior_same_ids <= expected_older_ids):
                return None, snap
            if selected_tile_id is None:
                detail_titles = [
                    c["text"]
                    for c in snap["controls"]
                    if c["role"] == "entry" and c["name"].casefold() in ("可编辑文本", "editable text")
                ]
                if (
                    len(detail_titles) != 1
                    or not isinstance(detail_titles[0], str)
                    or not detail_titles[0]
                    or detail_titles[0] != detail_titles[0].strip()
                ):
                    return None, snap
                detail_prefix = f"tile-{hashlib.sha256(detail_titles[0].encode('utf-8')).hexdigest()[:16]}-"
                if detail_prefix != st_prefix:
                    return None, snap
                saved_title = meta.get("verified_title")
                if isinstance(saved_title, str) and saved_title and detail_titles[0] != saved_title:
                    return None, snap
        source_duration_ms = meta.get("source_duration_ms")
        if not _editor_history_matches(snap, prompt) or not _editor_duration_matches(
            snap,
            duration,
            allow_edit_duration=is_source_video_task,
            video_mode=video_mode,
            source_duration_ms=source_duration_ms,
        ):
            return None, snap
        observed_editor_duration = snap.get("video_duration_seconds")
        if is_source_video_task and isinstance(observed_editor_duration, int) and not isinstance(observed_editor_duration, bool):
            if meta.get("observed_editor_duration_seconds") != observed_editor_duration:
                meta["observed_editor_duration_seconds"] = observed_editor_duration
                self._save_attempt_meta(req.attempt_id, meta)
        if duration == 15 and "duration_seconds" not in meta:
            meta["duration_seconds"] = duration
            self._save_attempt_meta(req.attempt_id, meta)
        detail_fresh_bal = _valid_balance(_extract_observed_balance(snap))
        if detail_fresh_bal is not None:
            pre_download_balance = detail_fresh_bal

        def _make_shot_balance_record(bal: int | float) -> dict[str, Any]:
            return {
                "attempt_id": req.attempt_id,
                "project_id": project,
                "asset_id": route[1],
                "tile_id": verified_tile_id,
                "balance": bal,
            }

        def _load_saved_shot_balance() -> int | float | None:
            saved = meta.get("verified_download_balance")
            if not isinstance(saved, Mapping):
                return None
            if (
                saved.get("attempt_id") != req.attempt_id
                or saved.get("project_id") != project
                or saved.get("asset_id") != route[1]
                or not isinstance(verified_tile_id, str)
                or not verified_tile_id
                or saved.get("tile_id") != verified_tile_id
            ):
                return None
            return _valid_balance(saved.get("balance"))

        def _persist_shot_balance(bal: int | float | None) -> None:
            valid = _valid_balance(bal)
            if valid is None or not isinstance(verified_tile_id, str) or not verified_tile_id:
                return
            record = _make_shot_balance_record(valid)
            if meta.get("verified_download_balance") != record:
                meta["verified_download_balance"] = record
                self._save_attempt_meta(req.attempt_id, meta)

        if selected_tile_id is not None:
            if bound_id is None:
                # 首次轮询漏过生成中卡，只能在核对唯一新增成品的完整历史与播放器后绑定实际 ID。
                meta.update(task_id=selected_tile_id, is_grid_tile=True)
            meta["verified_asset_id"] = route[1]
            meta["verified_tile_id"] = selected_tile_id
            if used_same_title_anchor:
                meta["verified_via_same_title_anchor"] = True
                if isinstance(selected_title, str) and selected_title:
                    meta["verified_title"] = selected_title
            # 与本单本镜头核验结果原子落盘，避免详情页重查读不到余额时回落为 None 误选收费高清。
            if pre_download_balance is not None:
                meta["verified_download_balance"] = _make_shot_balance_record(pre_download_balance)
            self._save_attempt_meta(req.attempt_id, meta)
        elif pre_download_balance is not None:
            _persist_shot_balance(pre_download_balance)

        editor = f"flow.google.com/project/{project}/edit/{route[1]}"
        pending = self._pending_video_download(req.attempt_id, editor)
        if pending:
            return {"verified_editor": editor, "name": pending["name"], "resume": True}, snap
        if not self._has_video_download_resolution_menu(snap):
            if pre_download_balance is None:
                edit_bal, snap_after_bal = self._read_balance_from_account_panel(snap, not_submitted=False)
                valid_edit_bal = _valid_balance(edit_bal)
                if valid_edit_bal is not None:
                    pre_download_balance = valid_edit_bal
                    _persist_shot_balance(pre_download_balance)
                if snap_after_bal is not snap:
                    snap = snap_after_bal
                    if _project_route(snap) != route:
                        return None, snap
            opened, snap = self._open_video_download_menu(snap, route=route, editor=editor)
            if not opened:
                return None, snap
        # 高清项可能稍后才启用。实测单次 AT-SPI 快照约 3.9~7s，等待窗口与单次快照下限须留足余量，避免 2.5s 提前杀掉慢快照。
        menu_wait_s = min(FLOW_VIDEO_HD_MENU_WAIT_S, max(2.5, float(self._atspi_timeout_s)))
        min_retry_s = min(FLOW_VIDEO_HD_MENU_MIN_SNAPSHOT_S, max(0.75, menu_wait_s * 0.4))
        deadline = time.monotonic() + menu_wait_s
        effective_balance: int | float | None = None
        effective_download_duration = (
            observed_editor_duration
            if is_source_video_task
            and isinstance(observed_editor_duration, int)
            and not isinstance(observed_editor_duration, bool)
            else duration
        )
        for attempt in range(5):
            if (
                _project_route(snap) != route
                or not _editor_duration_matches(
                    snap,
                    duration,
                    allow_edit_duration=is_source_video_task,
                    video_mode=video_mode,
                    source_duration_ms=source_duration_ms,
                )
                or not _editor_history_matches(snap, prompt)
            ):
                return None, snap
            cur_obs_dur = snap.get("video_duration_seconds")
            if is_source_video_task and isinstance(cur_obs_dur, int) and not isinstance(cur_obs_dur, bool):
                effective_download_duration = cur_obs_dur
                if meta.get("observed_editor_duration_seconds") != cur_obs_dur:
                    meta["observed_editor_duration_seconds"] = cur_obs_dur
                    self._save_attempt_meta(req.attempt_id, meta)
            snap_bal = _valid_balance(_extract_observed_balance(snap))
            if snap_bal is not None:
                pre_download_balance = snap_bal
                _persist_shot_balance(pre_download_balance)
            effective_balance = pre_download_balance if pre_download_balance is not None else _load_saved_shot_balance()
            choice, pending_hd = _video_download_options(
                snap["controls"],
                hd_max_credits=hd_max_credits,
                model_id=model_id,
                duration_seconds=effective_download_duration,
                available_balance=effective_balance,
                allow_edit_duration=is_source_video_task,
                video_mode=video_mode,
                source_duration_seconds=duration if is_source_video_task else None,
            )
            if not pending_hd or attempt == 4 or deadline - time.monotonic() < min_retry_s:
                break
            time.sleep(0.3)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None, snap
            if remaining < min_retry_s:
                break
            _emit_stage_diag("video_hd_menu", pending=True, attempt=attempt + 1, timeout_s=remaining)
            snap = self._snapshot(not_submitted=False, timeout_s=remaining)
            check_auth_and_region_gates(snap, not_submitted=False)
        if not choice:
            return None, snap
        snap_bal = _valid_balance(_extract_observed_balance(snap))
        if snap_bal is not None:
            pre_download_balance = snap_bal
            _persist_shot_balance(pre_download_balance)
        effective_balance = pre_download_balance if pre_download_balance is not None else _load_saved_shot_balance()
        result: dict[str, Any] = {
            **choice,
            "verified_editor": editor,
            "duration_seconds": effective_download_duration,
            "download_balance_before": effective_balance,
        }
        if hd_max_credits is not None or is_source_video_task:
            if hd_max_credits is not None:
                result["hd_max_credits"] = hd_max_credits
            policy: dict[str, Any] = {
                "model_id": model_id,
                "duration_seconds": effective_download_duration,
                "download_option": choice.get("download_option"),
            }
            if hd_max_credits is not None:
                policy["hd_max_credits"] = hd_max_credits
            if is_source_video_task:
                policy["allow_edit_duration"] = True
                policy["video_mode"] = video_mode
                policy["source_duration_seconds"] = duration
            if effective_balance is not None:
                policy["available_balance"] = effective_balance
            if choice.get("download_expected_credits") is not None:
                policy["expected_credits"] = choice["download_expected_credits"]
            result["hd_download_policy"] = policy
        return result, snap

    def _verify_unbound_failed_video_card(
        self,
        req: UiQueryRequest,
        snap: dict[str, Any],
        meta: dict[str, Any],
    ) -> tuple[dict[str, Any] | None, dict[str, Any]]:
        """Verify an unbound Flow video failed grid tile via official zero-coordinate '重复使用提示' + live prompt check.

        Only probes a unique new strong-signal failed card strictly before the pre-click anchor on a clean blank
        same-project grid, verifies exact full-prompt SHA-256 within `flow-base-prompt-box`, atomically persists
        verified failure evidence, and clears ONLY the verified unmodified draft/chips via live AT-SPI `press`.
        """
        prompt = req.prompt
        if not isinstance(prompt, str) or not prompt.strip():
            return None, snap
        stripped_prompt = prompt.strip()
        expected_tile_id = _video_tile_id(prompt)
        expected_prompt_sha256 = hashlib.sha256(stripped_prompt.encode("utf-8")).hexdigest()
        expected_stripped_tile_id = _video_tile_id(stripped_prompt)
        before = meta.get("pre_click_card_ids")
        if (
            meta.get("submitted") is not True
            or meta.get("task_id") is not None
            or meta.get("verified_tile_id") is not None
            or meta.get("verified_asset_id") is not None
            or meta.get("staged_media_path") is not None
            or meta.get("pre_click_cards_observed") is not True
            or meta.get("expected_tile_id") != expected_tile_id
            or not isinstance(before, list)
            or not all(isinstance(cid, str) and OPAQUE_ID_RE.fullmatch(cid) for cid in before)
            or any(cid.startswith(expected_tile_id[:-1]) for cid in before)
        ):
            return None, snap

        raw_out_count = meta.get("output_count", req.parameters.get("outputCount"))
        if (
            isinstance(raw_out_count, bool)
            or not isinstance(raw_out_count, int)
            or raw_out_count != 1
            or ("outputCount" in req.parameters and req.parameters.get("outputCount") != 1)
        ):
            return None, snap

        project = meta.get("project_id")
        route = _project_route(snap)
        if not isinstance(project, str) or not project or route != (project, None):
            return None, snap

        box_before = _inspect_prompt_box_state(snap)
        if not box_before["is_blank"]:
            return None, snap

        before_set = set(before)
        downloaded_set = set(meta.get("downloaded_tile_ids") or ())
        historical_prior_ids, _, history_complete = self._scan_project_attempt_history(
            project_id=project,
            current_attempt_id=req.attempt_id,
            current_channel=meta["channel"] if "channel" in meta else req.channel,
            current_clicked_at_ns=meta.get("clicked_at_ns"),
        )
        if any(cid.startswith(expected_tile_id[:-1]) for cid in historical_prior_ids):
            return None, snap

        matched_failed = self._match_same_title_top_grid_card(
            snap.get("cards", ()),
            before_set=before_set,
            historical_prior_ids=historical_prior_ids,
            downloaded_set=downloaded_set,
            require_succeeded_top=False,
            min_same_title_count=1,
        )
        if matched_failed is None:
            return None, snap
        card, title, _ = matched_failed
        card_id = card["card_id"]
        # 同名放宽的失败卡（后缀 >= 2）同样要求历史记录完整可核，无法充分核对时绝不点击复用。
        if not card_id.endswith("-1") and not history_complete:
            return None, snap
        probed_ids = meta.get("probed_failed_card_ids")
        if isinstance(probed_ids, list) and card_id in probed_ids:
            return None, snap
        if not _card_center_within_viewport(card.get("bbox"), snap):
            return None, snap

        fail_code = _classify_strong_failed_grid_tile(card)
        if fail_code not in ("POLICY_BLOCKED", "PROVIDER_REJECTED"):
            return None, snap

        controls = [c for c in snap.get("controls", ()) if isinstance(c, Mapping)]
        reuse_btns: list[Mapping[str, Any]] = []
        for ci in card.get("control_indices", ()):
            if not isinstance(ci, int) or not (0 <= ci < len(controls)):
                continue
            ctrl = controls[ci]
            states = set(ctrl.get("states", ()))
            if (
                ctrl.get("in_grid") is not True
                or ctrl.get("in_menu")
                or ctrl.get("role") not in ("button", "push button")
                or not {"enabled", "sensitive"} <= states
                or ({"hidden", "invisible"} & states)
            ):
                continue
            c_name = str(ctrl.get("name") or "").strip()
            c_desc = str(ctrl.get("description") or "").strip()
            c_text = str(ctrl.get("text") or "").strip(" \n\t\r\ufffc\u200b").lower()
            if (
                c_name.casefold() in _REUSE_PROMPT_LABELS
                and (not c_desc or c_desc.casefold() in _REUSE_PROMPT_LABELS)
                and not any(bad in c_text for bad in _DANGEROUS_TILE_ACTION_MARKERS)
            ):
                reuse_btns.append(ctrl)
        if len(reuse_btns) != 1:
            return None, snap
        reuse_btn = reuse_btns[0]

        # 复用前严格排除 edit/extend、first_frame/last_frame 及不支持或前后不一致的媒体输入，
        # 避免复用后出现无法通过“清除提示”清空的槽位；归属不明一律不点击。
        if req.channel != "flow_video" or meta.get("channel") not in (None, "flow_video"):
            return None, snap
        if any(
            meta.get(k) is not None
            for k in ("video_mode", "source_video_sha256", "source_asset_id", "source_duration_ms")
        ):
            return None, snap
        if not isinstance(req.parameters, Mapping):
            return None, snap
        if (
            req.parameters.get("hasFirstFrame")
            or req.parameters.get("hasLastFrame")
            or req.parameters.get("referenceImageCount")
        ):
            return None, snap
        try:
            image_inputs, req_video_mode, req_source_sha = normalize_flow_video_media_parameters(dict(req.parameters))
        except ValueError:
            return None, snap
        if req_video_mode is not None or req_source_sha is not None:
            return None, snap
        if image_inputs is not None and not all(item.get("role") == "reference" for item in image_inputs):
            return None, snap

        raw_meta_imgs = meta.get("attached_images")
        meta_imgs: list[tuple[str, str]] | None = None
        if raw_meta_imgs is not None:
            if not isinstance(raw_meta_imgs, list) or len(raw_meta_imgs) > MAX_REFERENCE_IMAGES:
                return None, snap
            parsed_meta_imgs: list[tuple[str, str]] = []
            for item in raw_meta_imgs:
                if not isinstance(item, Mapping):
                    return None, snap
                role = item.get("role")
                sha = item.get("sha256")
                if role != "reference" or not isinstance(sha, str) or not SHA256_HEX_RE.fullmatch(sha):
                    return None, snap
                parsed_meta_imgs.append((role, sha))
            meta_imgs = parsed_meta_imgs

        req_imgs = [(item["role"], item["sha256"]) for item in image_inputs] if image_inputs is not None else None
        if req_imgs is not None and meta_imgs is not None:
            if req_imgs != meta_imgs:
                return None, snap
            expected_max_chips = len(req_imgs)
        elif meta_imgs is not None:
            if len(meta_imgs) > 0:
                return None, snap
            expected_max_chips = 0
        elif req_imgs is not None:
            return None, snap
        else:
            expected_max_chips = 0

        reuse_res = self._run_atspi(
            "reuse_failed_card_prompt",
            project,
            card_id,
            title,
            str(int(reuse_btn["index"])),
            str(reuse_btn["name"]).strip(),
            not_submitted=False,
        )
        if reuse_res.get("action_attempted"):
            # 只要实际触发了“重复使用提示”动作，立刻原子登记该卡 ID，避免后续轮询重复点击同一张卡。
            prior_probed = [cid for cid in (meta.get("probed_failed_card_ids") or ()) if isinstance(cid, str)]
            if card_id not in prior_probed:
                prior_probed.append(card_id)
                meta["probed_failed_card_ids"] = prior_probed[-32:]
                self._save_attempt_meta(req.attempt_id, meta)
        if not reuse_res.get("do_action"):
            return None, snap

        deadline = time.monotonic() + 3.0
        box_after: dict[str, Any] | None = None
        stable_partial_key: tuple[str, int] | None = None
        stable_partial_polls = 0
        stable_partial_since: float | None = None
        while True:
            snap = self._snapshot(not_submitted=False)
            if _project_route(snap) != (project, None):
                return None, snap
            box_after = _inspect_prompt_box_state(snap)
            if box_after["has_blocking_overlay"]:
                return None, snap
            entry_after = box_after["entry"]
            if entry_after is not None and entry_after.get("has_draft") is True:
                got_sha = entry_after.get("draft_sha256")
                got_tile_id = entry_after.get("draft_tile_id")
                got_chips = int(box_after["chip_count"])
                got_chip_named = int(box_after["chip_named_count"])
                got_clears = box_after["clear_buttons"]
                exact_prompt = got_sha == expected_prompt_sha256 and got_tile_id == expected_stripped_tile_id
                clean_box = (
                    exact_prompt
                    and not box_after["other_draft_present"]
                    and box_after["remove_slot_count"] == 0
                    and len(got_clears) == 1
                    and got_chip_named == got_chips
                    and 0 <= got_chips <= expected_max_chips
                )
                # 严禁用 or bool(got_clears) 短路：必须正文哈希精确、唯一清除提示、chip_named_count == got_chips，
                # 且带图场景等到 got_chips == expected_max_chips 才提前退出，避免正文先到、素材子图后到时漏等。
                if clean_box and got_chips == expected_max_chips:
                    break
                if got_sha is not None and got_sha != expected_prompt_sha256:
                    break
                if clean_box and got_chips < expected_max_chips:
                    cur_partial_key = (expected_prompt_sha256, got_chips)
                    if cur_partial_key == stable_partial_key:
                        stable_partial_polls += 1
                    else:
                        stable_partial_key = cur_partial_key
                        stable_partial_polls = 1
                        stable_partial_since = time.monotonic()
                else:
                    stable_partial_key = None
                    stable_partial_polls = 0
                    stable_partial_since = None
            else:
                stable_partial_key = None
                stable_partial_polls = 0
                stable_partial_since = None
            if time.monotonic() >= deadline:
                break
            time.sleep(0.15)

        if box_after is None or box_after["has_blocking_overlay"] or box_after["other_draft_present"]:
            return None, snap
        entry_after = box_after["entry"]
        if entry_after is None or entry_after.get("has_draft") is not True:
            return None, snap
        if (
            entry_after.get("draft_sha256") != expected_prompt_sha256
            or entry_after.get("draft_tile_id") != expected_stripped_tile_id
        ):
            return None, snap
        observed_chips = int(box_after["chip_count"])
        if (
            not (0 <= observed_chips <= expected_max_chips)
            or box_after["chip_named_count"] != observed_chips
            or box_after["remove_slot_count"] > 0
            or len(box_after["clear_buttons"]) != 1
        ):
            return None, snap
        # 带图单在官方确未回填全部芯片时，须在完整等待窗口后连续多帧稳定才采信，避免半加载状态误用旧芯片数清理。
        if observed_chips < expected_max_chips:
            if (
                stable_partial_key != (expected_prompt_sha256, observed_chips)
                or stable_partial_polls < 2
                or stable_partial_since is None
                or (time.monotonic() - stable_partial_since) < 0.45
            ):
                return None, snap

        cur_grid_cards = [c for c in snap.get("cards", ()) if isinstance(c, Mapping) and c.get("is_grid_tile") is True]
        if (
            not cur_grid_cards
            or cur_grid_cards[0].get("card_id") != card_id
            or str(cur_grid_cards[0].get("name") or "").strip() != title
            or cur_grid_cards[0].get("video_thumbnail") is not False
            or _classify_strong_failed_grid_tile(cur_grid_cards[0]) != fail_code
        ):
            return None, snap

        # 完整原提示已精确核实：先原子落盘失败证据，再尝试清理本次带出的原样草稿与芯片。
        meta["task_id"] = card_id
        meta["is_grid_tile"] = True
        meta["verified_failure"] = {
            "attempt_id": req.attempt_id,
            "project_id": project,
            "card_id": card_id,
            "code": fail_code,
            "expected_tile_id": expected_tile_id,
            "prompt_sha256": expected_prompt_sha256,
            "verified_via": "reuse_prompt",
            "verified_at_ns": time.time_ns(),
        }
        self._save_attempt_meta(req.attempt_id, meta)

        clear_btn = box_after["clear_buttons"][0]
        clear_res = self._run_atspi(
            "clear_reused_prompt",
            project,
            expected_prompt_sha256,
            str(observed_chips),
            str(clear_btn["name"]).strip(),
            not_submitted=False,
        )
        if clear_res.get("do_action"):
            clear_deadline = time.monotonic() + 2.5
            while True:
                snap = self._snapshot(not_submitted=False)
                if _project_route(snap) != (project, None):
                    break
                if _inspect_prompt_box_state(snap)["is_blank"] or time.monotonic() >= clear_deadline:
                    break
                time.sleep(0.15)

        return {"state": "failed", "code": fail_code, "download_controls": []}, snap

    def query(self, req: UiQueryRequest) -> UiTaskResult:
        meta_record = self._load_attempt_meta(req.attempt_id)
        if req.channel == "flow_video" and meta_record:
            pending = self._read_pending_video_download()
            owns_download = pending is not None and pending["attempt_id"] == req.attempt_id
            saved_duration = meta_record.get("duration_seconds", 8)
            is_edit_task = meta_record.get("video_mode") in ("edit", "extend")
            if ((req.task_id and meta_record.get("task_id") not in (None, req.task_id))
                    or (req.prompt and meta_record.get("expected_tile_id") not in (None, _video_tile_id(req.prompt)))
                    or (req.parameters.get("durationSeconds", saved_duration) != saved_duration
                        and (owns_download or "duration_seconds" in meta_record or meta_record.get("staged_media_path")))
                    or ("hdMaxCredits" in req.parameters and (
                        _parse_hd_max_credits(
                            req.parameters.get("hdMaxCredits"),
                            duration_seconds=saved_duration,
                            allow_edit_duration=is_edit_task,
                        ) is None
                        or ("hd_max_credits" in meta_record
                            and _parse_hd_max_credits(
                                req.parameters.get("hdMaxCredits"),
                                duration_seconds=saved_duration,
                                allow_edit_duration=is_edit_task,
                            ) != meta_record.get("hd_max_credits"))
                    ))):
                return UiTaskResult(state="unknown", task_id=meta_record.get("task_id"), not_submitted=False)
            verified_fail = _load_verified_failure(
                meta_record,
                attempt_id=req.attempt_id,
                explicit_task_id=req.task_id,
                prompt=req.prompt,
            )
            if verified_fail is not None:
                return UiTaskResult(
                    state="failed",
                    task_id=verified_fail["card_id"],
                    credits_quoted=meta_record.get("credits_quoted"),
                    credits_spent=None,
                    observed_balance_before=meta_record.get("observed_balance_before"),
                    observed_balance_after=meta_record.get("observed_balance_after"),
                    code=verified_fail["code"],
                    not_submitted=False,
                )
            if owns_download:
                self._recover_moved_video(pending, meta_record, output_dir=req.output_dir, prompt=req.prompt)
                if meta_record.get("staged_media_path") is None:
                    short_res = self._short_query_confirmed_hd_pending(req, pending, meta_record)
                    if short_res is not None:
                        return short_res
            elif meta_record.get("verified_asset_id"):
                raw = self._video_raw_dir(req.attempt_id, req.output_dir)
                saved = meta_record.get("staged_media_path")
                allowed = {str(raw / f"receipt_{req.attempt_id}{ext}") for ext in (".mp4", ".webm")}
                if saved is None and self._video_stage_candidate(raw):
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
                if saved is not None and (not isinstance(saved, str) or saved not in allowed or pathlib.Path(saved).is_symlink()):
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
        if meta_record is not None and isinstance(meta_record.get("staged_media_path"), str):
            staged = pathlib.Path(meta_record["staged_media_path"])
            if staged.is_file():
                if req.channel == "flow_music" and staged.is_symlink():
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
                return UiTaskResult(
                    state="succeeded",
                    task_id=req.task_id or meta_record.get("task_id"),
                    credits_quoted=meta_record.get("credits_quoted"),
                    credits_spent=meta_record.get("credits_spent"),
                    observed_balance_after=meta_record.get("observed_balance_after"),
                    observed_balance_before=meta_record.get("observed_balance_before"),
                    download_option=meta_record.get("download_option_code"),
                    download_balance_before=meta_record.get("download_balance_before"),
                    media_path=staged,
                    content_type=meta_record.get("content_type"),
                    not_submitted=False,
                )
            if req.channel == "flow_video":
                # 已完成过下载但暂存文件缺失时，refetch 绝不重新点击下载菜单。
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
            if req.channel == "flow_music" and meta_record.get("music_mode") == "side_chat":
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)

        if meta_record is not None and any(k in meta_record for k in _PENDING_PROBE_META_KEYS):
            staged_path, content_type = self._recover_pending_probe_stage(
                attempt_id=req.attempt_id,
                channel=req.channel,
                output_dir=req.output_dir,
                parameters=req.parameters,
                task_id=req.task_id,
                meta_record=meta_record,
            )
            return UiTaskResult(
                state="succeeded",
                task_id=req.task_id or meta_record.get("task_id"),
                credits_quoted=meta_record.get("credits_quoted"),
                credits_spent=meta_record.get("credits_spent"),
                observed_balance_after=meta_record.get("observed_balance_after"),
                observed_balance_before=meta_record.get("observed_balance_before"),
                download_option=meta_record.get("download_option_code"),
                download_balance_before=meta_record.get("download_balance_before"),
                media_path=staged_path,
                content_type=content_type,
                not_submitted=False,
            )

        if req.channel == "flow_music" and meta_record is not None and meta_record.get("music_mode") == "side_chat":
            return self._query_flow_music_side_chat(req, meta_record)

        project_id = meta_record.get("project_id") if meta_record else None
        snap = self._navigate_to_channel(
            req.channel,
            preserve_if_same_origin=True,
            not_submitted=False,
            expected_project_id=project_id if req.channel == "flow_video" else None,
            attempt_id=req.attempt_id,
        )
        if snap.get("file_dialogs"):
            task_id = req.task_id or (meta_record.get("task_id") if meta_record else None)
            return UiTaskResult(state="unknown", task_id=task_id, not_submitted=False)
        check_auth_and_region_gates(snap, not_submitted=False)
        obs_after = _extract_observed_balance(snap)

        route = _project_route(snap)
        task_id = req.task_id or (meta_record.get("task_id") if meta_record else None)
        if req.channel == "flow_video" and project_id != (route[0] if route else None):
            return UiTaskResult(state="unknown", task_id=task_id, not_submitted=False)
        bound_id, target_card = self._resolve_bound_card(
            snap,
            attempt_id=req.attempt_id,
            explicit_task_id=req.task_id,
            meta_record=meta_record,
        )
        obs_before = meta_record.get("observed_balance_before") if meta_record is not None else req.meta.get("observedBalanceBefore")
        credits_quoted = meta_record.get("credits_quoted") if meta_record is not None else req.meta.get("creditsQuoted")
        c_status = (
            self._receipt_status(target_card, snap, req.channel, req.parameters, prompt=req.prompt)
            if target_card is not None
            else None
        )
        # 卡改名后，旧记录只能通过原 pending ID 的格式进入详情核验。
        grid_binding = meta_record.get("is_grid_tile") if meta_record else None
        if target_card is None and grid_binding is None and bound_id:
            grid_binding = _GRID_TILE_ID.fullmatch(bound_id) is not None
        if req.channel == "flow_video" and not project_id and (
            grid_binding or (target_card and target_card.get("is_grid_tile"))
        ):
            return UiTaskResult(state="unknown", task_id=bound_id, not_submitted=False)
        if target_card is not None:
            if grid_binding and not target_card.get("is_grid_tile"):
                return UiTaskResult(state="unknown", task_id=bound_id, not_submitted=False)
            grid_binding = target_card.get("is_grid_tile") and target_card.get("video_thumbnail")
        if req.channel == "flow_video" and meta_record and project_id and (
            (bound_id and grid_binding) or (not bound_id and meta_record.get("expected_tile_id"))
        ):
            choice, snap = self._renamed_video_download(req, snap, meta_record, bound_id)
            bound_id = meta_record.get("task_id") or bound_id
            if obs_after is None:
                obs_after = _extract_observed_balance(snap)
            c_status = {"state": "succeeded", "code": None, "download_controls": [choice]} if choice else None
            if c_status is None and bound_id is None:
                failed_status, snap = self._verify_unbound_failed_video_card(req, snap, meta_record)
                bound_id = meta_record.get("task_id") or bound_id
                if obs_after is None:
                    obs_after = _extract_observed_balance(snap)
                if failed_status is not None:
                    c_status = failed_status
        if req.channel == "flow_music" and meta_record and meta_record.get("music_title"):
            if self._music_page(snap) != meta_record.get("music_page"):
                return UiTaskResult(state="unknown", task_id=bound_id, not_submitted=False)
            title = meta_record["music_title"]
            if any(text in (f'Creating "{title}"...', f"Generating {title}...") for text in snap["texts"]):
                return UiTaskResult(
                    state="submitted", task_id=bound_id, observed_balance_before=obs_before, not_submitted=False,
                )
            song, snap = self._music_take_download(snap, title, meta_record["requested_format"])
            c_status = {"state": "succeeded", "download_controls": [song]} if song else None
        if c_status is None:
            # 历史查询看到的页面告警可能来自其他提交。
            page_fail = meta_record.get("submit_page_failure_code") if meta_record is not None else None
            if isinstance(page_fail, str):
                if obs_after is None:
                    obs_after, snap = self._read_balance_from_account_panel(snap, not_submitted=False)
                if meta_record is not None and obs_after is not None:
                    meta_record["observed_balance_after"] = obs_after
                    self._save_attempt_meta(req.attempt_id, meta_record)
                return UiTaskResult(
                    state="failed",
                    task_id=bound_id,
                    credits_quoted=credits_quoted,
                    observed_balance_before=obs_before,
                    observed_balance_after=obs_after,
                    code=page_fail,
                    not_submitted=False,
                )
            return UiTaskResult(
                state="unknown",
                task_id=bound_id,
                observed_balance_after=obs_after,
                not_submitted=False,
            )

        if c_status["state"] == "succeeded" and c_status["download_controls"]:
            is_editor_download = req.channel == "flow_video" and bool(c_status["download_controls"][0].get("verified_editor"))
            # 详情页点击下载前看到的余额属于 download_balance_before，不得充当下载后的 observed_balance_after。
            if is_editor_download:
                obs_after = None
            try:
                staged_path, content_type = self._download_bound_card_to_output_dir(
                    download_controls=c_status["download_controls"],
                    output_dir=req.output_dir,
                    attempt_id=req.attempt_id,
                    channel=req.channel,
                    verified_prompt=req.prompt,
                    editor_meta=meta_record,
                    allow_pending_hd_return=is_editor_download,
                )
            except self._PendingHdDownloadInProgress as in_progress:
                return self._build_pending_hd_submitted_result(
                    req,
                    in_progress.pending,
                    meta_record or {},
                    bound_id=bound_id,
                    credits_quoted=credits_quoted,
                    obs_before=obs_before,
                )
            if meta_record is not None:
                meta_record["staged_media_path"] = str(staged_path)
                meta_record["content_type"] = content_type
                meta_record["observed_balance_after"] = obs_after
                self._save_attempt_meta(req.attempt_id, meta_record)
            if obs_after is None:
                route_after = _project_route(snap)
                if req.channel == "flow_video" and obs_before is not None and route_after is not None and route_after[1]:
                    snap = self._return_from_asset_detail_to_project_grid(
                        snap, project_id=route_after[0], not_submitted=False
                    )
                if (not is_editor_download) or (route_after is not None and _project_route(snap) == (route_after[0], None)):
                    obs_after, snap = self._read_balance_from_account_panel(
                        snap, not_submitted=False, refresh_before_click=True
                    )
                if meta_record is not None and obs_after is not None:
                    meta_record["observed_balance_after"] = obs_after
                    self._save_attempt_meta(req.attempt_id, meta_record)
            return UiTaskResult(
                state="succeeded",
                task_id=bound_id,
                credits_quoted=credits_quoted,
                observed_balance_before=obs_before,
                observed_balance_after=obs_after,
                download_option=meta_record.get("download_option_code") if meta_record is not None else None,
                download_balance_before=meta_record.get("download_balance_before") if meta_record is not None else None,
                media_path=staged_path,
                content_type=content_type,
                not_submitted=False,
            )

        flow_video_stage: str | None = None
        if (
            req.channel == "flow_video"
            and target_card is not None
            and target_card.get("is_grid_tile") is True
            and c_status["state"] == "submitted"
            and not self._has_explicit_independent_generating_status(
                self._extract_grid_tile_status_texts(target_card, prompt=req.prompt)
            )
        ):
            # 禁止 prompt 自带字样（如正文含 generating/生成中）在无页面独立状态时触发 submitted。
            c_status = {"state": "unknown", "code": None, "download_controls": []}
        if (
            req.channel == "flow_video"
            and c_status["state"] in ("submitted", "unknown")
            and self._is_verified_generating_bound_grid_tile(
                snap,
                target_card,
                meta_record,
                bound_id,
                attempt_id=req.attempt_id,
                prompt=req.prompt,
                parameters=req.parameters,
            )
        ):
            c_status = {"state": "submitted", "code": None, "download_controls": []}
            flow_video_stage = "generating_bound"

        if c_status["state"] == "failed":
            failed_snap = snap
            if obs_after is None:
                obs_after, snap = self._read_balance_from_account_panel(snap, not_submitted=False)
            self._persist_confirmed_bound_card_failure(
                attempt_id=req.attempt_id,
                channel=req.channel,
                meta_record=meta_record,
                bound_id=bound_id,
                target_card=target_card,
                snap=failed_snap,
                c_status=c_status,
                obs_after=obs_after,
                source="query",
                prompt=req.prompt,
            )

        return UiTaskResult(
            state=c_status["state"],
            task_id=bound_id,
            credits_quoted=credits_quoted,
            observed_balance_before=obs_before,
            observed_balance_after=obs_after,
            code=c_status["code"],
            not_submitted=False,
            flow_video_stage=flow_video_stage,
        )

    def cancel(self, req: UiCancelRequest) -> UiTaskResult:
        """Attempt provably safe cancellation only; never re-submit and never claim post-submit refund."""
        meta_record = self._load_attempt_meta(req.attempt_id)
        if req.channel == "flow_video" and meta_record is not None:
            verified_fail = _load_verified_failure(
                meta_record,
                attempt_id=req.attempt_id,
                explicit_task_id=req.task_id,
                prompt=None,
            )
            if verified_fail is not None:
                return UiTaskResult(
                    state="failed",
                    task_id=verified_fail["card_id"],
                    credits_quoted=meta_record.get("credits_quoted"),
                    credits_spent=None,
                    observed_balance_before=meta_record.get("observed_balance_before"),
                    observed_balance_after=meta_record.get("observed_balance_after"),
                    code=verified_fail["code"],
                    not_submitted=False,
                )
        output_dir = self._media_root / req.attempt_id / "raw"
        raw_params = req.meta.get("parameters")
        parameters: dict[str, Any] = dict(raw_params) if isinstance(raw_params, dict) else {}
        if (
            req.channel == "flow_music"
            and "format" not in parameters
            and meta_record is not None
            and isinstance(meta_record.get("requested_format"), str)
        ):
            parameters["format"] = meta_record["requested_format"]

        if meta_record is not None and any(k in meta_record for k in _PENDING_PROBE_META_KEYS):
            staged_path, content_type = self._recover_pending_probe_stage(
                attempt_id=req.attempt_id,
                channel=req.channel,
                output_dir=output_dir,
                parameters=parameters,
                task_id=req.task_id,
                meta_record=meta_record,
            )
            return UiTaskResult(
                state="succeeded",
                task_id=req.task_id or meta_record.get("task_id"),
                credits_quoted=meta_record.get("credits_quoted"),
                credits_spent=meta_record.get("credits_spent"),
                observed_balance_after=meta_record.get("observed_balance_after"),
                observed_balance_before=meta_record.get("observed_balance_before"),
                download_option=meta_record.get("download_option_code"),
                download_balance_before=meta_record.get("download_balance_before"),
                media_path=staged_path,
                content_type=content_type,
                not_submitted=False,
            )

        try:
            self._guard_active_hd_pending_before_navigation(attempt_id=req.attempt_id, not_submitted=False)
        except UiDriverError:
            return UiTaskResult(
                state="unknown",
                task_id=req.task_id or (meta_record.get("task_id") if meta_record else None),
                credits_quoted=meta_record.get("credits_quoted") if meta_record else req.meta.get("creditsQuoted"),
                observed_balance_before=meta_record.get("observed_balance_before") if meta_record else req.meta.get("observedBalanceBefore"),
                code="CANCEL_UNSAFE",
                not_submitted=False,
            )

        if (
            req.channel == "flow_music"
            and meta_record is not None
            and meta_record.get("music_mode") == "side_chat"
        ):
            if isinstance(meta_record.get("staged_media_path"), str):
                staged = pathlib.Path(meta_record["staged_media_path"])
                if staged.is_file() and not staged.is_symlink():
                    return UiTaskResult(
                        state="succeeded",
                        task_id=req.task_id or meta_record.get("task_id"),
                        credits_quoted=meta_record.get("credits_quoted"),
                        observed_balance_before=meta_record.get("observed_balance_before"),
                        observed_balance_after=meta_record.get("observed_balance_after"),
                        media_path=staged,
                        content_type=meta_record.get("content_type"),
                        not_submitted=False,
                    )
            probe = self._query_flow_music_side_chat(
                UiQueryRequest(
                    attempt_id=req.attempt_id,
                    channel=req.channel,
                    unit=req.unit,
                    model_id=str(meta_record.get("model_id") or "flow-lyria"),
                    parameters=parameters,
                    task_id=req.task_id,
                    output_dir=output_dir,
                    meta=req.meta,
                ),
                meta_record,
            )
            if probe.state in ("succeeded", "failed"):
                return probe
            return UiTaskResult(
                state=probe.state,
                task_id=probe.task_id,
                credits_quoted=probe.credits_quoted,
                observed_balance_before=probe.observed_balance_before,
                observed_balance_after=probe.observed_balance_after,
                code="CANCEL_UNSAFE",
                not_submitted=False,
            )

        project_id = meta_record.get("project_id") if meta_record else None
        snap = self._navigate_to_channel(
            req.channel,
            preserve_if_same_origin=True,
            not_submitted=False,
            expected_project_id=project_id if req.channel == "flow_video" else None,
            attempt_id=req.attempt_id,
        )
        if snap.get("file_dialogs"):
            task_id = req.task_id or (meta_record.get("task_id") if meta_record else None)
            return UiTaskResult(state="unknown", task_id=task_id, code="CANCEL_UNSAFE", not_submitted=False)
        check_auth_and_region_gates(snap, not_submitted=False)
        obs_after = _extract_observed_balance(snap)
        obs_before = meta_record.get("observed_balance_before") if meta_record is not None else req.meta.get("observedBalanceBefore")
        credits_quoted = meta_record.get("credits_quoted") if meta_record is not None else req.meta.get("creditsQuoted")
        bound_id, target_card = self._resolve_bound_card(
            snap,
            attempt_id=req.attempt_id,
            explicit_task_id=req.task_id,
            meta_record=meta_record,
        )
        if target_card is not None:
            c_status = self._receipt_status(target_card, snap, req.channel, parameters)
            if c_status["state"] == "succeeded" and c_status["download_controls"]:
                staged_path, content_type = self._download_bound_card_to_output_dir(
                    download_controls=c_status["download_controls"],
                    output_dir=output_dir,
                    attempt_id=req.attempt_id,
                    channel=req.channel,
                )
                if meta_record is not None:
                    meta_record["staged_media_path"] = str(staged_path)
                    meta_record["content_type"] = content_type
                    if credits_quoted is not None and meta_record.get("credits_quoted") is None:
                        meta_record["credits_quoted"] = credits_quoted
                    if obs_before is not None and meta_record.get("observed_balance_before") is None:
                        meta_record["observed_balance_before"] = obs_before
                    meta_record["observed_balance_after"] = obs_after
                    self._save_attempt_meta(req.attempt_id, meta_record)
                if obs_after is None:
                    route_after = _project_route(snap)
                    if req.channel == "flow_video" and obs_before is not None and route_after is not None and route_after[1]:
                        snap = self._return_from_asset_detail_to_project_grid(
                            snap, project_id=route_after[0], not_submitted=False
                        )
                    obs_after, snap = self._read_balance_from_account_panel(
                        snap, not_submitted=False, refresh_before_click=True
                    )
                    if meta_record is not None and obs_after is not None:
                        meta_record["observed_balance_after"] = obs_after
                        self._save_attempt_meta(req.attempt_id, meta_record)
                return UiTaskResult(
                    state="succeeded",
                    task_id=bound_id,
                    credits_quoted=credits_quoted,
                    observed_balance_before=obs_before,
                    observed_balance_after=obs_after,
                    media_path=staged_path,
                    content_type=content_type,
                    not_submitted=False,
                )
            if c_status["state"] == "failed":
                failed_snap = snap
                if obs_after is None:
                    obs_after, snap = self._read_balance_from_account_panel(snap, not_submitted=False)
                self._persist_confirmed_bound_card_failure(
                    attempt_id=req.attempt_id,
                    channel=req.channel,
                    meta_record=meta_record,
                    bound_id=bound_id,
                    target_card=target_card,
                    snap=failed_snap,
                    c_status=c_status,
                    obs_after=obs_after,
                    source="cancel",
                )
                return UiTaskResult(
                    state="failed",
                    task_id=bound_id,
                    credits_quoted=credits_quoted,
                    observed_balance_before=obs_before,
                    observed_balance_after=obs_after,
                    code=c_status["code"],
                    not_submitted=False,
                )
            return UiTaskResult(
                state=c_status["state"],
                task_id=bound_id,
                credits_quoted=credits_quoted,
                observed_balance_before=obs_before,
                observed_balance_after=obs_after,
                code="CANCEL_UNSAFE",
                not_submitted=False,
            )

        return UiTaskResult(
            state="unknown",
            task_id=bound_id,
            credits_quoted=credits_quoted,
            observed_balance_before=obs_before,
            observed_balance_after=obs_after,
            code="CANCEL_UNSAFE",
            not_submitted=False,
        )


def create_driver(
    *,
    state_dir: pathlib.Path,
    media_root: pathlib.Path,
    profile: str = DEFAULT_PROFILE,
) -> FlowUiDriver:
    """Production driver factory loaded by `scripts/flow_browser_api.py` (`load_real_ui_driver`).

    Strictly binds official Google Flow (`https://flow.google.com/`) and Flow Music
    (`https://www.flowmusic.app/`) with zero env/request URL overrides.
    """
    return OfficialFlowUiDriver(
        state_dir=state_dir,
        media_root=media_root,
        profile=profile,
        channel_urls=PRODUCTION_CHANNEL_URLS,
    )


sys.modules.setdefault("scripts.flow_browser_ui", sys.modules[__name__])
sys.modules.setdefault("flow_browser_ui", sys.modules[__name__])
