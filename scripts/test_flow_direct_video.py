#!/usr/bin/env python3
"""Focused regression tests for Flow project tour skip, new Agent -> `/video` direct switch, and Global Settings guards."""

from __future__ import annotations

import pathlib
import tempfile
import unittest
from typing import Any
from unittest import mock

from scripts import flow_browser_ui as ui
from scripts.flow_browser_contract import UiDriverError, UiQuoteRequest, UiSubmitRequest

AGENT_ENTRY_NAME = "描述您的目标，输入 @ 添加媒体，输入 / 直接撰写提示词"
DIRECT_ENTRY_NAME = "请描述视频内容"
PROJECT_URL = "https://flow.google.com/project/proj-direct-01"
RECAPTCHA_FOOTER = "本网站受 reCAPTCHA 保护并适用 Google 隐私权政策和服务条款。"


def _btn(
    index: int,
    name: str,
    *,
    role: str = "button",
    text: str = "",
    description: str = "",
    states: list[str] | None = None,
    bbox: list[int] | None = None,
) -> dict[str, Any]:
    return {
        "index": index,
        "role": role,
        "name": name,
        "text": text,
        "description": description,
        "states": list(states if states is not None else ["enabled", "sensitive", "showing", "visible"]),
        "bbox": list(bbox if bbox is not None else [100, 100, 80, 32]),
    }


def _entry(
    index: int,
    name: str,
    *,
    text: str = "",
    has_draft: bool | None = False,
    states: list[str] | None = None,
    bbox: list[int] | None = None,
) -> dict[str, Any]:
    ctrl: dict[str, Any] = {
        "index": index,
        "role": "entry",
        "name": name,
        "text": text,
        "description": "",
        "states": list(
            states
            if states is not None
            else ["editable", "enabled", "focusable", "multi line", "sensitive", "showing", "visible"]
        ),
        "bbox": list(bbox if bbox is not None else [300, 800, 420, 36]),
    }
    if has_draft is not None:
        ctrl["has_draft"] = has_draft
    return ctrl


