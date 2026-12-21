#!/usr/bin/env python3
"""Targeted regression tests for Flow UI quote-mode AT-SPI pruning, scan-count reduction,
read-only full fallback, and Veo Lite 8s -> Omni 1.2 Flash recovery/rejection.

Executes the REAL compiled `scripts.flow_browser_ui._ATSPI_HELPER_SCRIPT` against an
instrumented in-process AT-SPI2 desktop tree (0 network, 0 live browser, 0 orders).
"""

from __future__ import annotations

import contextlib
import io
import json
import pathlib
import sys
import tempfile
import types
import unittest
from typing import Any
from unittest import mock

from scripts import flow_browser_ui as ui
from scripts.flow_browser_contract import UiDriverError, UiQueryRequest, UiQuoteRequest, UiSubmitRequest

PROJECT_ID = "proj-sleep-8h-50cards"
PROJECT_URL = f"https://flow.google.com/project/{PROJECT_ID}"
DETAIL_URL = f"https://flow.google.com/project/{PROJECT_ID}/edit/asset-hist-01"
RECAPTCHA_FOOTER = "本网站受 reCAPTCHA 保护并适用 Google 隐私权政策和服务条款。"


class _TrackedValue:
    def __init__(self, current: int, minimum: int = 0, maximum: int = 12, increment: int = 1, on_set: Any = None) -> None:
        self._current = current
        self.minimumValue = minimum
        self.maximumValue = maximum
        self.minimumIncrement = increment
        self._on_set = on_set

    @property
    def currentValue(self) -> int:
        return self._current

    @currentValue.setter
    def currentValue(self, val: int) -> None:
        self._current = int(val)
        if self._on_set is not None:
            self._on_set(int(val))


class _InstrumentedAcc:
    """In-process AT-SPI2 node that counts IPC-equivalent calls separately for in-card descendants."""

    def __init__(
        self,
        role: str,
        name: str = "",
        *,
        text: str = "",
        description: str = "",
        states: list[str] | None = None,
        attrs: dict[str, str] | None = None,
        bbox: list[int] | None = None,
        children: list[_InstrumentedAcc] | None = None,
        on_action: Any = None,
        on_focus: Any = None,
        slider_value: _TrackedValue | None = None,
        bucket: str = "non_grid",
        stats: dict[str, dict[str, int]] | None = None,
    ) -> None:
        self._role = role
        self._name = name
        self._text = text
        self._description = description
        self._states = list(states if states is not None else ["enabled", "sensitive", "showing", "visible"])
        self._attrs = dict(attrs or {})
        self._bbox = list(bbox if bbox is not None else [100, 100, 80, 30])
        self._children: list[_InstrumentedAcc] = []
        self.parent: _InstrumentedAcc | None = None
        self._on_action = on_action
        self._on_focus = on_focus
        self._slider_value = slider_value
        self._bucket = bucket
        self._stats = stats
        for ch in children or []:
            self.add_child(ch)

    def add_child(self, child: _InstrumentedAcc) -> None:
        child.parent = self
        self._children.append(child)

    def _bump(self, op: str) -> None:
        if self._stats is not None:
            grp = self._stats.setdefault(self._bucket, {})
            grp[op] = grp.get(op, 0) + 1
            grp["total"] = grp.get("total", 0) + 1

    @property
    def name(self) -> str:
        self._bump("name")
        return self._name

    @property
    def description(self) -> str:
        self._bump("description")
        return self._description

    @property
    def childCount(self) -> int:
        self._bump("childCount")
        return len(self._children)

    def getRoleName(self) -> str:
        self._bump("getRoleName")
        return self._role

    def getChildAtIndex(self, idx: int) -> _InstrumentedAcc:
        self._bump("getChildAtIndex")
        return self._children[idx]

    def getState(self) -> Any:
        self._bump("getState")
        states = list(self._states)
        return types.SimpleNamespace(getStates=lambda: list(states))

    def getAttributes(self) -> list[str]:
        self._bump("getAttributes")
        return [f"{k}:{v}" for k, v in self._attrs.items()]

    def queryText(self) -> Any:
        self._bump("queryText")
        txt = self._text
        return types.SimpleNamespace(
            characterCount=len(txt),
            getText=lambda start, end: txt[start:end],
        )

    def queryComponent(self) -> Any:
        self._bump("queryComponent")
        bb = list(self._bbox)
        node = self

        def _grab_focus() -> bool:
            node._bump("grabFocus")
            if node._on_focus is not None:
                return bool(node._on_focus(node))
            return True

        return types.SimpleNamespace(
            getExtents=lambda _coord: types.SimpleNamespace(x=bb[0], y=bb[1], width=bb[2], height=bb[3]),
            grabFocus=_grab_focus,
        )

    def queryAction(self) -> Any:
        self._bump("queryAction")
        node = self
        if node._on_action is None:
            return types.SimpleNamespace(nActions=0, getName=lambda _i: "", doAction=lambda _i: False)

        def _do_action(i: int) -> bool:
            node._bump("doAction")
            return bool(node._on_action(node, i))

        return types.SimpleNamespace(nActions=1, getName=lambda _i: "press", doAction=_do_action)

    def queryValue(self) -> _TrackedValue:
        self._bump("queryValue")
        if self._slider_value is None:
            raise NotImplementedError("no value interface")
        return self._slider_value


