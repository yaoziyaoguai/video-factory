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

from collections.abc import Mapping
import hashlib
import inspect
import json
import math
import os
import pathlib
import re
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
    OPAQUE_ID_RE,
    FlowUiDriver,
    UiCancelRequest,
    UiDriverError,
    UiQueryRequest,
    UiQuoteRequest,
    UiQuoteResult,
    UiSubmitRequest,
    UiTaskResult,
)
from scripts.flow_browser_p0 import (  # noqa: E402
    DEFAULT_PROFILE,
    FLOW_MUSIC_URL,
    FLOW_VIDEO_URL,
    browser_main_pids,
    detect_browser,
    resolve_home,
    resolve_profile_dir,
    verify_mix_ready_audio,
)
from scripts.ultra_media_common import (  # noqa: E402
    MediaValidationError,
    sha256_file,
    verify_media_file,
)

PRODUCTION_CHANNEL_URLS: dict[str, str] = {
    "flow_video": FLOW_VIDEO_URL,
    "flow_music": FLOW_MUSIC_URL,
}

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
_POLICY_BLOCKED_MARKERS: tuple[str, ...] = (
    "violates our policy",
    "policy violation",
    "blocked by safety",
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


def _video_duration_slider(controls: list[dict], output_count: int) -> dict | None:
    # 写入前在同一棵树复核原生视频弹层；详情播放器、网格及智能体设置不能充当时长控件。
    sliders = [c for c in controls if c.get("role") == "slider" and not c.get("in_grid")]
    if len(sliders) != 1:
        return None
    slider = sliders[0]
    if (slider.get("name", "").casefold() not in ("时长", "duration")
            or slider.get("tag") != "input" or slider.get("in_menu")
            or not {"enabled", "focusable"} <= set(slider.get("states", []))):
        return None
    checked = {
        c.get("name", "").strip().casefold() for c in controls
        if not c.get("in_grid") and c.get("role") in ("radio button", "toggle button")
        and {"checked", "pressed", "selected"} & set(c.get("states", []))
    }
    if (not checked.intersection(("视频", "video")) or checked.intersection(("flow 智能体", "flow agent"))
            or any(c.get("role") == "radio button" and c.get("name", "").casefold() in ("图片", "image")
                   and "checked" in c.get("states", []) for c in controls)
            or not any(n == "720p" or n.startswith("720p ") for n in checked) or f"x{output_count}" not in checked):
        return None
    return slider


def _video_download_options(controls: list[dict]) -> tuple[dict | None, bool]:
    # 只查当前选项自己的完整说明和子树。4K 兄弟项的费用不属于 1080p 或原片。
    items = [c for c in controls if c.get("role") == "menu item" and c.get("in_menu") and not c.get("in_grid")]
    pending_hd = False
    for size, labels in _VIDEO_DOWNLOAD_OPTIONS:
        matching = [c for c in items if c.get("name", "").strip().casefold().startswith(size)]
        if len(matching) != 1:
            continue
        item = matching[0]
        name = item["name"].strip().casefold()
        children = item.get("menu_texts", [])
        if name not in labels or not isinstance(children, list):
            continue
        text = item.get("text", "")
        suffix = name.split(" ", 1)[1]
        allowed = ("", name, size, suffix, "免费", "free", "0 点", "0 credits")
        fields = (item.get("description", ""), *children, *item.get("menu_extra_texts", ()))
        if not isinstance(text, str) or not all(isinstance(t, str) and t.strip().casefold() in allowed for t in fields):
            continue
        text = text.strip().casefold()
        if size == "1080p" and text != name:
            # 复合控件的占位符不能证明标签，须由该项完整子树独立还原。
            parts = [t.strip().casefold() for t in children if t.strip().casefold() in (name, size, suffix)]
            if text not in ("", "\ufffc") or parts not in ([name], [size, suffix]):
                continue
        elif text not in allowed:
            continue
        if {"enabled", "sensitive"} <= set(item.get("states", [])):
            return item, pending_hd
        if size == "1080p":
            pending_hd = True
    return None, pending_hd


# 容器内由系统 /usr/bin/python3 (含 apt python3-pyatspi) 运行的无障碍树快照与真实可见控件点击桥。
_ATSPI_HELPER_SCRIPT = r"""
import hashlib
import json
import re
import sys
import pyatspi
from gi.repository import GLib

_VIDEO_DOWNLOAD_OPTIONS = """ + repr(_VIDEO_DOWNLOAD_OPTIONS) + r"""

RECEIPT_LABELS = """ + repr(_RECEIPT_LABELS) + r"""
_KNOWN_RECEIPT_PRICE = re.compile(""" + repr(_KNOWN_RECEIPT_PRICE.pattern) + r""", re.IGNORECASE)
_RECEIPT_FEE_HINT = re.compile(""" + repr(_RECEIPT_FEE_HINT.pattern) + r""", re.IGNORECASE)
""" + inspect.getsource(_receipt_has_unassigned_fee) + r"""
""" + inspect.getsource(_video_duration_slider) + r"""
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

def select_target_frame():
    frames = find_chromium_frames()
    if not frames:
        return None, []
    target = frames[0]
    for win in frames:
        if "active" in node_states(win):
            target = win
            break
    return target, frames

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

def walk(acc, depth, max_depth, out_texts, out_texts_set, out_controls, out_cards, address_holder, in_doc, history="", editable=False, in_menu=False, edit_document=False, inside_grid=False):
    # 后序聚合 DOM 子树并剪枝非必要 D-Bus IPC，既保障重页快照速度，又避免内层 div 抢走卡片按钮或外层合并兄弟卡片。
    if acc is None or depth > max_depth:
        return [], [], False, ""
    try:
        role = acc.getRoleName()
    except Exception:
        return [], [], False, ""

    now_in_doc = in_doc
    if not in_doc:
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
                    )
            return [], [], False, ""
    elif role == "document web":
        states = node_states(acc)
        if "showing" not in states:
            return [], [], False, ""

    if role == "document web":
        edit_document = not in_doc and re.fullmatch(
            r"(?:https://)?flow\.google\.com/project/[A-Za-z0-9_-]+/edit/[A-Za-z0-9_-]+/?(?:[?#][^\s]*)?",
            address_holder["url"],
        ) is not None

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
    in_grid = inside_grid or is_grid_tile
    thumbnails_before = address_holder["thumbnail_count"]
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

        if (role == "image" and name.casefold() in ("生成的视频缩略图", "generated video thumbnail")) or (
            inside_grid and role == "video" and name.casefold() in ("生成的视频", "generated video")
            and node_attrs(acc).get("tag") == "video"
        ):
            address_holder["thumbnail_count"] += 1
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
            if role in ("entry", "text") and "multi line" in states:
                ctrl_obj["has_draft"] = entry_has_visible_draft(acc)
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
                now_in_doc, history, editable, in_menu, edit_document, in_grid,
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

    if role == "menu item" and in_menu and not in_grid:
        ctrl_obj["menu_texts"] = receipt_texts(acc, max_depth - depth, (), menu_item=ctrl_obj)
        # 首次遍历看到的额外说明也必须合规，但不能替复核时已消失的子节点作证。
        ctrl_obj["menu_extra_texts"] = [t for t in sub_texts if t not in (name, txt, desc)]

    if role in JOIN_CONTAINER_ROLES and len(direct_static_texts) >= 2:
        joined = " ".join(direct_static_texts)
        if (edit_document and not history and not editable and role == "section"
                and address_holder["player_video_count"] > player_videos_before
                and "editor-area" in attrs.get("class", "").split()
                and (timeline := re.fullmatch(
                    r"(?:当前时间[：:]\s*\d{2}:\d{2}:\d{2}\s+总时长[：:]|Current time:\s*\d{2}:\d{2}:\d{2}\s+Total duration:)\s*00:(08|15):00",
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

def find_control_by_index(acc, depth, max_depth, in_doc, target_idx, counter, require_menu=False, in_menu=False, verified_editor=False):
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
    try:
        count = min(acc.childCount, 250)
    except Exception:
        count = 0
    for i in range(count):
        try:
            child = acc.getChildAtIndex(i)
        except Exception:
            continue
        found = find_control_by_index(child, depth + 1, max_depth, now_in_doc, target_idx, counter, require_menu, in_menu, verified_editor)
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

def collect(live_controls=None):
    target, frames = select_target_frame()
    if target is None:
        return None
    # 同时记录是否存在打开的文件选择对话框窗口（用于首尾帧/参考图本地文件选择）
    dialog_titles = [
        (w.name or "").strip()
        for w in frames
        if w is not target and any(k in (w.name or "").lower() for k in ("open", "file", "upload", "打开", "选择"))
    ]
    texts, texts_set, controls, cards = [], set(), [], []
    holder = {"url": "", "doc_title": "", "has_doc": False, "doc_busy": False, "addr_found": False, "addr_bbox": [0, 0, 0, 0]}
    holder.update(card_roots=[], live_controls=live_controls, thumbnail_count=0, history_texts=[], player_durations=[], player_video_count=0)
    walk(target, 0, 28, texts, texts_set, controls, cards, holder, False)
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
    return {
        "window_title": (target.name or "").strip(),
        "doc_title": holder["doc_title"],
        "has_document": holder["has_doc"],
        "doc_busy": holder["doc_busy"],
        "address_url": holder["url"],
        "address_bbox": holder["addr_bbox"],
        "file_dialogs": dialog_titles,
        "texts": texts,
        "controls": controls,
        "cards": cards,
        "history_texts": holder["history_texts"],
        "video_duration_seconds": duration,
        "eight_seconds": duration == 8,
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

def main():
    cmd = sys.argv[1]
    if cmd == "snapshot":
        snap = collect()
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
    if cmd == "download_receipt":
        print(json.dumps({"ok": True, "do_action": activate_receipt(*sys.argv[2:])}))
        return 0
    if cmd == "set_video_duration":
        expected_url, index, current, requested, count = sys.argv[2:]
        live = []
        page = collect(live)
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
        if len(sys.argv) != 5:
            print(json.dumps({"ok": False, "reason": "BAD_ARGS"}))
            return 1
        step_kind = sys.argv[2].strip()
        idx = int(sys.argv[3])
        expected_pid = sys.argv[4].strip()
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
    if cmd == "act":
        idx = int(sys.argv[2])
        mode = sys.argv[3]
        target, _ = select_target_frame()
        if target is None:
            print(json.dumps({"ok": False, "reason": "NO_CHROMIUM_WINDOW"}))
            return 1
        verified_editor = mode == "click" and len(sys.argv) in (7, 8)
        music_menu = (verified_editor and sys.argv[4] == "menu item" and sys.argv[5] in ("Download", "MP3", "WAV")
                      and re.fullmatch(r"(?:www\.)?flowmusic\.app/session/[\w-]+", sys.argv[6]))
        video_menu = verified_editor and sys.argv[4] == "menu item" and not music_menu
        if video_menu:
            live = []
            page = collect(live)
            choice, _ = _video_download_options(page["controls"]) if page else (None, False)
            editor = re.split(r"[?#]", page["address_url"], maxsplit=1)[0].removeprefix("https://").rstrip("/") if page else ""
            acc = live[idx] if (choice and choice["index"] == idx and choice["name"] == sys.argv[5]
                                and editor == sys.argv[6] and (len(sys.argv) == 7
                                    or str(page["video_duration_seconds"]) == sys.argv[7])) else None
        else:
            acc = None if idx < 0 else find_control_by_index(target, 0, 28, False, idx, [0], verified_editor=verified_editor)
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
                if page != sys.argv[6] or (acc.getRoleName(), acc.name) != tuple(sys.argv[4:6]):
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


def _find_settings_trigger_button(controls: list[Mapping[str, Any]]) -> tuple[Mapping[str, Any] | None, bool]:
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
        if any(bad in desc_low for bad in ("查看设置", "view settings", "account", "账号")):
            continue
        if any(bad in full_low for bad in ("智能体", "agent", "默认设置", "default video settings", "default image settings", "default settings")):
            continue
        if any(bad in label_low for bad in ("generate", "create", "download", "chrome", "开始生成")):
            continue
        if "设置触发器" in name_low or "settings trigger" in name_low:
            return ctrl, True
        if ({"has popup", "expandable"} & states) and _TRIGGER_MODE_SUMMARY_RE.search(text_raw):
            return ctrl, True

    # 2) 兼容内联合成页的 Settings 展开按钮（严禁误把智能体设置/视频默认设置当成视频设置）
    for ctrl in controls:
        if ctrl.get("role") not in ("button", "push button", "toggle button"):
            continue
        if "enabled" not in ctrl.get("states", []):
            continue
        name_low = str(ctrl.get("name", "")).strip().lower()
        text_low = str(ctrl.get("text", "")).strip().lower()
        desc_low = str(ctrl.get("description", "")).strip().lower()
        label_low = f"{name_low} {text_low} {desc_low}"
        if any(bad in desc_low for bad in ("查看设置", "view settings", "account", "账号", "添加素材", "更多选项")):
            continue
        if any(bad in label_low for bad in ("智能体", "agent", "默认设置", "default video settings", "default image settings", "default settings")):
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
            )
        ):
            continue
        if any(kw in label_low for kw in ("settings", "model", "tune", "options", "设置", "参数", "模型")):
            return ctrl, False
    return None, False


def _is_settings_popover_open(snap: Mapping[str, Any]) -> bool:
    # 智能体设置 -> 视频默认设置 内部同样带有模型与画幅/数量单选，绝不可误判为原生提示框设置弹层。
    if _has_flow_agent_settings_panel(snap):
        return False
    controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
    if _find_pressed_flow_agent_toggles(controls):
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


def _editor_duration_matches(snap: Mapping[str, Any], duration: int) -> bool:
    # 老版快照只有八秒布尔证据，不能把缺少证据解释成十五秒。
    observed = snap.get("video_duration_seconds", 8 if snap.get("eight_seconds") is True else None)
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
    host = parsed.netloc.lower()
    path = parsed.path.lower()
    return (
        host == "accounts.google.com"
        or host.endswith(".accounts.google.com")
        or "/servicelogin" in path
        or "/signin" in path
    )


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

    has_prompt_entry = bool(_find_matching_prompt_entries(controls))
    non_disclaimer_lower = _STATIC_RECAPTCHA_DISCLAIMER_RE.sub("", joined_lower)
    if "recaptcha" in non_disclaimer_lower and not has_prompt_entry:
        raise UiDriverError("AUTH_REQUIRED", not_submitted=not_submitted)

    has_login_cta = any(
        c.get("role") in ("button", "push button", "link")
        and any(
            kw in f"{c.get('name', '')} {c.get('text', '')}".lower()
            for kw in ("sign in", "log in", "sign in with google", "get started", "create with google flow", "登录")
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
        download_timeout_s: float = 60.0,
        atspi_timeout_s: float = 20.0,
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
        self._cached_chrome_pid: int | None = None

    def _channel_url(self, channel: str) -> str:
        if channel not in self._urls:
            raise UiDriverError("INVALID_INPUT", not_submitted=True)
        return self._urls[channel]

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

    def _run_atspi(self, *args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
        try:
            proc = subprocess.run(
                [self._atspi_python, "-c", _ATSPI_HELPER_SCRIPT, *args],
                capture_output=True,
                text=True,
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

    def _snapshot(self, *, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
        self._ensure_browser_alive(not_submitted=not_submitted)
        if timeout_s is not None:
            return self._run_atspi("snapshot", not_submitted=not_submitted, timeout_s=timeout_s)
        return self._run_atspi("snapshot", not_submitted=not_submitted)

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
        try:
            subprocess.run(
                ["xdotool", "key", "--clearmodifiers", key],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=self._ui_env(),
                timeout=5,
                check=True,
            )
        except (subprocess.SubprocessError, OSError) as exc:
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted) from exc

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
            res = self._run_atspi(
                "act", str(ctrl["index"]), "click", ctrl["role"], ctrl["name"], ctrl["verified_editor"],
                *duration_args, not_submitted=False,
            )
            if not res.get("do_action"):
                if (res.get("action_attempted") is False and ctrl["role"] == "menu item"
                        and ctrl["verified_editor"].startswith("flow.google.com/project/")):
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
                raise UiDriverError("BROWSER_UNAVAILABLE", state="unknown", not_submitted=False)
            return
        res = self._run_atspi("act", str(int(ctrl["index"])), "click", not_submitted=not_submitted)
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
            result = self._run_atspi(
                "set_video_duration", url, str(slider["index"]), str(observed), str(requested), str(output_count),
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
    ) -> tuple[dict[str, Any], str]:
        # 前置拦截：若弹层内已有选中态模型控件命中 Lite 或停用/退役标签，立即关闭弹层并拒绝
        for ctrl in snap.get("controls", []):
            if not isinstance(ctrl, Mapping):
                continue
            states = set(ctrl.get("states", []))
            if not ({"selected", "checked", "pressed"} & states):
                continue
            label = f"{ctrl.get('name', '')} {ctrl.get('text', '')}".strip()
            low = label.lower()
            if any(k in low for k in ("omni", "veo", "lyria")) and _is_disallowed_model_label(low):
                self._close_settings_popover(snap, not_submitted=True)
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        model_btn = _find_model_family_button([c for c in snap.get("controls", []) if isinstance(c, Mapping)])
        if model_btn is None:
            self._close_settings_popover(snap, not_submitted=True)
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        self._click_control(model_btn, not_submitted=True)

        def _model_menu_items(cur_snap: Mapping[str, Any]) -> list[Mapping[str, Any]]:
            items: list[Mapping[str, Any]] = []
            for c in cur_snap.get("controls", []):
                if not isinstance(c, Mapping) or c.get("role") != "menu item":
                    continue
                low = f"{c.get('name', '')} {c.get('text', '')}".strip().lower()
                if any(k in low for k in ("omni", "veo", "lyria")):
                    items.append(c)
            return items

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
            if "enabled" not in states or "showing" not in states:
                continue
            label = f"{item.get('name', '')} {item.get('text', '')}".strip()
            low = label.lower()
            if _is_disallowed_model_label(low):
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
                        for kw in ("返回按钮", "返回上一页", "go back", "back to project", "返回")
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

        def _announcement_only(cur_snap: Mapping[str, Any]) -> bool:
            raw_texts = [t.strip().lower() for t in cur_snap.get("texts", []) if isinstance(t, str) and t.strip()]
            controls = [c for c in cur_snap.get("controls", []) if isinstance(c, Mapping)]
            joined = " ".join(raw_texts + [str(c.get("name", "")).lower() for c in controls])
            if any(
                kw in joined
                for kw in (
                    "sign in", "password", "payment", "billing", "subscribe",
                    "terms", "privacy policy", "consent", "accept", "agree",
                    "登录", "密码", "付款", "订阅", "购买", "条款", "同意", "授权", "隐私政策",
                )
            ):
                return False
            # 若工作台输入区已可直接编辑，说明当前并非阻塞性公告浮层。
            if any(c.get("role") in ("entry", "text") and "editable" in c.get("states", []) for c in controls):
                return False
            return True

        def _click_modal_btn(ctrl: Mapping[str, Any]) -> None:
            bbox = ctrl.get("bbox")
            if isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0:
                self._click_bbox(bbox, not_submitted=not_submitted)
                return
            self._click_control(ctrl, not_submitted=not_submitted)

        for _ in range(6):
            if not _announcement_only(snap):
                return snap
            buttons = [
                c
                for c in snap.get("controls", [])
                if isinstance(c, Mapping)
                and c.get("role") in ("button", "push button")
                and "enabled" in c.get("states", [])
            ]
            text_set = {t.strip().casefold() for t in snap.get("texts", []) if isinstance(t, str)}
            names = {str(c.get("name", "")).strip().casefold() for c in buttons}
            if _project_route(snap) and names in ({"查看所有更新日志", "开始使用"}, {"view all updates", "get started"}):
                # 从成片详情返回后，新版公告可能只有两个按钮。只按 Esc，不执行“开始使用”。
                self._press_escape(not_submitted=not_submitted)
                time.sleep(0.4)
                return self._snapshot(not_submitted=not_submitted)
            if not ({"最新资讯", "更新日志"} <= text_set or {"what's new", "changelog"} <= text_set):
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
    ) -> dict[str, Any]:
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
        project_only = False
        if preserve_if_same_origin and _snap_on_target(snap) and _snap_ready(snap):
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
                return snap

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
                        return ready
                    if not project_only and not clicked_bbox and has_valid_bbox and (time.monotonic() - tab_start) >= 0.6:
                        self._click_bbox(bbox, not_submitted=not_submitted)
                        clicked_bbox = True
            if project_only:
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=not_submitted)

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
        last_snap = snap
        while time.monotonic() < deadline:
            time.sleep(0.35)
            last_snap = self._snapshot(not_submitted=not_submitted)
            raw_last_url = last_snap.get("address_url")
            cur = raw_last_url if isinstance(raw_last_url, str) else ""
            if (
                last_snap.get("has_document")
                and (_snap_on_target(last_snap) or _is_google_auth_url(cur))
            ):
                if not last_snap.get("doc_busy") and (len(last_snap.get("texts", [])) >= 1 or _is_google_auth_url(cur)):
                    return self._dismiss_whats_new_modal(
                        _exit_detail_if_needed(last_snap), channel=channel, not_submitted=not_submitted
                    )
                if (time.monotonic() - nav_start) >= 1.5 and _snap_ready(last_snap):
                    return self._dismiss_whats_new_modal(
                        _exit_detail_if_needed(last_snap), channel=channel, not_submitted=not_submitted
                    )
        raw_final_url = last_snap.get("address_url")
        final_url = raw_final_url if isinstance(raw_final_url, str) else ""
        if (
            not last_snap.get("has_document")
            or not _snap_ready(last_snap)
            or not (_snap_on_target(last_snap) or _is_google_auth_url(final_url))
        ):
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
        return self._dismiss_whats_new_modal(
            _exit_detail_if_needed(last_snap), channel=channel, not_submitted=not_submitted
        )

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
            if saw_flow_agent and not _has_unpressed_flow_agent_toggle(cur_ctrls):
                return False
            if not _find_matching_prompt_entries(cur_ctrls):
                return False
            trig_btn, is_pop_trig = _find_settings_trigger_button(cur_ctrls)
            return trig_btn is not None and (is_pop_trig or not saw_flow_agent)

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
            res = self._run_atspi(
                "recover_flow_video_panel",
                step_kind,
                str(int(candidates[0]["index"])),
                project_id,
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
        if channel == "flow_video":
            snap = self._recover_native_video_project_mode(snap, not_submitted=True)

        def has_model_option(cur_snap: Mapping[str, Any]) -> bool:
            all_text = "\n".join(str(t).lower() for t in cur_snap.get("texts", []))
            return any(want in all_text for want in acceptable_models)

        controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
        if channel == "flow_music" and any(
            c.get("role") in ("button", "push button", "toggle button")
            and "enabled" in c.get("states", [])
            and str(c.get("name", "")).strip().lower() in ("chat settings", "toggle compose panel")
            for c in controls
        ):
            snap, verified_model_label = self._prepare_flow_music_producer_ui(
                snap,
                model_id=model_id,
                parameters=parameters,
            )
            return snap, verified_model_label, False

        is_popover = _is_settings_popover_open(snap)
        if not is_popover:
            settings_btn, is_popover_trigger = _find_settings_trigger_button(controls)
            if is_popover_trigger and settings_btn is not None:
                is_popover = True
                self._click_control(settings_btn, not_submitted=True)
                deadline = time.monotonic() + 1.6
                first_poll = True
                while True:
                    if not first_poll:
                        time.sleep(0.15)
                    first_poll = False
                    snap = self._snapshot(not_submitted=True)
                    if _is_settings_popover_open(snap) or time.monotonic() >= deadline:
                        break
                if not _is_settings_popover_open(snap):
                    raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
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
                snap, verified_model_label = self._select_model_from_family_menu(
                    snap,
                    acceptable_models=acceptable_models,
                )
                if channel == "flow_video" and model_id == "omni-flash-1.2":
                    sig_deadline = time.monotonic() + 0.9
                    while not _matches_omni_12_flash_popover_signature(snap):
                        if time.monotonic() >= sig_deadline:
                            self._close_settings_popover(snap, not_submitted=True)
                            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                        time.sleep(0.15)
                        snap = self._snapshot(not_submitted=True)
            else:
                verified_model_label = verify_active_model_in_snapshot(snap, channel=channel, model_id=model_id)

            if channel == "flow_video":
                aspect = parameters.get("aspectRatio")
                if isinstance(aspect, str) and aspect.strip():
                    aspect_low = aspect.strip().lower()
                    cur_controls = [c for c in snap.get("controls", []) if isinstance(c, Mapping)]
                    has_aspect_group = any(
                        c.get("role") in ("radio button", "toggle button")
                        and str(c.get("name", "")).strip() in ("16:9", "9:16")
                        for c in cur_controls
                    )
                    snap, matched_aspect = self._click_radio_and_wait_checked(
                        snap,
                        lambda c: c.get("role") in ("radio button", "toggle button")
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
                        c.get("role") in ("radio button", "toggle button")
                        and any(
                            str(c.get("name", "")).strip().lower() == r
                            or str(c.get("name", "")).strip().lower().startswith(f"{r} ")
                            for r in ("360p", "720p", "1080p")
                        )
                        for c in cur_controls
                    )
                    snap, matched_res = self._click_radio_and_wait_checked(
                        snap,
                        lambda c: c.get("role") in ("radio button", "toggle button")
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
                c.get("role") in ("radio button", "toggle button")
                and _EXACT_OUTPUT_X_RE.match(str(c.get("name", "")).strip()) is not None
                for c in cur_controls
            )
            if has_x_group:
                def _match_output_x(ctrl: Mapping[str, Any]) -> bool:
                    if ctrl.get("role") not in ("radio button", "toggle button") or "enabled" not in ctrl.get("states", []):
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
        self, snap: dict[str, Any], *, timeout_s: float = 2.5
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
        if len(candidates) != 1 or any(c["role"] == "menu item" for c in snap["controls"]):
            return None, snap
        before = set(snap["texts"])
        action = candidates[0]
        for name in ("Download", fmt.upper()):
            self._click_control({**action, "verified_editor": page}, not_submitted=False)
            deadline = time.monotonic() + 2
            while True:
                time.sleep(.2)
                snap = self._snapshot(not_submitted=False)
                options = eligible(snap, "menu item", name)
                if options or time.monotonic() >= deadline:
                    break
            if (self._music_page(snap) != page or len(options) != 1
                    or _receipt_has_unassigned_fee(list(set(snap["texts"]) - before))
                    or options[0].get("description") or options[0].get("text", "") not in ("", "\ufffc", name)):
                self._press_escape(not_submitted=False)
                return None, self._snapshot(not_submitted=False)
            action = options[0]
            if name == "Download" and "expandable" not in action["states"]:
                return None, snap
        return {**action, "verified_editor": page, "format": fmt}, snap

    def _enter_prompt(
        self,
        snap: Mapping[str, Any],
        prompt: str,
        *,
        allow_music_title: str | None = None,
    ) -> dict[str, Any]:
        cur_snap: Mapping[str, Any] = snap
        for attempt in range(3):
            check_auth_and_region_gates(cur_snap, not_submitted=True)
            entry = self._find_prompt_entry(cur_snap)
            if not _is_editable_entry_verified_blank(entry) or _has_non_empty_user_draft(cur_snap, allow_music_title=allow_music_title):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            expected_name = str(entry.get("name", "")).strip()
            focus_res = self._run_atspi("act", str(int(entry["index"])), "focus", "require_blank", not_submitted=True)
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
            refreshed_entry = self._find_prompt_entry(refreshed)
            if not _is_editable_entry_verified_blank(refreshed_entry) or _has_non_empty_user_draft(refreshed, allow_music_title=allow_music_title):
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            if int(refreshed_entry["index"]) != int(entry["index"]) or str(refreshed_entry.get("name", "")).strip() != expected_name:
                if attempt < 2:
                    cur_snap = refreshed
                    continue
                raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
            self._paste_text(prompt, not_submitted=True)
            time.sleep(0.15)
            post_paste = self._snapshot(not_submitted=True)
            check_auth_and_region_gates(post_paste, not_submitted=True)
            return post_paste
        raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

    def _receipt_status(
        self, card: Mapping[str, Any], snap: Mapping[str, Any], channel: str, parameters: Mapping[str, Any],
    ) -> dict[str, Any]:
        url = snap.get("address_url", "")
        formats = ("mp4", "webm") if channel == "flow_video" else (parameters.get("format"),)
        expected_url = self._urls[channel]
        same_scheme = "://" not in url or urllib.parse.urlsplit(url).scheme == urllib.parse.urlsplit(expected_url).scheme
        return inspect_card_status(
            card, snap["controls"], formats=tuple(fmt for fmt in formats if fmt in _RECEIPT_LABELS),
            page_url=url if same_scheme and _url_matches_channel(url, expected_url) else "",
        )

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
        facts = verify_media_file(path, "video")
        if any(digest is not None and digest != facts["sha256"] for digest in (captured, recorded)):
            raise MediaValidationError("Unexpected Flow video digest")
        # 容器尾部可能含 AAC 填充，按交付层同一容差核对。下载标签不能证明文件尺寸。
        if (facts["mime_type"] != content_type or duration not in (8, 15)
                or not facts.get("width") or not facts.get("height") or not facts.get("duration_ms")
                or abs(facts["duration_ms"] - duration * 1000) > 250):
            raise MediaValidationError("Unexpected Flow video")
        if path != staged:
            os.chmod(path, 0o600)
            path.replace(staged)
        downloaded = list(meta.get("downloaded_tile_ids") or ())
        if meta["verified_tile_id"] not in downloaded:
            downloaded.append(meta["verified_tile_id"])
        meta.update(staged_media_path=str(staged), content_type=content_type, downloaded_tile_ids=downloaded,
                    download_sha256=facts["sha256"], download_facts={k: facts[k] for k in ("width", "height", "duration_ms")})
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
        except MediaValidationError as exc:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown") from exc
        return staged, owner["content_type"]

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

    def _recover_stalled_video_download(
        self, attempt_id: str, editor: str, prompt: str, before: Mapping[str, tuple[int, int, int]],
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

        # 多次等待超时才刷新一次原详情页，仍须核验原成品和任务时长。
        snap = self._snapshot(not_submitted=False)
        if _project_route(snap) != (project, asset) or not _editor_duration_matches(snap, meta.get("duration_seconds", 8)):
            return
        if not _editor_history_matches(snap, prompt) or not _video_receipt_matches(meta, prompt):
            return
        for ctrl in snap.get("controls", []):
            states = set(ctrl.get("states", []))
            if {"focused", "editable"} <= states or ctrl.get("in_menu"):
                return
            if "multi line" in states and str(ctrl.get("text", "")).strip(" \n\t\ufffc\u200b"):
                return
        if any(re.search("正在下载|下载中|downloading", t, re.I) for t in snap.get("texts", []) if isinstance(t, str)):
            return
        if self._snapshot_browser_downloads() != before:
            return
        self._save_attempt_meta(attempt_id, {**meta, "download_reloaded": True})
        self._press_key("ctrl+r", not_submitted=False)

    def _download_bound_card_to_output_dir(
        self,
        *,
        download_controls: list[Mapping[str, Any]],
        output_dir: pathlib.Path,
        attempt_id: str,
        channel: str,
        verified_prompt: str | None = None,
        editor_meta: dict[str, Any] | None = None,
    ) -> tuple[pathlib.Path, str]:
        """Trigger download strictly from the bound card's control and move the resulting file into `output_dir`."""
        (chosen,) = download_controls
        if "receipt_id" not in chosen and "verified_editor" not in chosen:
            raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
        editor = chosen.get("verified_editor") if channel == "flow_video" else None
        pending = self._pending_video_download(attempt_id, editor) if channel == "flow_video" else None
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
        if pending:
            before = {name: tuple(sig) for name, sig in pending["before"].items()}
        else:
            if editor:
                if chosen.get("resume") or any(name.endswith((".crdownload", ".part", ".tmp")) for name in before):
                    raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)
                # 账号锁只涵盖单次调用。先登记共享目录的归属，超时、进程重启或点击回执丢失后仍只等原下载。
                pending = {
                    "attempt_id": attempt_id, "editor": editor, "name": chosen["name"], "before": before,
                    "capture_sha256": None,
                }
                self._save_private_json(self._pending_video_path, pending)
            try:
                self._click_control(chosen, not_submitted=False)
            except UiDriverError as err:
                if editor and err.code == "MEDIA_UNAVAILABLE":
                    # 只有桥接器明确未调用 doAction 才能释放这次下载。
                    self._pending_video_path.unlink()
                raise

        allowed_exts = ("." + chosen["format"],) if "receipt_id" in chosen or channel == "flow_music" else (".mp4", ".webm")
        captured: pathlib.Path | None = None
        deadline = time.monotonic() + self._download_timeout_s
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
                raise UiDriverError("CONFLICT", not_submitted=False)
            if len(changed) == 1:
                cand = changed[0]
                s1 = cand.stat().st_size
                time.sleep(0.15)
                if cand.is_file():
                    s2 = cand.stat().st_size
                    if s1 > 0 and s1 == s2 and (not editor or self._snapshot_browser_downloads() == after):
                        captured = cand
                        break

        if captured is None or not captured.is_file():
            if (channel == "flow_video" and chosen.get("verified_editor") and verified_prompt and captured is None
                    and not any(name.endswith((".crdownload", ".part", ".tmp")) for name in before)
                    and self._snapshot_browser_downloads() == before):
                self._recover_stalled_video_download(attempt_id, chosen["verified_editor"], verified_prompt, before)
            raise UiDriverError("MEDIA_UNAVAILABLE", not_submitted=False)

        ext = captured.suffix.lower()
        content_type = _CONTENT_TYPE_BY_EXT.get((channel, ext))
        if content_type is None:
            raise UiDriverError("MEDIA_UNAVAILABLE", not_submitted=False)

        staged = output_dir / f"receipt_{attempt_id}{ext}"
        tmp_staged = output_dir / f".receipt_{attempt_id}{ext}.tmp"
        if editor:
            if (not pending or not editor_meta or captured.is_symlink() or captured.stat().st_nlink != 1
                    or self._video_stage_candidate(self._video_raw_dir(attempt_id, output_dir))):
                raise UiDriverError("MEDIA_UNAVAILABLE", state="unknown")
            # 跨卷移动可能中途退出。先记录完整源文件摘要，重启后也能辨认完整的临时文件。
            pending["capture_sha256"] = sha256_file(captured)
            self._save_private_json(self._pending_video_path, pending)
        shutil.move(str(captured), str(tmp_staged))
        os.chmod(tmp_staged, 0o600)
        tmp_staged.replace(staged)

        try:
            if pending is not None and editor_meta is not None:
                self._finish_editor_video(pending, editor_meta, staged, staged)
            elif channel == "flow_video":
                verify_media_file(staged, "video")
            else:
                verify_mix_ready_audio(staged)
        except MediaValidationError as exc:
            staged.unlink(missing_ok=True)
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

    # --- FlowUiDriver 4-Method Contract -------------------------------------------------------

    def quote(self, req: UiQuoteRequest) -> UiQuoteResult:
        if req.channel not in CHANNEL_TO_UNIT or not (1 <= req.output_count <= 8) or not req.prompt.strip():
            raise UiDriverError("INVALID_INPUT", not_submitted=True)
        # 核价前同步拦截首尾帧与人物/场景参考图，绝不先按纯文本核价等到提交再失败，更不静默丢图降级。
        if (
            req.parameters.get("hasFirstFrame")
            or req.parameters.get("hasLastFrame")
            or req.parameters.get("referenceImageCount")
        ):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        snap = self._navigate_to_channel(req.channel, preserve_if_same_origin=True, not_submitted=True)
        snap, verified_model_label, is_popover = self._ensure_settings_and_apply_parameters(
            snap,
            channel=req.channel,
            model_id=req.model_id,
            parameters=req.parameters,
            output_count=req.output_count,
        )
        try:
            parsed = extract_verifiable_quote(
                snap,
                channel=req.channel,
                model_id=req.model_id,
                verified_model_label=verified_model_label,
            )
        finally:
            if is_popover:
                snap = self._close_settings_popover(snap, not_submitted=True)

        actual_outputs = parsed["observed_output_count"] if parsed["observed_output_count"] is not None else req.output_count
        if not (1 <= actual_outputs <= 8):
            raise UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)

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

        # 尚无官方可见证据能把每个所选文件与实名槽位对应，拒绝在该草稿上上传或生成。
        if (req.image_paths or req.parameters.get("hasFirstFrame") or req.parameters.get("hasLastFrame")
                or req.parameters.get("referenceImageCount")):
            raise UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)

        snap = self._navigate_to_channel(req.channel, preserve_if_same_origin=True, not_submitted=True)
        expected_tile_id = _video_tile_id(req.prompt) if req.channel == "flow_video" else None
        if expected_tile_id and _project_route(snap):
            _checked_pre_click_card_ids(snap, expected_tile_id, req.prompt)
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
                live_quote = extract_verifiable_quote(
                    snap,
                    channel=req.channel,
                    model_id=req.model_id,
                    verified_model_label=verified_model_label,
                )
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
            snap = self._enter_prompt(snap, req.prompt, **enter_kwargs)
        else:
            snap = self._enter_prompt(snap, req.prompt, **enter_kwargs)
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

        gen_btn, snap = self._wait_for_generate_button(snap, timeout_s=2.5)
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
        if music_title:
            meta_record["music_title"] = music_title
            meta_record["music_page"] = self._music_page(snap)
        project = _project_route(snap)
        if project and project[1] is None:
            meta_record["project_id"] = project[0]
        check_auth_and_region_gates(snap, not_submitted=True)
        # 点击前先持久化尝试状态：一旦发出点击，任何异常都绝不再返回 not_submitted=True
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
            if req.channel == "flow_video":
                post_project = _project_route(post_snap)
                if meta_record.get("project_id") and post_project != (meta_record["project_id"], None):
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

        c_status = self._receipt_status(target_card, post_snap, req.channel, req.parameters)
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
            if obs_after is None:
                obs_after, post_snap = self._read_balance_from_account_panel(post_snap, not_submitted=False)
            if obs_after is not None:
                meta_record["observed_balance_after"] = obs_after
                self._save_attempt_meta(req.attempt_id, meta_record)
        if state == "unknown" and target_card.get("is_grid_tile"):
            state = "submitted"
        return UiTaskResult(
            state=state,
            task_id=bound_id,
            credits_quoted=live_credits,
            observed_balance_before=obs_before,
            observed_balance_after=obs_after,
            code=c_status["code"],
            not_submitted=False,
        )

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

        duration = req.parameters.get("durationSeconds", meta.get("duration_seconds", 8))
        if duration != meta.get("duration_seconds", duration):
            return None, snap

        def button(page: Mapping[str, Any], labels: tuple[str, ...]) -> dict[str, Any] | None:
            matches = [
                ctrl for ctrl in page["controls"] if not ctrl.get("in_grid") and ctrl["role"] in ("button", "push button")
                and ctrl["name"].casefold() in labels and {"enabled", "sensitive"} <= set(ctrl["states"])
            ]
            if len(matches) != 1:
                return None
            return {**matches[0], "verified_editor": f"flow.google.com/project/{project}/edit/{route[1]}"}

        # 旧版本只记录详情 ID，首次恢复时仍需从网格核实标题。
        if route[1] and (route[1] != meta.get("verified_asset_id") or not meta.get("verified_tile_id")):
            back = button(snap, ("返回按钮，用于前往上一页", "back", "go back"))
            if not back:
                return None, snap
            self._click_control(back, not_submitted=False)
            snap = self._snapshot(not_submitted=False)
            if _project_route(snap) != (project, None):
                return None, snap
            route = (project, None)

        selected_tile_id = None
        if route[1] is None:
            before_set = set(before)
            downloaded_set = set(meta.get("downloaded_tile_ids") or ())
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
            if not candidates or (bound_id is None and len(candidates) != 1):
                return None, snap
            card = next((c for c in candidates if c["card_id"] == bound_id), candidates[0])
            title = card["name"]
            title_hash = hashlib.sha256(title.encode()).hexdigest()[:16]
            if (not title or card["card_id"] != f"tile-{title_hash}-1"
                    or any(cid.startswith(f"tile-{title_hash}-") for cid in before)
                    or sum(c["name"] == title for c in cards) != 1):
                return None, snap
            bbox = card["bbox"]
            if min(bbox[:2]) < 0 or min(bbox[2:]) <= 0:
                return None, snap
            cx, cy = bbox[0] + bbox[2] // 2, bbox[1] + bbox[3] // 2

            def _center_covered(page: Mapping[str, Any]) -> bool:
                for ctrl in page["controls"]:
                    if ctrl.get("in_grid"):
                        x, y, width, height = ctrl["bbox"]
                        if x <= cx < x + width and y <= cy < y + height:
                            return True
                return False

            # 点击前先移至安全空白角 (4, 4) 消除残留 hover 浮层自锁；若中心此前被遮挡则重采一次确认是否已退去。
            self._move_mouse(4, 4, not_submitted=False)
            if _center_covered(snap):
                time.sleep(0.15)
                snap = self._snapshot(not_submitted=False)
                if _project_route(snap) != (project, None) or _center_covered(snap):
                    return None, snap
            self._click_bbox(bbox, not_submitted=False)
            deadline = time.monotonic() + 3
            while True:
                snap = self._snapshot(not_submitted=False)
                route = _project_route(snap)
                if not route or route[0] != project or time.monotonic() >= deadline:
                    break
                if route[1] and snap["history_texts"]:
                    break
                time.sleep(0.2)
            if not route or route[0] != project or not route[1]:
                return None, snap

            titles = [c["text"] for c in snap["controls"] if c["role"] == "entry"
                      and c["name"].casefold() in ("可编辑文本", "editable text")]
            if titles != [title]:
                return None, snap
            selected_tile_id = card["card_id"]

        if meta.get("verified_asset_id") not in (None, route[1]):
            return None, snap
        if not _editor_history_matches(snap, prompt) or not _editor_duration_matches(snap, duration):
            return None, snap
        if duration == 15 and "duration_seconds" not in meta:
            meta["duration_seconds"] = duration
            self._save_attempt_meta(req.attempt_id, meta)
        if selected_tile_id is not None:
            if bound_id is None:
                # 首次轮询漏过生成中卡，只能在核对唯一新增成品的完整历史与播放器后绑定实际 ID。
                meta.update(task_id=selected_tile_id, is_grid_tile=True)
            meta["verified_asset_id"] = route[1]
            meta["verified_tile_id"] = selected_tile_id
            self._save_attempt_meta(req.attempt_id, meta)

        editor = f"flow.google.com/project/{project}/edit/{route[1]}"
        pending = self._pending_video_download(req.attempt_id, editor)
        if pending:
            return {"verified_editor": editor, "name": pending["name"], "resume": True}, snap
        if not any(c.get("in_menu") for c in snap["controls"]):
            download = button(snap, ("下载媒体内容", "download media"))
            if not download:
                return None, snap
            self._click_control(download, not_submitted=False)
            snap = self._snapshot(not_submitted=False)
        # 高清项可能稍后才启用。只重读当前菜单，桥接器超时也计入等待预算。
        deadline = time.monotonic() + 2.5
        for attempt in range(5):
            if (_project_route(snap) != route or not _editor_duration_matches(snap, duration)
                    or not _editor_history_matches(snap, prompt)):
                return None, snap
            choice, pending_hd = _video_download_options(snap["controls"])
            if not pending_hd or attempt == 4 or deadline - time.monotonic() < 0.75:
                break
            time.sleep(0.3)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None, snap
            snap = self._snapshot(not_submitted=False, timeout_s=remaining)
            check_auth_and_region_gates(snap, not_submitted=False)
        if not choice:
            return None, snap
        return {**choice, "verified_editor": editor, "duration_seconds": duration}, snap

    def query(self, req: UiQueryRequest) -> UiTaskResult:
        meta_record = self._load_attempt_meta(req.attempt_id)
        if req.channel == "flow_video" and meta_record:
            pending = self._read_pending_video_download()
            owns_download = pending is not None and pending["attempt_id"] == req.attempt_id
            saved_duration = meta_record.get("duration_seconds", 8)
            if ((req.task_id and meta_record.get("task_id") not in (None, req.task_id))
                    or (req.prompt and meta_record.get("expected_tile_id") not in (None, _video_tile_id(req.prompt)))
                    or (req.parameters.get("durationSeconds", saved_duration) != saved_duration
                        and (owns_download or "duration_seconds" in meta_record or meta_record.get("staged_media_path")))):
                return UiTaskResult(state="unknown", task_id=meta_record.get("task_id"), not_submitted=False)
            if owns_download:
                self._recover_moved_video(pending, meta_record, output_dir=req.output_dir, prompt=req.prompt)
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
                return UiTaskResult(
                    state="succeeded",
                    task_id=req.task_id or meta_record.get("task_id"),
                    credits_quoted=meta_record.get("credits_quoted"),
                    credits_spent=meta_record.get("credits_spent"),
                    observed_balance_after=meta_record.get("observed_balance_after"),
                    observed_balance_before=meta_record.get("observed_balance_before"),
                    media_path=staged,
                    content_type=meta_record.get("content_type"),
                    not_submitted=False,
                )

        project_id = meta_record.get("project_id") if meta_record else None
        snap = self._navigate_to_channel(
            req.channel,
            preserve_if_same_origin=True,
            not_submitted=False,
            expected_project_id=project_id if req.channel == "flow_video" else None,
        )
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
        c_status = self._receipt_status(target_card, snap, req.channel, req.parameters) if target_card is not None else None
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
            staged_path, content_type = self._download_bound_card_to_output_dir(
                download_controls=c_status["download_controls"],
                output_dir=req.output_dir,
                attempt_id=req.attempt_id,
                channel=req.channel,
                verified_prompt=req.prompt,
                editor_meta=meta_record,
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
            if obs_after is None:
                obs_after, snap = self._read_balance_from_account_panel(snap, not_submitted=False)
            if meta_record is not None and obs_after is not None:
                meta_record["observed_balance_after"] = obs_after
                self._save_attempt_meta(req.attempt_id, meta_record)

        return UiTaskResult(
            state=c_status["state"],
            task_id=bound_id,
            credits_quoted=credits_quoted,
            observed_balance_before=obs_before,
            observed_balance_after=obs_after,
            code=c_status["code"],
            not_submitted=False,
        )

    def cancel(self, req: UiCancelRequest) -> UiTaskResult:
        """Attempt provably safe cancellation only; never re-submit and never claim post-submit refund."""
        meta_record = self._load_attempt_meta(req.attempt_id)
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

        project_id = meta_record.get("project_id") if meta_record else None
        snap = self._navigate_to_channel(
            req.channel,
            preserve_if_same_origin=True,
            not_submitted=False,
            expected_project_id=project_id if req.channel == "flow_video" else None,
        )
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