class _MockFlowProjectPage:
    """Minimal stateful Flow project simulator wired into `OfficialFlowUiDriver`."""

    def __init__(self, *, mode: str = "new_agent", tour_open: bool = False) -> None:
        self.url = PROJECT_URL
        self.mode = mode  # new_agent | direct_video | old_native | global_settings | missing_trigger
        self.tour_open = tour_open
        self.slash_menu_open = False
        self.popover_open = False
        self.model_menu_open = False
        self.model_label = "Omni 1.2 Flash"
        self.entry_text = "\ufffc" if mode == "new_agent" else ""
        self.entry_has_draft: bool | None = False
        self.entry_focused = False
        self.other_focused = False
        self.generate_enabled = False
        self.entry_bbox = [300, 800, 420, 36]
        self.tour_skip_bbox = [520, 340, 72, 32]
        self.tour_next_bbox = [610, 340, 72, 32]
        self.slash_video_bbox = [320, 710, 260, 34]
        self.slash_image_bbox = [320, 670, 260, 34]
        self.slash_items_override: list[dict[str, Any]] | None = None
        self.switch_after_video_click = True
        self.post_click_url: str | None = None
        self.post_click_missing_remove_cmd = False
        self.post_click_missing_trigger = False
        self.post_click_global_settings = False
        self.extra_texts: list[str] = []
        self.extra_controls: list[dict[str, Any]] = []
        self.force_focus_response: dict[str, Any] | None = None
        self.drift_entry_index = False
        self.global_settings_clicked = False
        self.generate_clicks = 0
        self.keys: list[str] = []
        self.pasted: list[str] = []
        self.bbox_clicks: list[list[int]] = []
        self.control_clicks: list[str] = []
        self.atspi_calls: list[tuple[str, ...]] = []

    def snapshot(self, *, not_submitted: bool = True) -> dict[str, Any]:
        _ = not_submitted
        controls: list[dict[str, Any]] = []

        def add(ctrl: dict[str, Any]) -> dict[str, Any]:
            ctrl["index"] = len(controls)
            controls.append(ctrl)
            return ctrl

        if self.drift_entry_index:
            add(_btn(0, "动态通知"))

        # 顶栏常驻单行标题、普通「设置」按钮（非触发器）与账号入口
        add(
            _entry(
                0,
                "可编辑文本",
                text="12月 16 - 11:00",
                has_draft=None,
                states=["editable", "enabled", "sensitive", "showing", "single line", "visible"],
                bbox=[60, 20, 140, 24],
            )
        )
        add(_btn(0, "设置", text="设置", bbox=[1160, 20, 44, 32]))
        add(_btn(0, "账号详情", bbox=[1220, 20, 36, 36]))

        texts = ["Flow", "ULTRA", "25,050 个 Google Flow 点数", RECAPTCHA_FOOTER, *self.extra_texts]
        add(_btn(0, "隐私权政策", role="link", bbox=[900, 920, 60, 18]))
        add(_btn(0, "服务条款", role="link", bbox=[970, 920, 60, 18]))

        if self.mode == "global_settings":
            texts.append("使用新的 Flow 智能体")
            add(_btn(0, "使用新的 Flow 智能体", role="toggle button", states=["enabled", "pressed", "showing", "visible"]))

        if self.mode == "new_agent":
            entry_states = ["editable", "enabled", "focusable", "multi line", "sensitive", "showing", "visible"]
            if self.entry_focused:
                entry_states.append("focused")
            add(
                _entry(
                    0,
                    AGENT_ENTRY_NAME,
                    text=self.entry_text,
                    has_draft=self.entry_has_draft,
                    states=entry_states,
                    bbox=self.entry_bbox,
                )
            )
            agent_btn_states = ["enabled", "sensitive", "showing", "visible"]
            if self.other_focused:
                agent_btn_states.append("focused")
            add(_btn(0, "Agent settings, Standard", description="智能体设置", states=agent_btn_states, bbox=[240, 848, 120, 30]))
            gen_states = ["enabled", "sensitive", "showing", "visible"] if self.generate_enabled else ["showing", "visible"]
            add(_btn(0, "开始生成", role="push button", states=gen_states, bbox=[760, 848, 80, 32]))
            if self.slash_menu_open:
                if self.slash_items_override is not None:
                    for item in self.slash_items_override:
                        add(dict(item))
                else:
                    add(
                        _btn(
                            0,
                            "/image Generate an image directly",
                            role="list item",
                            text="/image Generate an image directly",
                            bbox=self.slash_image_bbox,
                        )
                    )
                    add(
                        _btn(
                            0,
                            "/video Generate a video directly",
                            role="list item",
                            text="/video Generate a video directly",
                            bbox=self.slash_video_bbox,
                        )
                    )

        elif self.mode in ("direct_video", "old_native"):
            entry_name = DIRECT_ENTRY_NAME if self.mode == "direct_video" else "您希望创作什么？"
            add(_entry(0, entry_name, text=self.entry_text, has_draft=self.entry_has_draft, bbox=self.entry_bbox))
            if self.mode == "direct_video" and not self.post_click_missing_remove_cmd:
                add(_btn(0, "移除命令", text="移除命令", bbox=[240, 848, 76, 28]))
            if not self.post_click_missing_trigger:
                add(
                    _btn(
                        0,
                        "设置触发器",
                        role="push button",
                        text="视频 · 720p · 8 秒x1",
                        states=["enabled", "expandable", "has popup", "sensitive", "showing", "visible"],
                        bbox=[580, 848, 140, 30],
                    )
                )
            has_prompt = bool(self.entry_text.strip(" \n\t\r\ufffc\u200b"))
            gen_states = ["enabled", "sensitive", "showing", "visible"] if has_prompt else ["showing", "visible"]
            add(_btn(0, "开始生成", role="push button", states=gen_states, bbox=[760, 848, 80, 32]))
            if self.popover_open:
                texts.extend(
                    ["模式", "视频", "模型", self.model_label, "视频分辨率", "720p", "时长", "8 秒", "时长 8 秒 生成将消耗", "生成将消耗", "24 个点数", "x1"]
                )
                add(_btn(0, "视频", role="radio button", states=["checkable", "checked", "enabled", "showing", "visible"]))
                add(
                    _btn(
                        0,
                        "选择模型系列",
                        role="push button",
                        text=self.model_label,
                        states=["enabled", "expandable", "has popup", "showing", "visible"],
                    )
                )
                add(_btn(0, "16:9", role="radio button", states=["checkable", "checked", "enabled", "showing", "visible"]))
                add(_btn(0, "720p", role="radio button", states=["checkable", "checked", "enabled", "showing", "visible"]))
                add(_btn(0, "x1", role="radio button", states=["checkable", "checked", "enabled", "showing", "visible"]))
                if self.model_menu_open:
                    add(
                        _btn(
                            0,
                            self.model_label,
                            role="menu item",
                            text=self.model_label,
                            states=["enabled", "sensitive", "showing", "visible"],
                        )
                    )

        if self.tour_open:
            texts.append("Flow 的新功能，第 1 步（共 5 步）")
            add(_btn(0, "下一步", text="下一步", bbox=self.tour_next_bbox))
            add(_btn(0, "跳过", text="跳过", bbox=self.tour_skip_bbox))

        for extra in self.extra_controls:
            add(dict(extra))

        return {
            "ok": True,
            "has_document": True,
            "doc_busy": False,
            "address_url": self.url,
            "file_dialogs": [],
            "texts": texts,
            "cards": [],
            "controls": controls,
        }

    def run_atspi(self, *args: str, not_submitted: bool = True) -> dict[str, Any]:
        _ = not_submitted
        self.atspi_calls.append(args)
        if args[0] == "snapshot":
            return self.snapshot()
        if args[0] == "act" and len(args) >= 3 and args[2] == "focus":
            if self.force_focus_response is not None:
                return dict(self.force_focus_response)
            idx = int(args[1])
            snap = self.snapshot()
            ctrl = snap["controls"][idx]
            require_blank = len(args) >= 4 and args[3] == "require_blank"
            if require_blank and not ui._is_editable_entry_verified_blank(ctrl):
                return {"ok": True, "focused": False, "has_draft": True, "reason": "DRAFT_NOT_EMPTY", "bbox": ctrl["bbox"]}
            self.entry_focused = True
            return {"ok": True, "focused": True, "has_draft": False, "name": ctrl["name"], "bbox": ctrl["bbox"]}
        raise AssertionError(f"Unexpected _run_atspi args: {args}")

    def click_bbox(self, bbox: list[Any], *, not_submitted: bool = True) -> None:
        _ = not_submitted
        self.bbox_clicks.append(list(bbox))
        if self.tour_open and bbox == self.tour_skip_bbox:
            self.tour_open = False
        elif bbox == self.entry_bbox:
            self.entry_focused = True
        elif self.slash_menu_open and bbox == self.slash_video_bbox:
            self.slash_menu_open = False
            if self.post_click_url is not None:
                self.url = self.post_click_url
            if self.post_click_global_settings:
                self.mode = "global_settings"
            elif self.switch_after_video_click:
                self.mode = "direct_video"
                self.entry_text = ""
                self.entry_has_draft = False

    def click_control(self, ctrl: dict[str, Any], *, not_submitted: bool = True, submitting: bool = False) -> None:
        _ = (not_submitted, submitting)
        name = str(ctrl.get("name", ""))
        self.control_clicks.append(name)
        if name == "设置":
            self.global_settings_clicked = True
            self.mode = "global_settings"
        elif name == "设置触发器":
            self.popover_open = True
        elif name == "选择模型系列":
            self.model_menu_open = True
        elif name == self.model_label:
            self.model_menu_open = False
        elif name == "开始生成":
            self.generate_clicks += 1

    def press_key(self, key: str, *, not_submitted: bool = True) -> None:
        _ = not_submitted
        self.keys.append(key)
        if key == "slash" and self.mode == "new_agent":
            # 与线上实测一致：按 `/` 弹出命令菜单时，输入框 AT-SPI 文本仍为 `\ufffc` 且 has_draft=True。
            self.entry_text = "\ufffc"
            self.entry_has_draft = True
            self.slash_menu_open = True
        elif key == "Escape":
            self.slash_menu_open = False
            self.popover_open = False
            self.model_menu_open = False

    def paste_text(self, text: str, *, not_submitted: bool = True) -> None:
        _ = not_submitted
        self.pasted.append(text)
        self.entry_text = text
        self.entry_has_draft = bool(text.strip())