class _FlowAtspiProjectRig:
    """Stateful real-shape Flow project DOM executed by the REAL `_ATSPI_HELPER_SCRIPT`."""

    def __init__(
        self,
        *,
        card_count: int = 50,
        url: str = PROJECT_URL,
        model: str = "Omni 1.2 Flash",
        duration: int = 15,
        output_count: int = 1,
        aspect: str = "16:9",
        resolution: str = "720p",
        balance_inline: bool = False,
        model_btn_echo: bool = True,
        selected_lite_control: bool = False,
        unselected_lite_control: bool = False,
        hidden_stale_menu_item: bool = False,
        veo_duration_radios: bool = False,
        menu_variant: str = "normal",
        switch_fails_silently: bool = False,
        price_stale_on_duration: bool = False,
        price_delayed_on_x: bool = False,
        hide_price_in_quote: bool = False,
        wrap_all_in_grid_tile: bool = False,
        extra_non_grid_nodes: list[dict[str, Any]] | None = None,
        tour_open: bool = False,
        global_settings_open: bool = False,
        file_dialog_open: bool = False,
        detail_mode: bool = False,
    ) -> None:
        self.card_count = card_count
        self.url = DETAIL_URL if detail_mode else url
        self.detail_mode = detail_mode
        self.model = model
        self.duration = duration
        self.output_count = output_count
        self.aspect = aspect
        self.resolution = resolution
        self.balance_inline = balance_inline
        self.model_btn_echo = model_btn_echo
        self.selected_lite_control = selected_lite_control
        self.unselected_lite_control = unselected_lite_control
        self.hidden_stale_menu_item = hidden_stale_menu_item
        self.veo_duration_radios = veo_duration_radios
        self.menu_variant = menu_variant
        self.switch_fails_silently = switch_fails_silently
        self.price_stale_on_duration = price_stale_on_duration
        self.price_delayed_on_x = price_delayed_on_x
        self.hide_price_in_quote = hide_price_in_quote
        self.wrap_all_in_grid_tile = wrap_all_in_grid_tile
        self.extra_non_grid_nodes = list(extra_non_grid_nodes or [])
        self.tour_open = tour_open
        self.global_settings_open = global_settings_open
        self.file_dialog_open = file_dialog_open

        self.popover_open = False
        self.model_menu_open = False
        self.account_open = False
        self.prompt_text = ""
        self.x_refresh_pending = 0
        self.price_override: int | None = None

        self.stats: dict[str, dict[str, int]] = {}
        self.action_log: list[str] = []
        self.card_button_clicks: list[str] = []
        self.atspi_invocations: list[tuple[str, ...]] = []
        self.escape_count = 0

        self._compiled = compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec")

    def reset_stats(self) -> None:
        self.stats.clear()

    def _current_price(self) -> int:
        if self.price_override is not None:
            return self.price_override
        if self.x_refresh_pending > 0:
            self.x_refresh_pending -= 1
            return 48 if self.duration == 8 else 90
        if "lite" in self.model.lower():
            return 8 * self.output_count
        per_unit = 45 if self.duration == 15 else 24
        return per_unit * self.output_count

    def _build_grid_card(self, card_idx: int) -> _InstrumentedAcc:
        s = self.stats
        tile_name = f"历史视频分镜卡片 {card_idx:03d}"

        def _card_btn(label: str) -> _InstrumentedAcc:
            return _InstrumentedAcc(
                "push button",
                label,
                text=label,
                bbox=[40 + (card_idx % 4) * 260, 140 + (card_idx // 4) * 200, 40, 28],
                on_action=lambda _n, _i, lbl=f"card{card_idx}:{label}": (self.card_button_clicks.append(lbl) or True),
                bucket="in_card_descendant",
                stats=s,
            )

        # 每张历史卡片包含约 22 个真实后代节点（缩略图/视频/标题/时长/播放/下载/更多/复用/删除等）
        media_wrap = _InstrumentedAcc(
            "section",
            children=[
                _InstrumentedAcc("image", "生成的视频缩略图", bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("video", "生成的视频", attrs={"tag": "video"}, bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("static", f"00:15 · 720p · card-{card_idx:03d}", bucket="in_card_descendant", stats=s),
            ],
            bucket="in_card_descendant",
            stats=s,
        )
        caption_wrap = _InstrumentedAcc(
            "section",
            children=[
                _InstrumentedAcc("static", tile_name, bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("paragraph", f"历史描述正文 #{card_idx:03d}", text=f"历史描述正文 #{card_idx:03d}", bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("static", "已完成", bucket="in_card_descendant", stats=s),
            ],
            bucket="in_card_descendant",
            stats=s,
        )
        toolbar_wrap = _InstrumentedAcc(
            "section",
            children=[
                _card_btn("播放"),
                _card_btn("下载"),
                _card_btn("更多选项"),
                _card_btn("重复使用提示"),
                _card_btn("删除"),
            ],
            bucket="in_card_descendant",
            stats=s,
        )
        meta_wrap = _InstrumentedAcc(
            "grouping",
            children=[
                _InstrumentedAcc("section", children=[_InstrumentedAcc("static", f"seed-{card_idx}", bucket="in_card_descendant", stats=s)], bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("section", children=[_InstrumentedAcc("static", "Omni 1.2 Flash", bucket="in_card_descendant", stats=s)], bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("section", children=[_InstrumentedAcc("static", "16:9", bucket="in_card_descendant", stats=s)], bucket="in_card_descendant", stats=s),
            ],
            bucket="in_card_descendant",
            stats=s,
        )
        return _InstrumentedAcc(
            "section",
            tile_name,
            attrs={"tag": "flow-grid-tile-container"},
            bbox=[32 + (card_idx % 4) * 260, 120 + (card_idx // 4) * 200, 240, 180],
            children=[media_wrap, caption_wrap, toolbar_wrap, meta_wrap],
            bucket="card_root",
            stats=s,
        )

    def _build_desktop(self, *, hide_price: bool = False) -> _InstrumentedAcc:
        s = self.stats
        doc_children: list[_InstrumentedAcc] = []

        # 顶栏
        header_children: list[_InstrumentedAcc] = [
            _InstrumentedAcc("static", "Flow", bucket="non_grid", stats=s),
            _InstrumentedAcc("static", "ULTRA", bucket="non_grid", stats=s),
            _InstrumentedAcc(
                "entry",
                "可编辑文本",
                text="你睡着的八小时",
                states=["editable", "enabled", "sensitive", "showing", "single line", "visible"],
                bbox=[60, 20, 180, 24],
                bucket="non_grid",
                stats=s,
            ),
            _InstrumentedAcc(
                "push button",
                "设置",
                text="设置",
                bbox=[1160, 20, 44, 32],
                on_action=lambda _n, _i: (self.action_log.append("global_settings") or True),
                bucket="non_grid",
                stats=s,
            ),
            _InstrumentedAcc(
                "push button",
                "账号详情",
                text="",
                bbox=[1220, 20, 36, 36],
                on_action=lambda _n, _i: (self.action_log.append("open_account") or setattr(self, "account_open", True) or True),
                bucket="non_grid",
                stats=s,
            ),
            _InstrumentedAcc("static", RECAPTCHA_FOOTER, bucket="non_grid", stats=s),
        ]
        if self.balance_inline:
            header_children.append(_InstrumentedAcc("static", "25,050 个 Google Flow 点数", bucket="non_grid", stats=s))
        doc_children.append(_InstrumentedAcc("section", children=header_children, bucket="non_grid", stats=s))

        if self.global_settings_open:
            doc_children.append(
                _InstrumentedAcc(
                    "dialog",
                    "全局设置",
                    children=[
                        _InstrumentedAcc("static", "使用新的 Flow 智能体", bucket="non_grid", stats=s),
                        _InstrumentedAcc("toggle button", "使用新的 Flow 智能体", states=["enabled", "pressed", "showing", "visible"], bucket="non_grid", stats=s),
                    ],
                    bucket="non_grid",
                    stats=s,
                )
            )

        if self.detail_mode:
            doc_children.append(
                _InstrumentedAcc(
                    "section",
                    children=[
                        _InstrumentedAcc("static", "完成场景编辑", bucket="non_grid", stats=s),
                        _InstrumentedAcc(
                            "push button",
                            "返回按钮，用于前往上一页",
                            bbox=[24, 24, 36, 36],
                            on_action=lambda _n, _i: (
                                self.action_log.append("detail_back")
                                or setattr(self, "detail_mode", False)
                                or setattr(self, "url", PROJECT_URL)
                                or True
                            ),
                            bucket="non_grid",
                            stats=s,
                        ),
                    ],
                    bucket="non_grid",
                    stats=s,
                )
            )

        # 网格历史卡片区（位于提示框之前，用于验证索引一致性与遍历跳过！）
        if not self.detail_mode and self.card_count > 0:
            grid_container = _InstrumentedAcc(
                "section",
                "素材网格",
                children=[self._build_grid_card(i) for i in range(self.card_count)],
                bucket="non_grid",
                stats=s,
            )
            doc_children.append(grid_container)

        # 额外非网格门禁/弹窗节点
        for spec in self.extra_non_grid_nodes:
            doc_children.append(
                _InstrumentedAcc(
                    spec["role"],
                    spec.get("name", ""),
                    text=spec.get("text", ""),
                    description=spec.get("description", ""),
                    states=spec.get("states"),
                    bbox=spec.get("bbox"),
                    bucket="non_grid",
                    stats=s,
                )
            )

        # 提示框（位于 50 张历史卡片之后）
        if not self.detail_mode:
            has_prompt = bool(self.prompt_text.strip())
            gen_states = ["enabled", "sensitive", "showing", "visible"] if has_prompt else ["showing", "visible"]
            prompt_children: list[_InstrumentedAcc] = [
                _InstrumentedAcc(
                    "entry",
                    "请描述视频内容",
                    text=self.prompt_text,
                    states=["editable", "enabled", "focusable", "multi line", "sensitive", "showing", "visible"],
                    bbox=[300, 800, 420, 36],
                    on_focus=lambda _n: (self.action_log.append("focus_prompt") or True),
                    bucket="non_grid",
                    stats=s,
                ),
                _InstrumentedAcc("push button", "移除命令", text="移除命令", bbox=[240, 848, 76, 28], bucket="non_grid", stats=s),
                _InstrumentedAcc(
                    "push button",
                    "设置触发器",
                    text=f"视频 · {self.resolution} · {self.duration} 秒x{self.output_count}",
                    states=["enabled", "expandable", "has popup", "sensitive", "showing", "visible"],
                    bbox=[580, 848, 160, 30],
                    on_action=lambda _n, _i: (
                        self.action_log.append("settings_trigger")
                        or setattr(self, "popover_open", True)
                        or True
                    ),
                    bucket="non_grid",
                    stats=s,
                ),
                _InstrumentedAcc(
                    "push button",
                    "开始生成",
                    text="开始生成",
                    states=gen_states,
                    bbox=[760, 848, 80, 32],
                    on_action=lambda _n, _i: (self.action_log.append("generate") or True),
                    bucket="non_grid",
                    stats=s,
                ),
            ]
            doc_children.append(
                _InstrumentedAcc(
                    "section",
                    attrs={"tag": "flow-base-prompt-box"},
                    children=prompt_children,
                    bucket="non_grid",
                    stats=s,
                )
            )

        # 设置弹层
        if self.popover_open and not self.detail_mode:
            price = self._current_price()
            pop_children: list[_InstrumentedAcc] = [
                _InstrumentedAcc("static", "模式", bucket="non_grid", stats=s),
                _InstrumentedAcc("radio button", "视频", text="视频", states=["checkable", "checked", "enabled", "showing", "visible"], bucket="non_grid", stats=s),
                _InstrumentedAcc(
                    "radio button",
                    "16:9",
                    text="16:9",
                    states=["checkable", "enabled", "showing", "visible", *(["checked"] if self.aspect == "16:9" else [])],
                    on_action=lambda _n, _i: (self.action_log.append("aspect:16:9") or setattr(self, "aspect", "16:9") or True),
                    bucket="non_grid",
                    stats=s,
                ),
                _InstrumentedAcc(
                    "radio button",
                    "9:16",
                    text="9:16",
                    states=["checkable", "enabled", "showing", "visible", *(["checked"] if self.aspect == "9:16" else [])],
                    on_action=lambda _n, _i: (self.action_log.append("aspect:9:16") or setattr(self, "aspect", "9:16") or True),
                    bucket="non_grid",
                    stats=s,
                ),
            ]
            if self.selected_lite_control and "lite" in self.model.lower():
                pop_children.append(
                    _InstrumentedAcc(
                        "toggle button",
                        self.model,
                        text=self.model,
                        states=["enabled", "pressed", "selected", "showing", "visible"],
                        bucket="non_grid",
                        stats=s,
                    )
                )
            if self.unselected_lite_control:
                pop_children.append(
                    _InstrumentedAcc(
                        "toggle button",
                        "Veo 3.1 - Lite",
                        text="Veo 3.1 - Lite",
                        states=["enabled", "showing", "visible"],
                        bucket="non_grid",
                        stats=s,
                    )
                )
            if self.hidden_stale_menu_item:
                pop_children.append(
                    _InstrumentedAcc(
                        "menu item",
                        "Veo 3.1 - Lite",
                        text="Veo 3.1 - Lite",
                        states=["enabled", "invisible"],
                        bucket="non_grid",
                        stats=s,
                    )
                )
            if self.menu_variant != "no_model_btn":
                pop_children.append(
                    _InstrumentedAcc(
                        "push button",
                        "选择模型系列",
                        text=self.model if self.model_btn_echo else "",
                        states=["enabled", "expandable", "has popup", "sensitive", "showing", "visible"],
                        bbox=[537, 588, 280, 34],
                        on_action=lambda _n, _i: (
                            self.action_log.append("open_model_menu")
                            or setattr(self, "model_menu_open", True)
                            or True
                        ),
                        bucket="non_grid",
                        stats=s,
                    )
                )
            if not self.model_btn_echo:
                pop_children.append(_InstrumentedAcc("static", self.model, bucket="non_grid", stats=s))

            if "lite" not in self.model.lower() or not self.veo_duration_radios:
                pop_children.append(
                    _InstrumentedAcc(
                        "radio button",
                        "720p",
                        text="720p",
                        states=["checkable", "enabled", "showing", "visible", *(["checked"] if self.resolution == "720p" else [])],
                        on_action=lambda _n, _i: (self.action_log.append("res:720p") or setattr(self, "resolution", "720p") or True),
                        bucket="non_grid",
                        stats=s,
                    )
                )

            if self.veo_duration_radios and "lite" in self.model.lower():
                for d_sec in (4, 6, 8):
                    pop_children.append(
                        _InstrumentedAcc(
                            "radio button",
                            f"{d_sec} 秒",
                            text=f"{d_sec} 秒",
                            states=["checkable", "enabled", "showing", "visible", *(["checked"] if d_sec == self.duration else [])],
                            bucket="non_grid",
                            stats=s,
                        )
                    )
            else:
                def _on_slider_set(offset: int) -> None:
                    new_dur = 3 + int(offset)
                    self.action_log.append(f"slider:{new_dur}s")
                    if self.price_stale_on_duration:
                        self.price_override = self._current_price()
                    self.duration = new_dur

                pop_children.append(
                    _InstrumentedAcc(
                        "slider",
                        "时长",
                        text=str(self.duration),
                        attrs={"tag": "input"},
                        states=["enabled", "focusable", "sensitive", "showing", "visible"],
                        slider_value=_TrackedValue(self.duration - 3, on_set=_on_slider_set),
                        bucket="non_grid",
                        stats=s,
                    )
                )

            for x_n in (1, 2):
                def _make_x_action(val: int):
                    def _act(_n: Any, _i: int) -> bool:
                        self.action_log.append(f"x{val}")
                        self.output_count = val
                        if self.price_delayed_on_x:
                            self.x_refresh_pending = 1
                        return True
                    return _act

                pop_children.append(
                    _InstrumentedAcc(
                        "radio button",
                        f"x{x_n}",
                        text=f"x{x_n}",
                        states=["checkable", "enabled", "showing", "visible", *(["checked"] if self.output_count == x_n else [])],
                        on_action=_make_x_action(x_n),
                        bucket="non_grid",
                        stats=s,
                    )
                )

            pop_children.extend([
                _InstrumentedAcc("static", "时长", bucket="non_grid", stats=s),
                _InstrumentedAcc("static", f"{self.duration} 秒", bucket="non_grid", stats=s),
            ])
            if not hide_price:
                pop_children.extend([
                    _InstrumentedAcc("static", "生成将消耗", bucket="non_grid", stats=s),
                    _InstrumentedAcc("link", f"{price} 个点数", text=f"{price} 个点数", bucket="non_grid", stats=s),
                ])
            doc_children.append(_InstrumentedAcc("dialog", "设置弹层", children=pop_children, bucket="non_grid", stats=s))

        if self.model_menu_open and self.popover_open:
            menu_items: list[_InstrumentedAcc] = []
            if self.menu_variant == "normal":
                specs = [
                    ("Omni 1.2 Flash", "", ["enabled", "sensitive", "showing", "visible"]),
                    ("Veo 3.1 - Lite", "", ["enabled", "sensitive", "showing", "visible"]),
                    ("Veo 3.1 - Fast 将于 12月5日停用", "", ["enabled", "sensitive", "showing", "visible"]),
                    ("Veo 3.1 - Lite [Lower Priority]", "", ["enabled", "sensitive", "showing", "visible"]),
                ]
            elif self.menu_variant == "only_lite":
                specs = [
                    ("Veo 3.1 - Lite", "", ["enabled", "sensitive", "showing", "visible"]),
                    ("Omni 1.2 Flash Lite", "", ["enabled", "sensitive", "showing", "visible"]),
                    ("Omni 1.2 Flash 将于 12月5日停用", "", ["enabled", "sensitive", "showing", "visible"]),
                ]
            elif self.menu_variant == "disabled_omni":
                specs = [
                    ("Omni 1.2 Flash", "", ["showing", "visible"]),
                    ("Veo 3.1 - Lite", "", ["enabled", "sensitive", "showing", "visible"]),
                ]
            elif self.menu_variant == "defunct_omni":
                specs = [
                    ("Omni 1.2 Flash", "", ["enabled", "defunct", "showing", "visible"]),
                    ("Veo 3.1 - Lite", "", ["enabled", "sensitive", "showing", "visible"]),
                ]
            elif self.menu_variant == "deprecated_in_desc":
                specs = [
                    ("Omni 1.2 Flash", "将于 12月5日停用", ["enabled", "sensitive", "showing", "visible"]),
                    ("Veo 3.1 - Lite", "", ["enabled", "sensitive", "showing", "visible"]),
                ]
            else:
                specs = []

            for m_name, m_desc, m_states in specs:
                def _make_model_pick(picked: str):
                    def _pick(_n: Any, _i: int) -> bool:
                        self.action_log.append(f"pick_model:{picked}")
                        self.model_menu_open = False
                        if not self.switch_fails_silently:
                            self.model = picked
                            if "omni 1.2" in picked.lower():
                                self.selected_lite_control = False
                                self.unselected_lite_control = False
                                self.veo_duration_radios = False
                        return True
                    return _pick

                menu_items.append(
                    _InstrumentedAcc(
                        "menu item",
                        m_name,
                        text=m_name,
                        description=m_desc,
                        states=m_states,
                        on_action=_make_model_pick(m_name),
                        bucket="non_grid",
                        stats=s,
                    )
                )
            doc_children.append(_InstrumentedAcc("menu", "模型系列菜单", children=menu_items, bucket="non_grid", stats=s))

        if self.account_open:
            doc_children.append(
                _InstrumentedAcc(
                    "dialog",
                    "账号面板",
                    children=[
                        _InstrumentedAcc("static", "25,050 个 Google Flow 点数", bucket="non_grid", stats=s),
                        _InstrumentedAcc(
                            "push button",
                            "关闭账号面板",
                            bbox=[1260, 120, 32, 32],
                            on_action=lambda _n, _i: (
                                self.action_log.append("close_account")
                                or setattr(self, "account_open", False)
                                or True
                            ),
                            bucket="non_grid",
                            stats=s,
                        ),
                    ],
                    bucket="non_grid",
                    stats=s,
                )
            )

        if self.tour_open:
            doc_children.append(
                _InstrumentedAcc(
                    "dialog",
                    "导览",
                    children=[
                        _InstrumentedAcc("static", "Flow 的新功能，第 1 步（共 5 步）", bucket="non_grid", stats=s),
                        _InstrumentedAcc("push button", "下一步", text="下一步", bbox=[610, 340, 72, 32], bucket="non_grid", stats=s),
                        _InstrumentedAcc("push button", "跳过", text="跳过", bbox=[520, 340, 72, 32], bucket="non_grid", stats=s),
                    ],
                    bucket="non_grid",
                    stats=s,
                )
            )

        if self.wrap_all_in_grid_tile:
            # 异常结构：所有控件意外被包在 flow-grid-tile-container 内部，用于验证只读完整回退
            doc_children = [
                _InstrumentedAcc(
                    "section",
                    "异常包裹容器",
                    attrs={"tag": "flow-grid-tile-container"},
                    children=doc_children,
                    bucket="card_root",
                    stats=s,
                )
            ]

        doc = _InstrumentedAcc(
            "document web",
            "Flow",
            states=["showing", "visible"],
            bbox=[0, 80, 1280, 880],
            children=doc_children,
            bucket="non_grid",
            stats=s,
        )
        addr_bar = _InstrumentedAcc(
            "entry",
            "地址和搜索栏",
            text=self.url,
            states=["editable", "enabled", "showing", "visible"],
            bbox=[120, 40, 800, 28],
            bucket="chrome",
            stats=s,
        )
        frame = _InstrumentedAcc(
            "frame",
            "Flow - Chromium",
            states=["active", "showing", "visible"],
            bbox=[0, 0, 1280, 960],
            children=[addr_bar, doc],
            bucket="chrome",
            stats=s,
        )
        app_children = [frame]
        if self.file_dialog_open:
            app_children.append(
                _InstrumentedAcc("file chooser", "Open File", states=["active", "showing", "visible"], bucket="chrome", stats=s)
            )
        app = _InstrumentedAcc("application", "chromium", children=app_children, bucket="chrome", stats=s)
        return _InstrumentedAcc("desktop frame", "main", children=[app], bucket="chrome", stats=s)

    def run_helper(self, *args: str) -> tuple[int, dict[str, Any]]:
        self.atspi_invocations.append(tuple(args))
        is_quote_snap = len(args) >= 2 and args[0] == "snapshot" and args[1] == "quote"
        desktop = self._build_desktop(hide_price=bool(self.hide_price_in_quote and is_quote_snap))
        fake_pyatspi = types.ModuleType("pyatspi")
        fake_pyatspi.DESKTOP_COORDS = 0
        fake_pyatspi.stateToString = lambda s: str(s)
        fake_pyatspi.Registry = types.SimpleNamespace(getDesktop=lambda _idx: desktop)
        fake_gi = types.ModuleType("gi")
        fake_gi_repo = types.ModuleType("gi.repository")
        fake_gi_repo.GLib = types.SimpleNamespace(Error=RuntimeError)

        ns: dict[str, Any] = {"__name__": "__main__"}
        buf = io.StringIO()
        with (
            mock.patch.dict(sys.modules, {"pyatspi": fake_pyatspi, "gi": fake_gi, "gi.repository": fake_gi_repo}),
            mock.patch.object(sys, "argv", ["atspi_helper", *args]),
            contextlib.redirect_stdout(buf),
        ):
            try:
                exec(self._compiled, ns)
                rc = 0
            except SystemExit as exc:
                rc = int(exc.code) if isinstance(exc.code, int) else 1
        lines = [ln for ln in buf.getvalue().splitlines() if ln.strip()]
        return rc, json.loads(lines[-1]) if lines else {}

    def run_atspi_for_driver(self, *args: str, not_submitted: bool = True, timeout_s: float | None = None) -> dict[str, Any]:
        _ = (not_submitted, timeout_s)
        rc, data = self.run_helper(*args)
        if rc != 0 or not data.get("ok"):
            raise UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
        return data

    def press_escape(self, *, not_submitted: bool = True) -> None:
        _ = not_submitted
        self.escape_count += 1
        if self.model_menu_open:
            self.model_menu_open = False
        elif self.popover_open:
            self.popover_open = False
        elif self.account_open:
            self.account_open = False

    def click_bbox(self, bbox: list[Any], *, not_submitted: bool = True) -> None:
        _ = not_submitted
        if self.tour_open and bbox == [520, 340, 72, 32]:
            self.tour_open = False

    def paste_text(self, text: str, *, not_submitted: bool = True) -> None:
        _ = not_submitted
        self.prompt_text = text


class TestFlowQuoteFrontstage(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self._tmp.name)
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
        )
        self.req_15s = UiQuoteRequest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Midnight rain reflections on a quiet Tokyo window",
            parameters={"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
            output_count=1,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _wire_driver(self, rig: _FlowAtspiProjectRig) -> contextlib.ExitStack:
        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(self.driver, "_ensure_browser_alive"))
        stack.enter_context(mock.patch.object(self.driver, "_inspect_x11_file_dialog", return_value={"found": False}))
        stack.enter_context(mock.patch.object(self.driver, "_run_atspi", side_effect=rig.run_atspi_for_driver))
        stack.enter_context(mock.patch.object(self.driver, "_press_escape", side_effect=rig.press_escape))
        stack.enter_context(mock.patch.object(self.driver, "_click_bbox", side_effect=rig.click_bbox))
        stack.enter_context(mock.patch.object(self.driver, "_paste_text", side_effect=rig.paste_text))
        stack.enter_context(mock.patch.object(ui.time, "sleep"))
        return stack

    def test_50_cards_vs_empty_snapshot_workload_index_parity_and_full_scan_unchanged(self) -> None:
        # 1) 空项目：full vs quote 快照节点工作量基线一致
        empty_rig = _FlowAtspiProjectRig(card_count=0)
        rc_e_full, snap_e_full = empty_rig.run_helper("snapshot")
        e_full_ipc = empty_rig.stats.get("non_grid", {}).get("total", 0)
        empty_rig.reset_stats()
        rc_e_quote, snap_e_quote = empty_rig.run_helper("snapshot", "quote")
        self.assertEqual((rc_e_full, rc_e_quote), (0, 0))
        self.assertEqual(snap_e_full["snapshot_mode"], "full")
        self.assertEqual(snap_e_quote["snapshot_mode"], "quote")
        self.assertEqual(snap_e_quote["skipped_grid_tiles"], 0)
        self.assertEqual(snap_e_quote["doc_nodes_visited"], snap_e_full["doc_nodes_visited"])
        self.assertGreater(e_full_ipc, 0)

        # 2) 50 张历史卡片大项目：quote 模式零进入历史卡片内部，full 模式完整保留全部 50 张卡片与控件
        big_rig = _FlowAtspiProjectRig(card_count=50)
        rc_b_full, snap_b_full = big_rig.run_helper("snapshot")
        full_in_card_ipc = big_rig.stats.get("in_card_descendant", {}).get("total", 0)
        full_total_ipc = sum(grp.get("total", 0) for grp in big_rig.stats.values())

        big_rig.reset_stats()
        rc_b_quote, snap_b_quote = big_rig.run_helper("snapshot", "quote")
        quote_in_card_ipc = big_rig.stats.get("in_card_descendant", {}).get("total", 0)
        quote_total_ipc = sum(grp.get("total", 0) for grp in big_rig.stats.values())

        self.assertEqual((rc_b_full, rc_b_quote), (0, 0))
        # 全量扫描完全不变：50 张网格卡全部产出，稳定 tile-ID 与视频缩略图标志完整
        self.assertEqual(snap_b_full["snapshot_mode"], "full")
        self.assertEqual(snap_b_full["skipped_grid_tiles"], 0)
        self.assertEqual(len(snap_b_full["cards"]), 50)
        self.assertTrue(all(c.get("is_grid_tile") and c.get("video_thumbnail") for c in snap_b_full["cards"]))
        self.assertGreater(full_in_card_ipc, 2000)

        # 核价轻量快照：50 卡后代零访问，节点数与总 IPC 较全量下降 > 85%
        self.assertEqual(snap_b_quote["snapshot_mode"], "quote")
        self.assertEqual(snap_b_quote["skipped_grid_tiles"], 50)
        self.assertEqual(snap_b_quote["cards"], [])
        self.assertEqual(quote_in_card_ipc, 0, "核价模式严禁进入历史卡片内部遍历")
        self.assertEqual(
            snap_b_quote["doc_nodes_visited"],
            snap_e_quote["doc_nodes_visited"] + 1 + 50,  # 素材网格容器 + 50 个 tile 根检查，零后代
        )
        self.assertLess(snap_b_quote["doc_nodes_visited"], snap_b_full["doc_nodes_visited"] // 8)
        self.assertLess(quote_total_ipc, full_total_ipc // 8)

        # 3) 50 张历史卡片之后的主提示框/设置触发器索引与 act --skip-grid-tiles 严格 1-to-1 对齐，绝不误点卡片按钮
        trigger = next(c for c in snap_b_quote["controls"] if c["name"] == "设置触发器")
        self.assertEqual(trigger.get("snapshot_mode"), "quote")
        big_rig.reset_stats()
        rc_act, act_res = big_rig.run_helper("act", str(trigger["index"]), "click", "--skip-grid-tiles")
        self.assertEqual((rc_act, act_res.get("do_action")), (0, True))
        self.assertTrue(big_rig.popover_open)
        self.assertEqual(big_rig.card_button_clicks, [], "绝不可误点 50 卡内的任意按钮")
        self.assertEqual(big_rig.stats.get("in_card_descendant", {}).get("total", 0), 0)

    def test_quote_uses_lightweight_mode_while_submit_and_query_keep_full_grid_scan(self) -> None:
        rig = _FlowAtspiProjectRig(card_count=50, model="Omni 1.2 Flash", duration=15, output_count=1, balance_inline=True)
        stderr_buf = io.StringIO()
        with self._wire_driver(rig), contextlib.redirect_stderr(stderr_buf):
            q_res = self.driver.quote(self.req_15s)

        self.assertEqual((q_res.credits, q_res.output_count, q_res.observed_balance), (45, 1, 25050))
        self.assertEqual(rig.stats.get("in_card_descendant", {}).get("total", 0), 0)
        self.assertEqual(rig.card_button_clicks, [])
        self.assertTrue(all(inv[:2] == ("snapshot", "quote") for inv in rig.atspi_invocations if inv[0] == "snapshot"))
        # 已在 Omni 1.2 Flash 且按钮回显模型名 -> 0 次打开模型菜单，直接走 already_active 快路径
        self.assertNotIn("open_model_menu", rig.action_log)
        diag_out = stderr_buf.getvalue()
        self.assertIn("stage=model_select mode=already_active", diag_out)
        self.assertIn("stage=quote_summary channel=flow_video", diag_out)
        self.assertIn("skipped_tiles=50", diag_out)

        # 纯文本 flow_video submit 仅早期设参复用前台轻量扫描，点击前基线与点击后认领强制恢复全量扫描并完整采集 50 张历史卡；query 全程全量
        rig.atspi_invocations.clear()
        rig.reset_stats()
        sub_req = UiSubmitRequest(
            attempt_id="att-50card-full-submit",
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt=self.req_15s.prompt,
            parameters={"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "outputCount": 1},
            output_count=1,
            quote_id="qt-50-1",
            max_credits=45,
            unit="flow_video_credits",
            image_paths=(),
            output_dir=self.root / "media" / "att-50card-full-submit" / "raw",
        )
        with self._wire_driver(rig), mock.patch.object(ui.time, "monotonic", side_effect=[float(i) for i in range(1, 40)]):
            sub_res = self.driver.submit(sub_req)
        self.assertEqual((sub_res.state, sub_res.not_submitted), ("submitted", False))
        sub_snaps = [inv for inv in rig.atspi_invocations if inv[0] == "snapshot"]
        self.assertIn(("snapshot", "quote"), sub_snaps)
        self.assertIn(("snapshot",), sub_snaps)
        self.assertEqual(sub_snaps[-1], ("snapshot",))
        self.assertGreater(rig.stats.get("in_card_descendant", {}).get("total", 0), 0)
        saved_meta = self.driver._load_attempt_meta("att-50card-full-submit")
        self.assertIsNotNone(saved_meta)
        assert saved_meta is not None
        self.assertEqual(len(saved_meta["pre_click_card_ids"]), 50)

        rig.atspi_invocations.clear()
        rig.reset_stats()
        with self._wire_driver(rig):
            qry_res = self.driver.query(
                UiQueryRequest(
                    attempt_id="att-50card-full-submit",
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters=sub_req.parameters,
                    task_id=None,
                    prompt=sub_req.prompt,
                    output_dir=sub_req.output_dir,
                    meta={},
                )
            )
        self.assertEqual(qry_res.not_submitted, False)
        self.assertTrue(all(inv == ("snapshot",) for inv in rig.atspi_invocations if inv[0] == "snapshot"))
        self.assertGreater(rig.stats.get("in_card_descendant", {}).get("total", 0), 0)

    def test_quote_mode_gates_popups_nav_and_readonly_full_fallback(self) -> None:
        # 1) 门禁/登录/地区/文件窗/全局设置/导览/详情返回在 50 卡核价模式下全部可靠
        gate_cases = (
            ("google_auth_url", {"url": "https://accounts.google.com/v3/signin"}, "AUTH_REQUIRED"),
            (
                "recaptcha_iframe",
                {"extra_non_grid_nodes": [{"role": "iframe", "name": "reCAPTCHA challenge"}]},
                "AUTH_REQUIRED",
            ),
            (
                "region_block",
                {"extra_non_grid_nodes": [{"role": "static", "name": "当前地区不支持 Google Flow"}]},
                "REGION_UNSUPPORTED",
            ),
            ("open_file_dialog", {"file_dialog_open": True}, "CAPABILITY_UNAVAILABLE"),
            ("global_settings_open", {"global_settings_open": True}, "CAPABILITY_UNAVAILABLE"),
        )
        for label, kwargs, expected_code in gate_cases:
            rig = _FlowAtspiProjectRig(card_count=50, balance_inline=True, **kwargs)
            with self.subTest(gate=label), self._wire_driver(rig):
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.req_15s)
                self.assertEqual((err.exception.code, err.exception.not_submitted), (expected_code, True))

        # 导览与场景编辑页返回均可正常恢复并完成核价
        tour_rig = _FlowAtspiProjectRig(card_count=50, tour_open=True, balance_inline=True)
        with self._wire_driver(tour_rig):
            res = self.driver.quote(self.req_15s)
            self.assertEqual(res.credits, 45)
            self.assertFalse(tour_rig.tour_open)

        detail_rig = _FlowAtspiProjectRig(card_count=50, detail_mode=True, balance_inline=True)
        with self._wire_driver(detail_rig):
            res = self.driver.quote(self.req_15s)
            self.assertEqual(res.credits, 45)
            self.assertFalse(detail_rig.detail_mode)
            self.assertIn("detail_back", detail_rig.action_log)

        # 2) AT-SPI 层只读完整回退：当所有控件意外被包进 flow-grid-tile-container 时，自动完整扫描找回控件
        wrapped_rig = _FlowAtspiProjectRig(card_count=0, wrap_all_in_grid_tile=True)
        rc_w, snap_w = wrapped_rig.run_helper("snapshot", "quote")
        self.assertEqual(rc_w, 0)
        self.assertTrue(snap_w.get("fallback_from_quote"))
        self.assertEqual(snap_w.get("fallback_reason"), "empty_non_grid_controls")
        self.assertEqual(snap_w.get("snapshot_mode"), "full")
        self.assertTrue(any(c["name"] == "设置触发器" for c in snap_w["controls"]))

        # 3) 驱动层 QUOTE_UNAVAILABLE 只读完整回退：核价快照缺价格时触发一次只读 full snapshot，不产生额外点击
        fallback_rig = _FlowAtspiProjectRig(card_count=50, hide_price_in_quote=True, balance_inline=True)
        stderr_buf = io.StringIO()
        with self._wire_driver(fallback_rig), contextlib.redirect_stderr(stderr_buf):
            fb_res = self.driver.quote(self.req_15s)
        self.assertEqual((fb_res.credits, fb_res.observed_balance), (45, 25050))
        self.assertIn(("snapshot",), fallback_rig.atspi_invocations)
        self.assertIn("stage=quote_full_fallback reason=quote_unavailable", stderr_buf.getvalue())
        self.assertIn("fallbacks=1", stderr_buf.getvalue())

        # 4) 驱动层缺触发器只读完整回退：核价快照跳卡后未见设置触发器时，只读完整回退并可靠拦截登录门禁
        quote_no_trig = {
            "ok": True,
            "has_document": True,
            "doc_busy": False,
            "address_url": PROJECT_URL,
            "file_dialogs": [],
            "texts": ["Flow"],
            "cards": [],
            "controls": [
                {
                    "index": 0,
                    "role": "push button",
                    "name": "账号详情",
                    "text": "",
                    "description": "",
                    "states": ["enabled", "sensitive", "showing", "visible"],
                    "bbox": [1220, 20, 36, 36],
                }
            ],
            "snapshot_mode": "quote",
            "skipped_grid_tiles": 50,
            "walk_nodes_visited": 60,
        }
        full_with_auth = {
            "ok": True,
            "has_document": True,
            "doc_busy": False,
            "address_url": PROJECT_URL,
            "file_dialogs": [],
            "texts": ["Flow", "Sign in to continue"],
            "cards": [],
            "controls": [],
            "snapshot_mode": "full",
            "skipped_grid_tiles": 0,
            "walk_nodes_visited": 1200,
        }
        seen_cmds: list[tuple[str, ...]] = []

        def _fake_fb_atspi(*args: str, not_submitted: bool = True, timeout_s: float | None = None) -> dict[str, Any]:
            _ = (not_submitted, timeout_s)
            seen_cmds.append(tuple(args))
            if args == ("snapshot", "quote"):
                return dict(quote_no_trig)
            if args == ("snapshot",):
                return dict(full_with_auth)
            raise AssertionError(f"Unexpected call: {args}")

        stderr_fb2 = io.StringIO()
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_inspect_x11_file_dialog", return_value={"found": False}),
            mock.patch.object(self.driver, "_run_atspi", side_effect=_fake_fb_atspi),
            contextlib.redirect_stderr(stderr_fb2),
        ):
            with self.assertRaises(UiDriverError) as auth_err:
                self.driver.quote(self.req_15s)
        self.assertEqual((auth_err.exception.code, auth_err.exception.not_submitted), ("AUTH_REQUIRED", True))
        self.assertEqual(seen_cmds, [("snapshot", "quote"), ("snapshot",)])
        self.assertIn("stage=quote_full_fallback reason=missing_settings_trigger", stderr_fb2.getvalue())

    def test_veo_lite_8s_recoverable_to_omni_15s_x1_and_scan_count_comparison(self) -> None:
        # 1) 从选中的 Veo 3.1 - Lite (8s, x2, Veo 时长单选) 经二级菜单安全切回 Omni 1.2 Flash -> 切 x1 -> 调 15s -> 核对价格 45
        lite_rig = _FlowAtspiProjectRig(
            card_count=50,
            model="Veo 3.1 - Lite",
            duration=8,
            output_count=2,
            selected_lite_control=True,
            veo_duration_radios=True,
            balance_inline=True,
        )
        stderr_buf = io.StringIO()
        with self._wire_driver(lite_rig), contextlib.redirect_stderr(stderr_buf):
            res = self.driver.quote(self.req_15s)

        self.assertEqual((res.credits, res.output_count, res.observed_balance), (45, 1, 25050))
        self.assertEqual(lite_rig.model, "Omni 1.2 Flash")
        self.assertEqual(lite_rig.duration, 15)
        self.assertEqual(lite_rig.output_count, 1)
        self.assertFalse(lite_rig.popover_open)
        self.assertFalse(lite_rig.model_menu_open)
        self.assertIn("open_model_menu", lite_rig.action_log)
        self.assertIn("pick_model:Omni 1.2 Flash", lite_rig.action_log)
        self.assertIn("x1", lite_rig.action_log)
        self.assertIn("slider:15s", lite_rig.action_log)
        self.assertEqual(lite_rig.stats.get("in_card_descendant", {}).get("total", 0), 0)
        self.assertIn("stage=model_select mode=recovered_from_disallowed", stderr_buf.getvalue())
        lite_snap_count = sum(1 for inv in lite_rig.atspi_invocations if inv[0] == "snapshot")

        # 2) 模型按钮不回显模型名（text=""）但弹层选中控件为 Veo 3.1 - Lite 时同样可安全切回
        no_echo_rig = _FlowAtspiProjectRig(
            card_count=20,
            model="Veo 3.1 - Lite",
            duration=8,
            output_count=1,
            model_btn_echo=False,
            selected_lite_control=True,
            veo_duration_radios=True,
            balance_inline=True,
        )
        with self._wire_driver(no_echo_rig):
            res2 = self.driver.quote(self.req_15s)
        self.assertEqual((res2.credits, res2.output_count), (45, 1))
        self.assertEqual(no_echo_rig.model, "Omni 1.2 Flash")
        self.assertEqual(no_echo_rig.duration, 15)

        # 3) 真实控件状态减扫对比：已在 Omni 1.2 Flash / 15s / x1 时，扫描次数显著少于从 Lite 切回路径
        steady_rig = _FlowAtspiProjectRig(
            card_count=50,
            model="Omni 1.2 Flash",
            duration=15,
            output_count=1,
            balance_inline=True,
        )
        with self._wire_driver(steady_rig):
            res3 = self.driver.quote(self.req_15s)
        self.assertEqual((res3.credits, res3.output_count), (45, 1))
        steady_snap_count = sum(1 for inv in steady_rig.atspi_invocations if inv[0] == "snapshot")
        self.assertEqual(steady_snap_count, 3)  # 初始页 + 打开弹层 + 关闭弹层
        self.assertLess(steady_snap_count, lite_snap_count)

        # 4) x2 -> x1 价格已在首帧刷新时省去多余一次快照（对比价格延迟刷新的对照组）
        fast_x_rig = _FlowAtspiProjectRig(
            card_count=10, model="Omni 1.2 Flash", duration=15, output_count=2, balance_inline=True, price_delayed_on_x=False
        )
        slow_x_rig = _FlowAtspiProjectRig(
            card_count=10, model="Omni 1.2 Flash", duration=15, output_count=2, balance_inline=True, price_delayed_on_x=True
        )
        with self._wire_driver(fast_x_rig):
            self.assertEqual(self.driver.quote(self.req_15s).credits, 45)
        with self._wire_driver(slow_x_rig):
            self.assertEqual(self.driver.quote(self.req_15s).credits, 45)
        fast_x_snaps = sum(1 for inv in fast_x_rig.atspi_invocations if inv[0] == "snapshot")
        slow_x_snaps = sum(1 for inv in slow_x_rig.atspi_invocations if inv[0] == "snapshot")
        self.assertEqual(fast_x_snaps + 1, slow_x_snaps)

    def test_veo_lite_switch_failures_never_allow_lite_disabled_or_stale_price(self) -> None:
        fail_cases = (
            ("only_lite_or_deprecated_menu", {"menu_variant": "only_lite"}),
            ("disabled_omni_in_menu", {"menu_variant": "disabled_omni"}),
            ("deprecated_omni_in_desc", {"menu_variant": "deprecated_in_desc"}),
            ("silent_switch_failure_stays_lite", {"menu_variant": "normal", "switch_fails_silently": True}),
            (
                "silent_switch_failure_no_btn_echo",
                {"menu_variant": "normal", "model_btn_echo": False, "switch_fails_silently": True},
            ),
            ("missing_model_family_button", {"menu_variant": "no_model_btn"}),
            ("stale_price_after_8s_to_15s", {"menu_variant": "normal", "price_stale_on_duration": True}),
        )
        for label, overrides in fail_cases:
            rig = _FlowAtspiProjectRig(
                card_count=10,
                model="Veo 3.1 - Lite",
                duration=8,
                output_count=1,
                selected_lite_control=True,
                veo_duration_radios=True,
                balance_inline=True,
                **overrides,
            )
            clock = {"t": 0.0}

            def _tick() -> float:
                clock["t"] += 0.5
                return clock["t"]

            with self.subTest(case=label), self._wire_driver(rig), mock.patch.object(ui.time, "monotonic", side_effect=_tick):
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.req_15s)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertFalse(rig.popover_open, f"{label} 不得泄漏打开的设置弹层")
                self.assertFalse(rig.model_menu_open, f"{label} 不得泄漏打开的模型菜单")

    def test_menu_visibility_unselected_lite_fake_label_and_post_switch_risks(self) -> None:
        # 1) 隐藏残留的不可见 menu item 不得阻塞 already_active 快路径，亦不得伪造菜单未关闭
        hidden_rig = _FlowAtspiProjectRig(
            card_count=20,
            model="Omni 1.2 Flash",
            duration=15,
            output_count=1,
            hidden_stale_menu_item=True,
            balance_inline=True,
        )
        with self._wire_driver(hidden_rig):
            res = self.driver.quote(self.req_15s)
        self.assertEqual((res.credits, res.output_count), (45, 1))
        self.assertNotIn("open_model_menu", hidden_rig.action_log)

        # 2) 未选中 Lite 假标签（按钮回显 Omni，但弹层内存在未选中 Veo 3.1 - Lite 控件）：
        #    严禁走 already_active 快路径；开菜单重选并清除假标签后才可放行，若选中后仍残留则拒绝
        fake_recover_rig = _FlowAtspiProjectRig(
            card_count=10,
            model="Omni 1.2 Flash",
            duration=15,
            output_count=1,
            unselected_lite_control=True,
            balance_inline=True,
        )
        with self._wire_driver(fake_recover_rig):
            res_rec = self.driver.quote(self.req_15s)
        self.assertEqual((res_rec.credits, res_rec.output_count), (45, 1))
        self.assertIn("open_model_menu", fake_recover_rig.action_log, "存在未选中 Lite 假标签时必须开菜单核选")
        self.assertIn("pick_model:Omni 1.2 Flash", fake_recover_rig.action_log)

        # 3) 未选中 Lite 假标签选中后未清除 / 纯文本无选中态 Lite 选中后未切换 / defunct 菜单项均必须拒绝
        audit_fail_cases = (
            (
                "unselected_lite_persists_after_pick",
                {
                    "model": "Omni 1.2 Flash",
                    "duration": 15,
                    "unselected_lite_control": True,
                    "switch_fails_silently": True,
                },
            ),
            (
                "plain_text_lite_no_selected_ctrl_silent_fail",
                {
                    "model": "Veo 3.1 - Lite",
                    "duration": 15,
                    "model_btn_echo": False,
                    "selected_lite_control": False,
                    "veo_duration_radios": False,
                    "switch_fails_silently": True,
                },
            ),
            (
                "defunct_omni_menu_item",
                {
                    "model": "Veo 3.1 - Lite",
                    "duration": 8,
                    "selected_lite_control": True,
                    "veo_duration_radios": True,
                    "menu_variant": "defunct_omni",
                },
            ),
        )
        for label, overrides in audit_fail_cases:
            rig = _FlowAtspiProjectRig(card_count=10, output_count=1, balance_inline=True, **overrides)
            clock = {"t": 0.0}

            def _tick() -> float:
                clock["t"] += 0.5
                return clock["t"]

            with self.subTest(audit=label), self._wire_driver(rig), mock.patch.object(ui.time, "monotonic", side_effect=_tick):
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.req_15s)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertFalse(rig.popover_open, f"{label} 不得泄漏打开的设置弹层")
                self.assertFalse(rig.model_menu_open, f"{label} 不得泄漏打开的模型菜单")


if __name__ == "__main__":
    unittest.main(verbosity=2)