class TestFlowDirectVideoSwitch(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self._tmp.name)
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
        )
        self.quote_req = UiQuoteRequest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Sunlit espresso pour in slow motion",
            parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
            output_count=1,
        )
        self.submit_req = UiSubmitRequest(
            attempt_id="att-direct-video-1",
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Sunlit espresso pour in slow motion",
            parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "outputCount": 1},
            output_count=1,
            quote_id="qt-direct-1",
            max_credits=24,
            unit="flow_video_credits",
            image_paths=(),
            output_dir=self.root / "media" / "att-direct-video-1" / "raw",
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _wire_page(self, page: _MockFlowProjectPage, *, fast_clock: bool = False):
        stack: list[Any] = [
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_snapshot", side_effect=page.snapshot),
            mock.patch.object(self.driver, "_run_atspi", side_effect=page.run_atspi),
            mock.patch.object(self.driver, "_click_bbox", side_effect=page.click_bbox),
            mock.patch.object(self.driver, "_click_control", side_effect=page.click_control),
            mock.patch.object(self.driver, "_press_key", side_effect=page.press_key),
            mock.patch.object(self.driver, "_paste_text", side_effect=page.paste_text),
            mock.patch.object(ui.time, "sleep"),
        ]
        if fast_clock:
            clock = {"t": 0.0}

            def _tick() -> float:
                clock["t"] += 1.0
                return clock["t"]

            stack.append(mock.patch.object(ui.time, "monotonic", side_effect=_tick))
        return stack

    def test_tour_skip_new_agent_switch_quote_submit_and_idempotency(self) -> None:
        page = _MockFlowProjectPage(mode="new_agent", tour_open=True)
        patches = self._wire_page(page)
        with patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7]:
            res = self.driver.quote(self.quote_req)
            self.assertEqual((res.credits, res.observed_balance), (24, 25050))
            self.assertFalse(page.tour_open)
            self.assertEqual(page.mode, "direct_video")
            self.assertFalse(page.global_settings_clicked)
            self.assertIn(page.tour_skip_bbox, page.bbox_clicks)
            self.assertNotIn(page.tour_next_bbox, page.bbox_clicks)
            self.assertIn(page.slash_video_bbox, page.bbox_clicks)
            self.assertNotIn(page.slash_image_bbox, page.bbox_clicks)
            self.assertEqual([k for k in page.keys if k == "slash"], ["slash"])
            self.assertNotIn("Return", page.keys)
            self.assertEqual(page.pasted, [])
            self.assertTrue(
                any(call[:1] == ("act",) and call[2:4] == ("focus", "require_blank") for call in page.atspi_calls)
            )

            # 第二次直接提交：已在 `/video` 原生模式，绝不重复按 `/` 或点导览
            sub = self.driver.submit(self.submit_req)
            self.assertEqual((sub.state, sub.not_submitted), ("submitted", False))
            self.assertEqual([k for k in page.keys if k == "slash"], ["slash"])
            self.assertEqual(page.pasted, [self.submit_req.prompt])
            self.assertEqual(page.generate_clicks, 1)

            # 切入原生后仍保持原有模型门禁：Lite 冒充必须被拒绝
            page.entry_text = ""
            page.model_label = "Omni 1.2 Flash Lite"
            with self.assertRaises(UiDriverError) as lite_err:
                self.driver.quote(self.quote_req)
            self.assertEqual((lite_err.exception.code, lite_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

    def test_global_settings_never_misclicked_and_open_global_settings_blocked(self) -> None:
        # 1) `_find_settings_trigger_button` 绝不把顶栏普通「设置」或智能体页「Settings」误判为触发器
        top_settings = _btn(0, "设置", text="设置")
        agent_btn = _btn(1, "Agent settings, Standard", description="智能体设置")
        en_settings = _btn(2, "Settings", text="")
        self.assertEqual(ui._find_settings_trigger_button([top_settings]), (None, False))
        self.assertEqual(ui._find_settings_trigger_button([top_settings, agent_btn]), (None, False))
        self.assertEqual(ui._find_settings_trigger_button([en_settings, agent_btn]), (None, False))
        self.assertEqual(ui._find_settings_trigger_button([en_settings], official_flow_project=True), (None, False))
        # 非项目合成内联页仍保留兼容
        self.assertEqual(ui._find_settings_trigger_button([en_settings], official_flow_project=False), (en_settings, False))

        # 2) 官方项目页只有顶栏「设置」且无「设置触发器」-> 0 点击拒绝，绝不误开全局设置
        for mode in ("missing_trigger", "global_settings"):
            page = _MockFlowProjectPage(mode=mode)
            patches = self._wire_page(page)
            with self.subTest(mode=mode), patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7]:
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.quote_req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertFalse(page.global_settings_clicked)
                self.assertEqual(page.control_clicks, [])
                self.assertEqual(page.bbox_clicks, [])
                self.assertEqual(page.keys, [])

        # 3) 官方项目页无「设置触发器」时，仅历史卡片/散落叙述提到 Omni 1.2 Flash 或缺少实际时长，均不得误放行或误点「设置」
        inline_reject_cases = (
            (
                "history_card_model_mention",
                ["Model: Omni 1.2 Flash", "8s", "Balance: 1000"],
                [{"card_id": "vid-old-1", "name": "Old clip", "texts": ["Model: Omni 1.2 Flash"], "control_indices": []}],
                self.quote_req,
            ),
            (
                "scattered_narrative_mention",
                ["Last clip rendered by Omni 1.2 Flash", "8s", "Balance: 1000"],
                [],
                self.quote_req,
            ),
            (
                "explicit_model_without_duration",
                ["Model: Omni 1.2 Flash", "Balance: 1000"],
                [],
                UiQuoteRequest(
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt="Sunlit espresso pour in slow motion",
                    parameters={"aspectRatio": "16:9", "resolution": "720p"},
                    output_count=1,
                ),
            ),
        )
        for label, extra_texts, cards, req_obj in inline_reject_cases:
            snap = {
                "ok": True,
                "has_document": True,
                "doc_busy": False,
                "address_url": PROJECT_URL,
                "file_dialogs": [],
                "texts": extra_texts,
                "cards": cards,
                "controls": [
                    _btn(0, "设置", text="设置"),
                    _btn(1, "Generate 24 credits", role="button", text="Generate 24 credits"),
                ],
            }
            with (
                self.subTest(inline_reject=label),
                mock.patch.object(self.driver, "_ensure_browser_alive"),
                mock.patch.object(self.driver, "_snapshot", return_value=snap),
                mock.patch.object(self.driver, "_click_control") as click_ctrl,
                mock.patch.object(self.driver, "_click_bbox") as click_bbox,
            ):
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(req_obj)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                click_ctrl.assert_not_called()
                click_bbox.assert_not_called()

    def test_tour_skip_rejects_draft_consent_ambiguous_and_non_project_routes(self) -> None:
        cases = (
            ("user_text_draft", {"entry_text": "用户草稿", "entry_has_draft": True}, "CAPABILITY_UNAVAILABLE"),
            ("unverified_ufffc", {"entry_text": "\ufffc", "entry_has_draft": None}, "CAPABILITY_UNAVAILABLE"),
            ("consent_terms", {"extra_texts": ["请同意条款后继续"]}, "CAPABILITY_UNAVAILABLE"),
            ("payment_modal", {"extra_texts": ["Add payment method"]}, "CAPABILITY_UNAVAILABLE"),
            ("duplicate_skip", {"extra_controls": [_btn(99, "跳过", text="跳过", bbox=[520, 390, 72, 32])]}, "CAPABILITY_UNAVAILABLE"),
            ("edit_detail_route", {"url": f"{PROJECT_URL}/edit/asset-9"}, "CAPABILITY_UNAVAILABLE"),
        )
        for label, overrides, expected_code in cases:
            page = _MockFlowProjectPage(mode="new_agent", tour_open=True)
            for k, v in overrides.items():
                setattr(page, k, v)
            patches = self._wire_page(page)
            with self.subTest(case=label), patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7]:
                snap = page.snapshot()
                self.assertIs(self.driver._dismiss_flow_feature_tour_overlay(snap, not_submitted=True), snap)
                self.assertEqual(page.bbox_clicks, [])
                self.assertEqual(page.control_clicks, [])
                if label != "edit_detail_route":
                    with self.assertRaises(UiDriverError) as err:
                        self.driver.quote(self.quote_req)
                    self.assertEqual((err.exception.code, err.exception.not_submitted), (expected_code, True))
                    self.assertEqual(page.bbox_clicks, [])
                    self.assertEqual(page.keys, [])

    def test_new_agent_draft_and_focus_guards_stop_before_slash(self) -> None:
        cases = (
            ("text_draft", {"entry_text": "不要覆盖我的草稿", "entry_has_draft": True}),
            ("ufffc_has_draft", {"entry_text": "\ufffc", "entry_has_draft": True}),
            ("enabled_generate", {"generate_enabled": True}),
            ("atspi_draft_not_empty", {"force_focus_response": {"ok": True, "focused": False, "has_draft": True, "reason": "DRAFT_NOT_EMPTY", "bbox": [300, 800, 420, 36]}}),
            ("no_focus_and_zero_bbox", {"entry_bbox": [0, 0, 0, 0], "force_focus_response": {"ok": True, "focused": False, "has_draft": False, "name": AGENT_ENTRY_NAME, "bbox": [0, 0, 0, 0]}}),
            ("other_control_focused", {"other_focused": True}),
            ("persistent_index_drift", {"drift_entry_index": True, "force_focus_response": {"ok": True, "focused": True, "has_draft": False, "name": "别的输入框", "bbox": [300, 800, 420, 36]}}),
        )
        for label, overrides in cases:
            page = _MockFlowProjectPage(mode="new_agent", tour_open=False)
            for k, v in overrides.items():
                setattr(page, k, v)
            patches = self._wire_page(page)
            with self.subTest(case=label), patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7]:
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.quote_req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertEqual(page.keys, [], f"{label} 不得触发任何按键")
                self.assertFalse(page.global_settings_clicked)
                self.assertEqual(page.pasted, [])

    def test_slash_and_post_switch_failures_dismiss_menu_without_mutating_draft(self) -> None:
        video_item = _btn(0, "/video Generate a video directly", role="list item", text="/video Generate a video directly", bbox=[320, 710, 260, 34])
        image_item = _btn(0, "/image Generate an image directly", role="list item", text="/image Generate an image directly", bbox=[320, 670, 260, 34])
        spoof_video_item = _btn(0, "/video Delete all project clips", role="list item", text="/video Delete all project clips", bbox=[320, 710, 260, 34])
        bad_menu_cases = (
            ("missing_video_only_image", [image_item]),
            ("prefix_spoof_video_delete", [image_item, spoof_video_item]),
            ("duplicate_video", [video_item, dict(video_item, bbox=[320, 750, 260, 34])]),
            ("disabled_video", [dict(video_item, states=["showing", "visible"])]),
            ("invalid_video_bbox", [dict(video_item, bbox=[320, 710, 0, 0])]),
        )
        for label, items in bad_menu_cases:
            page = _MockFlowProjectPage(mode="new_agent")
            page.slash_items_override = items
            patches = self._wire_page(page, fast_clock=True)
            with self.subTest(menu_case=label), patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7], patches[8]:
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.quote_req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertNotIn("Return", page.keys)
                self.assertNotIn("BackSpace", page.keys, "输入框为 \\ufffc/不明内容时绝不误删")
                self.assertIn("Escape", page.keys)
                self.assertFalse(page.slash_menu_open)
                self.assertNotIn(page.slash_video_bbox, page.bbox_clicks)

        # 点击 `/video` 后未切回原生、缺「移除命令」/「设置触发器」、串项目或误开全局设置 -> 一律拒绝且不误删
        post_cases = (
            ("stays_in_agent", {"switch_after_video_click": False}),
            ("missing_remove_cmd", {"post_click_missing_remove_cmd": True}),
            ("missing_trigger", {"post_click_missing_trigger": True}),
            ("drifted_project", {"post_click_url": "https://flow.google.com/project/other-proj"}),
            ("opened_global_settings", {"post_click_global_settings": True}),
        )
        for label, overrides in post_cases:
            page = _MockFlowProjectPage(mode="new_agent")
            for k, v in overrides.items():
                setattr(page, k, v)
            patches = self._wire_page(page, fast_clock=True)
            with self.subTest(post_case=label), patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7], patches[8]:
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.quote_req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertNotIn("Return", page.keys)
                self.assertNotIn("BackSpace", page.keys)

    def test_old_native_page_remains_compatible_without_slash(self) -> None:
        page = _MockFlowProjectPage(mode="old_native")
        patches = self._wire_page(page)
        with patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7]:
            res = self.driver.quote(self.quote_req)
            self.assertEqual((res.credits, res.observed_balance), (24, 25050))
            self.assertNotIn("slash", page.keys)
            self.assertFalse(page.global_settings_clicked)

    def test_chinese_and_english_slash_video_exact_whitelist_and_fake_menu_rejection(self) -> None:
        # 1) 中文精确白名单 `/video 直接生成视频` 与无空格拼接 `/video直接生成视频` 均可自动切入并完成报价与提交
        for idx_zh, zh_label in enumerate(("/video 直接生成视频", "/video直接生成视频")):
            page = _MockFlowProjectPage(mode="new_agent")
            page.slash_items_override = [
                _btn(
                    0,
                    "/image 直接生成图片",
                    role="list item",
                    text="/image 直接生成图片",
                    bbox=page.slash_image_bbox,
                ),
                _btn(
                    0,
                    zh_label,
                    role="list item",
                    text=zh_label,
                    bbox=page.slash_video_bbox,
                ),
            ]
            patches = self._wire_page(page)
            zh_submit_req = UiSubmitRequest(
                attempt_id=f"att-direct-video-zh-{idx_zh}",
                channel=self.submit_req.channel,
                model_id=self.submit_req.model_id,
                prompt=self.submit_req.prompt,
                parameters=dict(self.submit_req.parameters),
                output_count=self.submit_req.output_count,
                quote_id=f"qt-direct-zh-{idx_zh}",
                max_credits=self.submit_req.max_credits,
                unit=self.submit_req.unit,
                image_paths=(),
                output_dir=self.root / "media" / f"att-direct-video-zh-{idx_zh}" / "raw",
            )
            with self.subTest(zh_label=zh_label), patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7]:
                res = self.driver.quote(self.quote_req)
                self.assertEqual((res.credits, res.observed_balance), (24, 25050))
                self.assertEqual(page.mode, "direct_video")
                self.assertIn(page.slash_video_bbox, page.bbox_clicks)
                self.assertNotIn(page.slash_image_bbox, page.bbox_clicks)
                self.assertEqual([k for k in page.keys if k == "slash"], ["slash"])
                self.assertFalse(page.global_settings_clicked)

                sub = self.driver.submit(zh_submit_req)
                self.assertEqual((sub.state, sub.not_submitted), ("submitted", False))
                self.assertEqual(page.generate_clicks, 1)

        # 2) 全英文新版智能体入口 + 英文 `/video Generate a video directly` -> 英文直接视频原生页
        en_page = _MockFlowProjectPage(mode="new_agent")
        orig_snapshot = en_page.snapshot
        orig_click_control = en_page.click_control

        def _en_snapshot(*, not_submitted: bool = True) -> dict[str, Any]:
            snap = orig_snapshot(not_submitted=not_submitted)
            for ctrl in snap["controls"]:
                if ctrl.get("name") == AGENT_ENTRY_NAME:
                    ctrl["name"] = "Describe your goal, type @ to add media, type / to write a prompt directly"
                elif ctrl.get("name") == DIRECT_ENTRY_NAME:
                    ctrl["name"] = "Describe the video"
                elif ctrl.get("name") == "移除命令":
                    ctrl["name"] = "Remove command"
                    ctrl["text"] = "Remove command"
                elif ctrl.get("name") == "设置触发器":
                    ctrl["name"] = "Settings trigger"
                    ctrl["text"] = "Video · 720p · 8s x1"
            return snap

        def _en_click_control(ctrl: dict[str, Any], *, not_submitted: bool = True, submitting: bool = False) -> None:
            if ctrl.get("name") == "Settings trigger":
                en_page.control_clicks.append("Settings trigger")
                en_page.popover_open = True
                return
            orig_click_control(ctrl, not_submitted=not_submitted, submitting=submitting)

        en_page.snapshot = _en_snapshot  # type: ignore[method-assign]
        en_page.click_control = _en_click_control  # type: ignore[method-assign]
        patches = self._wire_page(en_page)
        with patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7]:
            res = self.driver.quote(self.quote_req)
            self.assertEqual((res.credits, res.observed_balance), (24, 25050))
            self.assertEqual(en_page.mode, "direct_video")
            self.assertIn(en_page.slash_video_bbox, en_page.bbox_clicks)

        # 3) 中英文假菜单/前缀伪装/跨字段篡改/非 list item/in_grid/重名/停用 -> 全部拒绝且 Esc 关闭，不删草稿
        zh_valid = _btn(0, "/video 直接生成视频", role="list item", text="/video 直接生成视频", bbox=[320, 710, 260, 34])
        en_valid = _btn(0, "/video Generate a video directly", role="list item", text="/video Generate a video directly", bbox=[320, 750, 260, 34])
        zh_image = _btn(0, "/image 直接生成图片", role="list item", text="/image 直接生成图片", bbox=[320, 670, 260, 34])
        spoof_cases = (
            ("zh_delete_spoof", [zh_image, _btn(0, "/video 删除所有项目视频", role="list item", text="/video 删除所有项目视频", bbox=[320, 710, 260, 34])]),
            ("zh_suffix_spoof", [zh_image, _btn(0, "/video 直接生成视频 并删除旧片", role="list item", text="/video 直接生成视频 并删除旧片", bbox=[320, 710, 260, 34])]),
            ("zh_partial_non_exact", [zh_image, _btn(0, "/video 生成视频", role="list item", text="/video 生成视频", bbox=[320, 710, 260, 34])]),
            ("bare_slash_video", [zh_image, _btn(0, "/video", role="list item", text="/video", bbox=[320, 710, 260, 34])]),
            ("zh_text_field_tamper", [zh_image, _btn(0, "/video 直接生成视频", role="list item", text="/video 删除全部", bbox=[320, 710, 260, 34])]),
            ("zh_desc_field_tamper", [zh_image, _btn(0, "/video 直接生成视频", role="list item", text="/video 直接生成视频", description="删除项目", bbox=[320, 710, 260, 34])]),
            ("zh_wrong_role_button", [zh_image, _btn(0, "/video 直接生成视频", role="button", text="/video 直接生成视频", bbox=[320, 710, 260, 34])]),
            ("zh_in_grid_spoof", [zh_image, {**zh_valid, "in_grid": True}]),
            ("zh_disabled_item", [zh_image, {**zh_valid, "states": ["showing", "visible"]}]),
            ("duplicate_zh_and_en", [zh_image, zh_valid, en_valid]),
            ("mixed_zh_name_en_text", [zh_image, _btn(0, "/video 直接生成视频", role="list item", text="/video Generate a video directly", bbox=[320, 710, 260, 34])]),
        )
        for label, items in spoof_cases:
            page = _MockFlowProjectPage(mode="new_agent")
            page.slash_items_override = items
            patches = self._wire_page(page, fast_clock=True)
            with self.subTest(spoof=label), patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6], patches[7], patches[8]:
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(self.quote_req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertNotIn(page.slash_video_bbox, page.bbox_clicks)
                self.assertNotIn("Return", page.keys)
                self.assertNotIn("BackSpace", page.keys)
                self.assertIn("Escape", page.keys)
                self.assertFalse(page.slash_menu_open)


if __name__ == "__main__":
    unittest.main(verbosity=2)
