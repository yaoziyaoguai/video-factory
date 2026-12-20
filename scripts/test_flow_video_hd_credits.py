#!/usr/bin/env python3
"""Focused tests for authorized credit-based 1080p Flow video downloads, AT-SPI live recheck, and recovery."""

from __future__ import annotations

import hashlib
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import types
import unittest
from contextlib import redirect_stdout
from unittest import mock

from scripts import flow_browser_api as api
from scripts import flow_browser_ui as ui
from scripts.flow_browser_contract import (
    VALID_VIDEO_DOWNLOAD_OPTIONS,
    UiDriverError,
    UiQueryRequest,
    UiQuoteRequest,
    UiQuoteResult,
    UiSubmitRequest,
    UiTaskResult,
)
from scripts.ultra_media_common import TaskLedger


def _menu_item(
    name: str,
    *,
    index: int = 1,
    text: str | None = None,
    description: str = "",
    states: list[str] | None = None,
    menu_texts: list[str] | None = None,
    menu_extra_texts: list[str] | None = None,
    in_menu: bool = True,
    in_grid: bool = False,
) -> dict:
    return {
        "index": index,
        "role": "menu item",
        "name": name,
        "text": name if text is None else text,
        "description": description,
        "in_menu": in_menu,
        "in_grid": in_grid,
        "states": ["enabled", "expandable", "focusable", "sensitive", "showing", "visible"]
        if states is None
        else states,
        "menu_texts": [] if menu_texts is None else menu_texts,
        "menu_extra_texts": [] if menu_extra_texts is None else menu_extra_texts,
    }


def _write_mp4(path: pathlib.Path, duration_s: int, height: int = 1080) -> None:
    width = 1920 if height == 1080 else 1280
    path.parent.mkdir(parents=True, exist_ok=True)
    if shutil.which("ffmpeg"):
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                f"color=c=navy:s={width}x{height}:r=24:d={duration_s}",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                str(path),
            ],
            check=True,
        )
        return
    path.write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64)


class _FakeAtspiHarness:
    """In-process fake pyatspi desktop executing the real `_ATSPI_HELPER_SCRIPT`."""

    def __init__(self, *, address_url: str, duration_str: str, balance_text: str | None, menu_items: list):
        self.action_log: list[tuple[str, str]] = []
        self._address_url = address_url
        self._duration_str = duration_str
        self._balance_text = balance_text
        self._menu_items = menu_items
        self._build_tree()

    def _make_node(
        self,
        role: str,
        name: str = "",
        *,
        text: str = "",
        description: str = "",
        states: list[str] | None = None,
        attrs: dict[str, str] | None = None,
        children: list | None = None,
    ):
        action_log = self.action_log

        class _StateSet:
            def __init__(self, vals: list[str]) -> None:
                self._vals = vals

            def getStates(self) -> list[str]:
                return list(self._vals)

        class _TextIface:
            def __init__(self, value: str) -> None:
                self._value = value

            @property
            def characterCount(self) -> int:
                return len(self._value)

            def getText(self, start: int, end: int) -> str:
                return self._value[start:end]

        class _ActionIface:
            def __init__(self, label: str) -> None:
                self._label = label
                self.nActions = 1

            def getName(self, _idx: int) -> str:
                return "click"

            def doAction(self, _idx: int) -> bool:
                action_log.append(("click", self._label))
                return True

        class _CompIface:
            def getExtents(self, _coord: int):
                return types.SimpleNamespace(x=10, y=20, width=160, height=36)

        class _Node:
            def __init__(self) -> None:
                self._role = role
                self.name = name
                self.text = text
                self.description = description
                self._states = list(states or ["showing", "visible"])
                self._attrs = dict(attrs or {})
                self._children = list(children or [])

            @property
            def childCount(self) -> int:
                return len(self._children)

            def getChildAtIndex(self, idx: int):
                return self._children[idx]

            def getRoleName(self) -> str:
                return self._role

            def getState(self):
                return _StateSet(self._states)

            def getAttributes(self) -> list[str]:
                return [f"{k}:{v}" for k, v in self._attrs.items()]

            def queryText(self):
                if not self.text:
                    raise NotImplementedError
                return _TextIface(self.text)

            def queryAction(self):
                return _ActionIface(self.name)

            def queryComponent(self):
                return _CompIface()

        return _Node()

    def _build_tree(self) -> None:
        self.address_entry = self._make_node(
            "entry",
            "Address and search bar",
            text=self._address_url,
            states=["enabled", "sensitive", "showing", "visible"],
        )
        self.duration_node = self._make_node("static", self._duration_str)
        timeline = self._make_node(
            "section",
            attrs={"class": "editor-area"},
            children=[
                self._make_node("video", "生成的视频", attrs={"tag": "video"}),
                self._make_node("static", "当前时间："),
                self._make_node("static", "00:00:00"),
                self._make_node("static", "总时长："),
                self.duration_node,
            ],
        )
        self.balance_node = self._make_node("static", self._balance_text or "")
        self.menu_node = self._make_node("popup menu", children=self._menu_items)
        doc_children = [timeline, self.menu_node]
        if self._balance_text is not None:
            doc_children.insert(0, self.balance_node)
        self.doc = self._make_node(
            "document web",
            "Flow",
            states=["showing", "visible"],
            children=doc_children,
        )
        self.frame = self._make_node(
            "frame",
            "Flow - Chromium",
            states=["active", "showing", "visible"],
            children=[self.address_entry, self.doc],
        )
        self.app = self._make_node("application", "chromium", children=[self.frame])
        self.desktop = self._make_node("desktop", "desktop", children=[self.app])

    def run(self, *args: str) -> tuple[int, dict]:
        fake_pyatspi = types.ModuleType("pyatspi")
        fake_pyatspi.DESKTOP_COORDS = 0
        fake_pyatspi.stateToString = lambda s: str(s)
        fake_pyatspi.Registry = types.SimpleNamespace(getDesktop=lambda _i: self.desktop)

        class _GError(Exception):
            pass

        fake_gi = types.ModuleType("gi")
        fake_gi_repo = types.ModuleType("gi.repository")
        fake_gi_repo.GLib = types.SimpleNamespace(Error=_GError)
        fake_gi.repository = fake_gi_repo

        ns: dict = {"__name__": "__main__"}
        buf = io.StringIO()
        code = compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec")
        with (
            mock.patch.dict(sys.modules, {"pyatspi": fake_pyatspi, "gi": fake_gi, "gi.repository": fake_gi_repo}),
            mock.patch.object(sys, "argv", ["atspi_helper", *args]),
            redirect_stdout(buf),
        ):
            rc = 0
            try:
                exec(code, ns)
            except SystemExit as exc:
                rc = int(exc.code) if isinstance(exc.code, int) else 1
        lines = [ln for ln in buf.getvalue().splitlines() if ln.strip()]
        return rc, json.loads(lines[-1]) if lines else {}


class FlowVideoHdCreditsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.35,
        )

    def test_real_verified_15s_edit_page_option_and_siblings(self) -> None:
        """Verify exact real-machine 15s edit-page DOM evidence: balance 24135, 1080p 5 credits, 720p & 4K 75 siblings."""
        self.assertIn("1080p_credits", VALID_VIDEO_DOWNLOAD_OPTIONS)

        orig = _menu_item(
            "720p 原始尺寸",
            index=10,
            states=["enabled", "focusable", "sensitive", "showing", "visible"],
        )
        real_hd = _menu_item(
            "1080p 已高清重塑 · 消耗 5 个点数",
            index=11,
            text="1080p 已高清重塑 · 消耗 5 个点数",
            description="",
            states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"],
        )
        four_k = _menu_item(
            "4K 已高清重塑 · 消耗 75 个点数",
            index=12,
            text="4K 已高清重塑 · 消耗 75 个点数",
            description="",
            states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"],
        )
        controls = [orig, real_hd, four_k]

        # 1) 授权 15s (hdMaxCredits=5) + 实测余额 24135：选中 1080p 并分类为 1080p_credits
        choice, pending_hd = ui._video_download_options(
            controls,
            hd_max_credits=5,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=24135,
        )
        self.assertIsNotNone(choice)
        self.assertFalse(pending_hd)
        self.assertEqual(choice["name"], "1080p 已高清重塑 · 消耗 5 个点数")
        self.assertEqual(choice["download_option"], "1080p_credits")
        self.assertEqual(choice["download_pricing"], "explicit_credits")
        self.assertEqual(choice["download_expected_credits"], 5)

        # 2) 旧请求缺省 hdMaxCredits=None：绝不点击收费 1080p，回退原生 720p
        legacy_choice, legacy_pending = ui._video_download_options(
            controls,
            hd_max_credits=None,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=24135,
        )
        self.assertIsNotNone(legacy_choice)
        self.assertFalse(legacy_pending)
        self.assertEqual(legacy_choice["name"], "720p 原始尺寸")
        self.assertEqual(legacy_choice["download_option"], "720p_original")

        # 3) 预算不足 (0 / 4) 或可见余额不足 (0 / 4)：均跳过 1080p 并安全回退 720p
        for budget, bal in ((0, 24135), (4, 24135), (5, 4), (5, 0)):
            with self.subTest(budget=budget, bal=bal):
                fallback, pend = ui._video_download_options(
                    controls,
                    hd_max_credits=budget,
                    model_id="omni-flash-1.2",
                    duration_seconds=15,
                    available_balance=bal,
                )
                self.assertIsNotNone(fallback)
                self.assertFalse(pend)
                self.assertEqual(fallback["name"], "720p 原始尺寸")
                self.assertEqual(fallback["download_option"], "720p_original")

        # 4) 余额恰好等于页面价格 5：允许 1080p_credits
        exact_choice, _ = ui._video_download_options(
            controls,
            hd_max_credits=5,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=5,
        )
        self.assertEqual(exact_choice["download_option"], "1080p_credits")

        # 5) 4K 即使处于授权 15s 满预算或超标输入，也永不放行；超标预算 (>5 for 15s, >0 for 8s) 同样拒绝收费 1080p
        for hd_budget, dur in ((5, 15), (6, 15), (100, 15)):
            self.assertEqual(
                ui._video_download_options(
                    [four_k],
                    hd_max_credits=hd_budget,
                    model_id="omni-flash-1.2",
                    duration_seconds=dur,
                    available_balance=24135,
                ),
                (None, False),
            )
        for over_budget, dur in ((6, 15), (100, 15), (10**18, 15), (5.0, 15), (1, 8), (5, 8)):
            with self.subTest(over_budget=over_budget, dur=dur):
                rej, pend = ui._video_download_options(
                    controls,
                    hd_max_credits=over_budget,
                    model_id="omni-flash-1.2",
                    duration_seconds=dur,
                    available_balance=24135,
                )
                self.assertEqual(rej["download_option"], "720p_original")
                self.assertFalse(pend)

        # 6) 真实子节点拆分页结构（含独立中点/英文/子树）同样稳健识别
        split_variants = [
            _menu_item(
                "1080p 已高清重塑 · 消耗 5 个点数",
                index=11,
                menu_texts=["1080p 已高清重塑", "·", "消耗 5 个点数"],
                menu_extra_texts=["1080p 已高清重塑", "·", "消耗 5 个点数"],
            ),
            _menu_item(
                "1080p 已高清重塑 · 消耗 5 个点数",
                index=11,
                text="\ufffc",
                menu_texts=["1080p", "已高清重塑", "· 消耗 5 个点数"],
                menu_extra_texts=["1080p", "已高清重塑", "· 消耗 5 个点数"],
            ),
            _menu_item(
                "1080p 已高清重塑 · 消耗 5 个点数",
                index=11,
                text="\ufffc",
                menu_texts=["1080p", "已高清重塑 · 消耗 5 个点数"],
                menu_extra_texts=["1080p", "已高清重塑 · 消耗 5 个点数"],
            ),
            _menu_item(
                "1080p Upscaled · Costs 5 credits",
                index=11,
                text="1080p Upscaled · Costs 5 credits",
            ),
        ]
        for variant in split_variants:
            with self.subTest(variant=variant["name"], menu_texts=variant["menu_texts"]):
                picked, _ = ui._video_download_options(
                    [orig, variant, four_k],
                    hd_max_credits=5,
                    model_id="omni-flash-1.2",
                    duration_seconds=15,
                    available_balance=24135,
                )
                self.assertIsNotNone(picked)
                self.assertEqual(picked["download_option"], "1080p_credits")
                self.assertEqual(picked["download_expected_credits"], 5)

    def test_inline_atspi_helper_live_recheck_real_edit_page(self) -> None:
        """Run actual `_ATSPI_HELPER_SCRIPT` snapshot + `act` live recheck on real-shape 15s edit page."""
        editor_path = "flow.google.com/project/demo15/edit/asset15"
        editor_url = f"https://{editor_path}"
        hd_label = "1080p 已高清重塑 · 消耗 5 个点数"
        orig_label = "720p 原始尺寸"
        four_k_label = "4K 已高清重塑 · 消耗 75 个点数"

        harness = _FakeAtspiHarness(
            address_url=editor_url,
            duration_str="00:15:00",
            balance_text="24,135 个 Google Flow 点数",
            menu_items=[],
        )
        orig_acc = harness._make_node(
            "menu item",
            orig_label,
            text=orig_label,
            description="",
            states=["enabled", "focusable", "sensitive", "showing", "visible"],
        )
        hd_acc = harness._make_node(
            "menu item",
            hd_label,
            text=hd_label,
            description="",
            states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"],
        )
        four_k_acc = harness._make_node(
            "menu item",
            four_k_label,
            text=four_k_label,
            description="",
            states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"],
        )
        harness.menu_node._children = [orig_acc, hd_acc, four_k_acc]

        rc, snap = harness.run("snapshot")
        self.assertEqual(rc, 0)
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["video_duration_seconds"], 15)
        self.assertEqual(ui._extract_observed_balance(snap), 24135)
        menu_ctrls = [c for c in snap["controls"] if c.get("in_menu")]
        self.assertEqual([c["name"] for c in menu_ctrls], [orig_label, hd_label, four_k_label])
        self.assertIn("expandable", menu_ctrls[1]["states"])
        orig_idx = str(menu_ctrls[0]["index"])
        hd_idx = str(menu_ctrls[1]["index"])
        four_k_idx = str(menu_ctrls[2]["index"])

        # 1) 旧 8 参调用（无授权策略）：拒点收费 1080p，允许 720p
        harness.action_log.clear()
        _, res_legacy_hd = harness.run("act", hd_idx, "click", "menu item", hd_label, editor_path, "15")
        self.assertFalse(res_legacy_hd["do_action"])
        self.assertIs(res_legacy_hd["action_attempted"], False)
        self.assertEqual(harness.action_log, [])

        _, res_legacy_720 = harness.run("act", orig_idx, "click", "menu item", orig_label, editor_path, "15")
        self.assertTrue(res_legacy_720["do_action"])
        self.assertIs(res_legacy_720["action_attempted"], True)
        self.assertEqual(harness.action_log, [("click", orig_label)])

        # 2) 授权 9 参完整策略调用：现场复核通过并点击 1080p
        full_policy = json.dumps(
            {
                "hd_max_credits": 5,
                "model_id": "omni-flash-1.2",
                "duration_seconds": 15,
                "available_balance": 24135,
                "download_option": "1080p_credits",
                "expected_credits": 5,
            },
            separators=(",", ":"),
        )
        harness.action_log.clear()
        _, res_auth_hd = harness.run("act", hd_idx, "click", "menu item", hd_label, editor_path, "15", full_policy)
        self.assertTrue(res_auth_hd["do_action"])
        self.assertIs(res_auth_hd["action_attempted"], True)
        self.assertEqual(harness.action_log, [("click", hd_label)])

        # 3) 隔离脚本精简策略（省略可选字段）也能安全现场复核并点击 1080p
        minimal_policy = json.dumps({"hd_max_credits": 5, "model_id": "omni-flash-1.2"}, separators=(",", ":"))
        harness.action_log.clear()
        _, res_min_hd = harness.run("act", hd_idx, "click", "menu item", hd_label, editor_path, "15", minimal_policy)
        self.assertTrue(res_min_hd["do_action"])
        self.assertEqual(harness.action_log, [("click", hd_label)])

        # 4) 4K 即使给满预算或超标预算也绝对拒点；超标 hd_max_credits (6 / 100 / 浮点) 同样拒点 1080p
        for bad_4k_policy in (
            json.dumps({"hd_max_credits": 5, "model_id": "omni-flash-1.2"}, separators=(",", ":")),
            json.dumps({"hd_max_credits": 100, "model_id": "omni-flash-1.2"}, separators=(",", ":")),
        ):
            harness.action_log.clear()
            _, res_4k = harness.run("act", four_k_idx, "click", "menu item", four_k_label, editor_path, "15", bad_4k_policy)
            self.assertFalse(res_4k["do_action"])
            self.assertIs(res_4k["action_attempted"], False)
            self.assertEqual(harness.action_log, [])

        # 5) 现场 DOM 突变（涨价 / 货币 / 现场余额跌破 5 / 预期分类漂移 / 时长不符 / 非法策略）：零误点
        # 5a 价格涨到 8 点（>5）
        with mock.patch.object(hd_acc, "name", "1080p 已高清重塑 · 消耗 8 个点数"), mock.patch.object(
            hd_acc, "text", "1080p 已高清重塑 · 消耗 8 个点数"
        ):
            harness.action_log.clear()
            _, res_jump = harness.run(
                "act", hd_idx, "click", "menu item", "1080p 已高清重塑 · 消耗 8 个点数", editor_path, "15", full_policy
            )
            self.assertFalse(res_jump["do_action"])
            self.assertIs(res_jump["action_attempted"], False)
            self.assertEqual(harness.action_log, [])

        # 5b 现场余额跌到 3（即使策略仍带 24135）
        with mock.patch.object(harness.balance_node, "name", "3 个 Google Flow 点数"):
            harness.action_log.clear()
            _, res_low_bal = harness.run("act", hd_idx, "click", "menu item", hd_label, editor_path, "15", full_policy)
            self.assertFalse(res_low_bal["do_action"])
            self.assertIs(res_low_bal["action_attempted"], False)
            self.assertEqual(harness.action_log, [])

        # 5c 预期免费却变成收费（download_option / expected_credits 不匹配）
        expect_free_policy = json.dumps(
            {
                "hd_max_credits": 5,
                "model_id": "omni-flash-1.2",
                "duration_seconds": 15,
                "download_option": "1080p_zero_credits",
                "expected_credits": 0,
            },
            separators=(",", ":"),
        )
        harness.action_log.clear()
        _, res_drift = harness.run("act", hd_idx, "click", "menu item", hd_label, editor_path, "15", expect_free_policy)
        self.assertFalse(res_drift["do_action"])
        self.assertIs(res_drift["action_attempted"], False)
        self.assertEqual(harness.action_log, [])

        # 5d 现金/恶意策略 JSON / 超出时长上限 (6, 100, 10**18, 5.0) / 8s>0 / 时长篡改
        for bad_dur, bad_policy in (
            ("8", full_policy),
            ("15", "not-json"),
            ("15", json.dumps({"hd_max_credits": True, "model_id": "omni-flash-1.2"})),
            ("15", json.dumps({"hd_max_credits": -1, "model_id": "omni-flash-1.2"})),
            ("15", json.dumps({"hd_max_credits": 6, "model_id": "omni-flash-1.2"})),
            ("15", json.dumps({"hd_max_credits": 100, "model_id": "omni-flash-1.2"})),
            ("15", json.dumps({"hd_max_credits": 10**18, "model_id": "omni-flash-1.2"})),
            ("15", json.dumps({"hd_max_credits": 5.0, "model_id": "omni-flash-1.2"})),
            ("15", json.dumps({"hd_max_credits": 5, "unexpected": 1})),
        ):
            with self.subTest(bad_dur=bad_dur, bad_policy=bad_policy):
                harness.action_log.clear()
                _, bad_res = harness.run("act", hd_idx, "click", "menu item", hd_label, editor_path, bad_dur, bad_policy)
                self.assertFalse(bad_res["do_action"])
                self.assertIs(bad_res["action_attempted"], False)
                self.assertEqual(harness.action_log, [])

        # 5e 8s 片段传入 hd_max_credits=1（超出 8s 上限 0）必须拒点
        with mock.patch.object(harness.duration_node, "name", "00:08:00"):
            p_8_over = json.dumps({"hd_max_credits": 1, "model_id": "omni-flash-1.2", "duration_seconds": 8})
            harness.action_log.clear()
            _, r_8_over = harness.run("act", hd_idx, "click", "menu item", hd_label, editor_path, "8", p_8_over)
            self.assertFalse(r_8_over["do_action"])
            self.assertIs(r_8_over["action_attempted"], False)
            self.assertEqual(harness.action_log, [])

        # 6) 裸标准 1080p 项（无显示价格）：仅在已知型号+时长+授权+干净子树时放行，夹带不明/货币/超价子节点即拒
        bare_label = "1080p 已高清重塑"
        with mock.patch.object(hd_acc, "name", bare_label), mock.patch.object(hd_acc, "text", bare_label):
            # 6a 旧请求（无策略）：拒点
            harness.action_log.clear()
            _, r_bare_legacy = harness.run("act", hd_idx, "click", "menu item", bare_label, editor_path, "15")
            self.assertFalse(r_bare_legacy["do_action"])
            self.assertEqual(harness.action_log, [])

            # 6b 15s + hd_max_credits=0（估算 5 > 0）：拒点
            p_zero = json.dumps({"hd_max_credits": 0, "model_id": "omni-flash-1.2", "duration_seconds": 15})
            harness.action_log.clear()
            _, r_bare_15_zero = harness.run("act", hd_idx, "click", "menu item", bare_label, editor_path, "15", p_zero)
            self.assertFalse(r_bare_15_zero["do_action"])
            self.assertEqual(harness.action_log, [])

            # 6c 15s + hd_max_credits=5：放行
            p_15 = json.dumps(
                {
                    "hd_max_credits": 5,
                    "model_id": "omni-flash-1.2",
                    "duration_seconds": 15,
                    "download_option": "1080p_credits",
                    "expected_credits": 5,
                }
            )
            harness.action_log.clear()
            _, r_bare_15_ok = harness.run("act", hd_idx, "click", "menu item", bare_label, editor_path, "15", p_15)
            self.assertTrue(r_bare_15_ok["do_action"])
            self.assertEqual(harness.action_log, [("click", bare_label)])

            # 6d 8s + hd_max_credits=0（估算 0 <= 0）：放行
            with mock.patch.object(harness.duration_node, "name", "00:08:00"):
                p_8 = json.dumps({"hd_max_credits": 0, "model_id": "omni-flash-1.2", "duration_seconds": 8})
                harness.action_log.clear()
                _, r_bare_8_ok = harness.run("act", hd_idx, "click", "menu item", bare_label, editor_path, "8", p_8)
                self.assertTrue(r_bare_8_ok["do_action"])
                self.assertEqual(harness.action_log, [("click", bare_label)])

            # 6e 裸项子树夹带 $5 或 10 点：立即拒点
            for hidden_child in ("$5", "消耗 10 个点数", "免费试用"):
                with mock.patch.object(hd_acc, "_children", [harness._make_node("static", hidden_child)]):
                    harness.action_log.clear()
                    _, r_hidden = harness.run("act", hd_idx, "click", "menu item", bare_label, editor_path, "15", p_15)
                    self.assertFalse(r_hidden["do_action"])
                    self.assertIs(r_hidden["action_attempted"], False)
                    self.assertEqual(harness.action_log, [])

    def test_hd_option_policy_free_bare_budget_balance_and_forbidden_matrix(self) -> None:
        """Cover free-path preservation, page-price-over-estimate precedence, bare constraints, and forbidden subtrees."""
        orig = _menu_item("720p 原始尺寸", index=1)
        four_k = _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=3)

        # 1) 保留原免费路径：即使传了 hd_max_credits=5，明确 0 点/免费/已含 仍保持原免费分类且 expected_credits=0
        for free_item, expected_code in (
            (_menu_item("1080p 已高清重塑 · 0 点", index=2), "1080p_zero_credits"),
            (_menu_item("1080p Upscaled · 0 credits", index=2), "1080p_zero_credits"),
            (_menu_item("1080p 已高清重塑 (免费)", index=2), "1080p_free"),
            (_menu_item("1080p 已高清重塑", index=2, description="已包含"), "1080p_included"),
        ):
            with self.subTest(free_item=free_item["name"], expected_code=expected_code):
                for hd_budget in (None, 0, 5):
                    choice, _ = ui._video_download_options(
                        [orig, free_item, four_k],
                        hd_max_credits=hd_budget,
                        model_id="omni-flash-1.2",
                        duration_seconds=15,
                        available_balance=0,
                    )
                    self.assertIsNotNone(choice)
                    self.assertEqual(choice["download_option"], expected_code)
                    self.assertEqual(choice["download_expected_credits"], 0)

        # 2) 页面明确正价优先于官方估算
        # 2a 15s 预算 5，但页面标 8 点 -> 跳过（不得按估算 5 放行）
        c_over, _ = ui._video_download_options(
            [orig, _menu_item("1080p 已高清重塑 · 消耗 8 个点数", index=2)],
            hd_max_credits=5,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=24135,
        )
        self.assertEqual(c_over["download_option"], "720p_original")

        # 2b 15s 预算 3，但页面标 3 点 -> 按页面明确正价放行
        c_lower, _ = ui._video_download_options(
            [orig, _menu_item("1080p 已高清重塑 · 消耗 3 个点数", index=2)],
            hd_max_credits=3,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=24135,
        )
        self.assertEqual(c_lower["download_option"], "1080p_credits")
        self.assertEqual(c_lower["download_expected_credits"], 3)

        # 2c 8s 预算 0，页面标 1 点 -> 跳过；裸项 -> 按官方估算 0 放行
        c_8_paid, _ = ui._video_download_options(
            [orig, _menu_item("1080p 已高清重塑 · 消耗 1 个点数", index=2)],
            hd_max_credits=0,
            model_id="omni-flash-1.2",
            duration_seconds=8,
            available_balance=24135,
        )
        self.assertEqual(c_8_paid["download_option"], "720p_original")

        c_8_bare, _ = ui._video_download_options(
            [orig, _menu_item("1080p 已高清重塑", index=2)],
            hd_max_credits=0,
            model_id="omni-flash-1.2",
            duration_seconds=8,
            available_balance=24135,
        )
        self.assertEqual(c_8_bare["download_option"], "1080p_credits")
        self.assertEqual(c_8_bare["download_expected_credits"], 0)

        # 2d 裸标准项在未知型号/未知时长/预算不足时一律跳过
        bare = _menu_item("1080p 已高清重塑", index=2)
        for model_id, dur, budget in (
            (None, 15, 5),
            ("unknown-model", 15, 5),
            ("omni-flash-1.2", None, 5),
            ("omni-flash-1.2", 12, 5),
            ("omni-flash-1.2", 15, 4),
            ("omni-flash-1.2", 15, None),
        ):
            with self.subTest(bare_rejected=(model_id, dur, budget)):
                c_rej, _ = ui._video_download_options(
                    [orig, bare],
                    hd_max_credits=budget,
                    model_id=model_id,
                    duration_seconds=dur,
                    available_balance=24135,
                )
                self.assertEqual(c_rej["download_option"], "720p_original")

        # 3) 现金/货币/购买/订阅/4K/小数/矛盾/隐匿 extra 子树：即使授权 hd_max_credits=100 也全部跳过
        forbidden_items = [
            _menu_item("1080p 已高清重塑 · $5", index=2),
            _menu_item("1080p 已高清重塑 · ¥5", index=2),
            _menu_item("1080p 已高清重塑 · 5元", index=2),
            _menu_item("1080p 已高清重塑", index=2, description="人民币 5 元"),
            _menu_item("1080p Upscaled", index=2, description="5 USD"),
            _menu_item("1080p Upscaled", index=2, description="5 EUR"),
            _menu_item("1080p 已高清重塑", index=2, description="购买套餐"),
            _menu_item("1080p 已高清重塑", index=2, description="充值点数"),
            _menu_item("1080p Upscaled", index=2, description="Subscribe to Pro"),
            _menu_item("1080p Upscaled", index=2, description="Upgrade"),
            _menu_item("1080p 已高清重塑", index=2, description="免费试用"),
            _menu_item("1080p 已高清重塑", index=2, description="5.5 点"),
            _menu_item("1080p 已高清重塑", index=2, description="-5 点"),
            _menu_item("1080p 已高清重塑", index=2, menu_texts=["1080p", "已高清重塑", "5 点", "10 点"]),
            _menu_item("1080p 已高清重塑", index=2, menu_texts=["1080p", "已高清重塑", "免费", "5 点"]),
            _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=2, menu_extra_texts=["消耗 10 个点数"]),
            _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=2, menu_extra_texts=["$5"]),
            _menu_item("1080p 已高清重塑", index=2, menu_extra_texts=["5 credits"]),
            _menu_item("1080p 已高清重塑", index=2, menu_extra_texts=["0 点"]),
            _menu_item("1080p 已高清重塑", index=2, menu_extra_texts=["·"]),
            _menu_item("1080p 已高清重塑", index=2, menu_extra_texts=["需额外付费"]),
        ]
        for bad in forbidden_items:
            with self.subTest(forbidden=bad):
                picked, pend = ui._video_download_options(
                    [orig, bad, four_k],
                    hd_max_credits=5,
                    model_id="omni-flash-1.2",
                    duration_seconds=15,
                    available_balance=24135,
                )
                self.assertIsNotNone(picked)
                self.assertEqual(picked["download_option"], "720p_original")
                self.assertFalse(pend)

        # 4) 重复 1080p 项：存在歧义，回退 720p
        dup_choice, dup_pend = ui._video_download_options(
            [
                orig,
                _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=2),
                _menu_item("1080p Upscaled · 5 credits", index=4),
            ],
            hd_max_credits=5,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=24135,
        )
        self.assertEqual(dup_choice["download_option"], "720p_original")
        self.assertFalse(dup_pend)

        # 5) 禁用态合规 1080p 触发 pending_hd=True；禁用态超预算 1080p 不触发 pending_hd
        disabled_ok = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=2, states=["showing", "visible"])
        c_dis_ok, pend_ok = ui._video_download_options(
            [orig, disabled_ok],
            hd_max_credits=5,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=24135,
        )
        self.assertEqual(c_dis_ok["download_option"], "720p_original")
        self.assertTrue(pend_ok)

        disabled_over = _menu_item("1080p 已高清重塑 · 消耗 10 个点数", index=2, states=["showing", "visible"])
        c_dis_over, pend_over = ui._video_download_options(
            [orig, disabled_over],
            hd_max_credits=5,
            model_id="omni-flash-1.2",
            duration_seconds=15,
            available_balance=24135,
        )
        self.assertEqual(c_dis_over["download_option"], "720p_original")
        self.assertFalse(pend_over)

    def test_api_hd_max_credits_validation_digest_and_passthrough(self) -> None:
        """Verify FlowBrowserApiService validates hdMaxCredits, signs inputDigest, preserves legacy, and passes 1080p_credits."""
        ledger = TaskLedger(self.root / "api" / "tasks.db")
        media_root = self.root / "api" / "media"
        seen_quote_params: list[dict] = []
        seen_submit_params: list[dict] = []
        seen_query_params: list[dict] = []

        class _StubDriver:
            def quote(self, req: UiQuoteRequest) -> UiQuoteResult:
                seen_quote_params.append(dict(req.parameters))
                return UiQuoteResult(
                    channel=req.channel,
                    credits=60 if req.parameters.get("durationSeconds") == 15 else 24,
                    unit="flow_video_credits",
                    output_count=1,
                    parameters=dict(req.parameters),
                    observed_balance=24195,
                )

            def submit(self, req: UiSubmitRequest) -> UiTaskResult:
                seen_submit_params.append(dict(req.parameters))
                return UiTaskResult(
                    state="submitted",
                    task_id="tile-demo-1",
                    credits_quoted=60 if req.parameters.get("durationSeconds") == 15 else 24,
                    observed_balance_before=24195,
                    not_submitted=False,
                )

            def query(self, req: UiQueryRequest) -> UiTaskResult:
                seen_query_params.append(dict(req.parameters))
                dur = int(req.parameters.get("durationSeconds", 15))
                has_hd = "hdMaxCredits" in req.parameters
                out_file = req.output_dir / f"receipt_{req.attempt_id}.mp4"
                _write_mp4(out_file, dur, height=1080 if has_hd else 720)
                return UiTaskResult(
                    state="succeeded",
                    task_id="tile-demo-1",
                    credits_quoted=60 if dur == 15 else 24,
                    observed_balance_before=24195,
                    download_balance_before=24135,
                    observed_balance_after=24130 if has_hd else 24135,
                    download_option="1080p_credits" if has_hd else "720p_original",
                    media_path=out_file,
                    content_type="video/mp4",
                    not_submitted=False,
                )

            def cancel(self, _req):
                raise AssertionError("cancel unused")

        svc = api.FlowBrowserApiService(ledger=ledger, driver=_StubDriver(), media_root=media_root)
        base_params = {
            "durationSeconds": 15,
            "aspectRatio": "16:9",
            "resolution": "720p",
            "audioMode": "native",
        }

        # 1) 旧请求缺省 hdMaxCredits：inputDigest 保持原样，不注入 hdMaxCredits
        st, legacy_quote = svc.handle_quote(
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "Raindrops gliding across studio glass",
                "outputCount": 1,
                "parameters": dict(base_params),
            }
        )
        self.assertEqual(st, 200)
        self.assertNotIn("hdMaxCredits", legacy_quote["parameters"])
        expected_legacy_digest = api.compute_input_digest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Raindrops gliding across studio glass",
            parameters={**base_params, "modelId": "omni-flash-1.2", "outputCount": 1},
        )
        # 2) 新 15s 请求带 hdMaxCredits=5（严格 int），签入不同 inputDigest
        st, hd_quote = svc.handle_quote(
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "Raindrops gliding across studio glass",
                "outputCount": 1,
                "parameters": {**base_params, "hdMaxCredits": 5},
            }
        )
        self.assertEqual(st, 200)
        self.assertEqual(hd_quote["parameters"]["hdMaxCredits"], 5)
        self.assertIs(type(hd_quote["parameters"]["hdMaxCredits"]), int)
        hd_digest = api.compute_input_digest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Raindrops gliding across studio glass",
            parameters={**base_params, "hdMaxCredits": 5, "modelId": "omni-flash-1.2", "outputCount": 1},
        )
        self.assertNotEqual(expected_legacy_digest, hd_digest)

        # 3) 8s 请求带 hdMaxCredits=0 合法通过；15s 带 0..5 全部合法通过
        for dur, valid_hd in ((8, 0), (15, 0), (15, 3), (15, 5)):
            with self.subTest(dur=dur, valid_hd=valid_hd):
                st_ok, q_ok = svc.handle_quote(
                    {
                        "channel": "flow_video",
                        "modelId": "omni-flash-1.2",
                        "prompt": "Calm paper lantern swaying",
                        "outputCount": 1,
                        "parameters": {**base_params, "durationSeconds": dur, "hdMaxCredits": valid_hd},
                    }
                )
                self.assertEqual(st_ok, 200)
                self.assertEqual(q_ok["parameters"]["hdMaxCredits"], valid_hd)

        # 4) 提交时篡改或删去 hdMaxCredits -> 422 QUOTE_MISMATCH，绝不提交
        for tampered in ({**base_params, "hdMaxCredits": 4}, dict(base_params)):
            with self.subTest(tampered=tampered):
                with self.assertRaises(api.ApiHttpError) as err:
                    svc.handle_create_task(
                        {
                            "attemptId": "att-tamper-1",
                            "channel": "flow_video",
                            "unit": "flow_video_credits",
                            "modelId": "omni-flash-1.2",
                            "prompt": "Raindrops gliding across studio glass",
                            "quoteId": hd_quote["quoteId"],
                            "maxCredits": 60,
                            "outputCount": 1,
                            "parameters": tampered,
                        }
                    )
                self.assertEqual((err.exception.status, err.exception.code, err.exception.not_submitted), (422, "QUOTE_MISMATCH", True))
        self.assertEqual(seen_submit_params, [])

        # 5) 一致参数提交 + 轮询交付 1080p_credits，不猜测 creditsSpent
        st_sub, sub_payload = svc.handle_create_task(
            {
                "attemptId": "att-hd-15s",
                "channel": "flow_video",
                "unit": "flow_video_credits",
                "modelId": "omni-flash-1.2",
                "prompt": "Raindrops gliding across studio glass",
                "quoteId": hd_quote["quoteId"],
                "maxCredits": 60,
                "outputCount": 1,
                "parameters": {**base_params, "hdMaxCredits": 5},
            }
        )
        self.assertEqual(st_sub, 202)
        self.assertEqual(sub_payload["state"], "submitted")
        self.assertEqual(seen_submit_params[-1]["hdMaxCredits"], 5)

        st_get, get_payload = svc.handle_get_task("att-hd-15s")
        self.assertEqual(st_get, 200)
        self.assertEqual(get_payload["state"], "succeeded")
        self.assertEqual(get_payload["downloadOption"], "1080p_credits")
        self.assertEqual(get_payload["downloadBalanceBefore"], 24135)
        self.assertEqual(get_payload["observedBalanceAfter"], 24130)
        self.assertEqual(get_payload["observedBalanceDelta"], -65)
        self.assertNotIn("creditsSpent", get_payload)
        self.assertEqual(seen_query_params[-1]["hdMaxCredits"], 5)

        # 6) 非法 hdMaxCredits 全部 400 INVALID_INPUT（15s 严格 0..5，8s 严格 0，拒绝浮点/布尔/NaN/超大数/音乐）
        for dur, bad_hd in (
            (15, -1),
            (15, 6),
            (15, 100),
            (15, 10**18),
            (15, 5.0),
            (15, 5.0000000001),
            (15, 2.5),
            (15, True),
            (15, False),
            (15, "5"),
            (15, None),
            (15, float("nan")),
            (15, float("inf")),
            (8, 1),
            (8, 5),
            (8, 0.0),
            (8, -1),
            (8, False),
        ):
            with self.subTest(dur=dur, bad_hd=bad_hd):
                with self.assertRaises(api.ApiHttpError) as err:
                    svc.handle_quote(
                        {
                            "channel": "flow_video",
                            "modelId": "omni-flash-1.2",
                            "prompt": "Raindrops gliding across studio glass",
                            "outputCount": 1,
                            "parameters": {**base_params, "durationSeconds": dur, "hdMaxCredits": bad_hd},
                        }
                    )
                self.assertEqual((err.exception.status, err.exception.code, err.exception.not_submitted), (400, "INVALID_INPUT", True))

        # 7) flow_music 传任何 hdMaxCredits 必须 400 INVALID_INPUT（且驱动直调也拒绝）
        for bad_music_hd in (0, 5, None):
            with self.subTest(bad_music_hd=bad_music_hd):
                with self.assertRaises(api.ApiHttpError) as err_m:
                    svc.handle_quote(
                        {
                            "channel": "flow_music",
                            "modelId": "flow-lyria",
                            "prompt": "Warm acoustic guitar morning motif",
                            "outputCount": 1,
                            "parameters": {"format": "mp3", "hdMaxCredits": bad_music_hd},
                        }
                    )
                self.assertEqual((err_m.exception.status, err_m.exception.code, err_m.exception.not_submitted), (400, "INVALID_INPUT", True))
                with self.assertRaises(UiDriverError) as err_drv:
                    self.driver.quote(
                        UiQuoteRequest(
                            channel="flow_music",
                            model_id="flow-lyria",
                            prompt="Warm acoustic guitar morning motif",
                            output_count=1,
                            parameters={"format": "mp3", "hdMaxCredits": bad_music_hd},
                        )
                    )
                self.assertEqual((err_drv.exception.code, err_drv.exception.not_submitted), ("INVALID_INPUT", True))

    def test_driver_hd_credits_pending_recovery_isolation_fallback_and_no_reentry(self) -> None:
        """Verify click-before-record, timeout resume without double-click, late-file isolation, safe fallback, and tamper blocks."""
        prompt1 = "Sunlit mountain stream gliding over granite rocks"
        bound1 = "tile-" + hashlib.sha256(prompt1.encode()).hexdigest()[:16] + "-1"
        editor1 = "flow.google.com/project/stream/edit/asset15"

        orig = _menu_item("720p 原始尺寸", index=10, states=["enabled", "focusable", "sensitive", "showing", "visible"])
        real_hd = _menu_item(
            "1080p 已高清重塑 · 消耗 5 个点数",
            index=11,
            text="1080p 已高清重塑 · 消耗 5 个点数",
            description="",
            states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"],
        )
        four_k = _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12)
        menu_snap = {
            "address_url": f"https://{editor1}",
            "has_document": True,
            "doc_busy": False,
            "texts": ["24,135 个 Google Flow 点数"],
            "history_texts": [prompt1],
            "video_duration_seconds": 15,
            "controls": [orig, real_hd, four_k],
            "cards": [],
        }

        meta1 = {
            "attempt_id": "hd-att-1",
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "submitted": True,
            "project_id": "stream",
            "verified_asset_id": "asset15",
            "verified_tile_id": "tile-stream-1",
            "duration_seconds": 15,
            "hd_max_credits": 5,
            "task_id": bound1,
            "expected_tile_id": bound1,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
            "credits_quoted": 60,
            "observed_balance_before": 24195,
        }
        self.driver._save_attempt_meta("hd-att-1", dict(meta1))
        req1 = UiQueryRequest(
            attempt_id="hd-att-1",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound1,
            output_dir=self.driver._media_root / "hd-att-1" / "raw",
            meta={},
            prompt=prompt1,
        )

        # 1) 点击前落盘 pending + 传递 9 参策略 + 下载超时不清空 pending
        seen_atspi_calls: list[tuple[str, ...]] = []
        pending_existed_before_click: list[bool] = []

        def fake_atspi(*args: str, not_submitted: bool, timeout_s=None) -> dict:
            seen_atspi_calls.append(args)
            pending_existed_before_click.append(self.driver._pending_video_path.is_file())
            if args and args[0] == "act":
                return {"ok": True, "do_action": True, "action_attempted": True, "bbox": [10, 20, 160, 36]}
            return menu_snap

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=menu_snap),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(self.driver, "_snapshot", return_value=menu_snap),
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as err_timeout:
                self.driver.query(req1)
        self.assertEqual((err_timeout.exception.code, err_timeout.exception.not_submitted), ("MEDIA_UNAVAILABLE", False))
        self.assertTrue(pending_existed_before_click and pending_existed_before_click[0])
        self.assertTrue(self.driver._pending_video_path.is_file())
        self.assertEqual(len(seen_atspi_calls), 1)
        self.assertEqual(len(seen_atspi_calls[0]), 8)  # act + 7 args (9 argv total including script)
        policy_sent = json.loads(seen_atspi_calls[0][7])
        self.assertEqual(
            policy_sent,
            {
                "hd_max_credits": 5,
                "model_id": "omni-flash-1.2",
                "duration_seconds": 15,
                "download_option": "1080p_credits",
                "available_balance": 24135,
                "expected_credits": 5,
            },
        )
        pending_on_disk = json.loads(self.driver._pending_video_path.read_text(encoding="utf-8"))
        self.assertEqual(pending_on_disk["attempt_id"], "hd-att-1")
        self.assertEqual(pending_on_disk["download_option"]["code"], "1080p_credits")
        self.assertEqual(pending_on_disk["download_option"]["hd_max_credits"], 5)
        self.assertEqual(pending_on_disk["download_option"]["expected_credits"], 5)
        self.assertEqual(pending_on_disk["download_balance_before"], 24135)

        # 2) 其他任务在 pending 期间轮询：绝对阻止且不能抢走迟到文件
        prompt2 = "Autumn leaves drifting over quiet courtyard"
        bound2 = "tile-" + hashlib.sha256(prompt2.encode()).hexdigest()[:16] + "-1"
        editor2 = "flow.google.com/project/stream/edit/asset16"
        meta2 = {
            **meta1,
            "attempt_id": "hd-att-2",
            "verified_asset_id": "asset16",
            "verified_tile_id": "tile-stream-2",
            "task_id": bound2,
            "expected_tile_id": bound2,
        }
        self.driver._save_attempt_meta("hd-att-2", dict(meta2))
        req2 = UiQueryRequest(
            attempt_id="hd-att-2",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound2,
            output_dir=self.driver._media_root / "hd-att-2" / "raw",
            meta={},
            prompt=prompt2,
        )
        late_file = self.driver._browser_downloads_dir / "stream_1080p.mp4"
        _write_mp4(late_file, 15, height=1080)
        menu_snap2 = {**menu_snap, "address_url": f"https://{editor2}", "history_texts": [prompt2]}
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=menu_snap2),
            mock.patch.object(self.driver, "_click_control") as click_other,
        ):
            with self.assertRaises(UiDriverError) as err_other:
                self.driver.query(req2)
        self.assertEqual(err_other.exception.code, "MEDIA_UNAVAILABLE")
        click_other.assert_not_called()
        self.assertTrue(late_file.is_file())

        # 3) 原任务再次轮询：直接沿用 pending 认领迟到的 1080p 文件，零二次点击
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=menu_snap),
            mock.patch.object(self.driver, "_click_control") as click_resume,
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=menu_snap),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(24130, menu_snap)),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_resumed = self.driver.query(req1)
        click_resume.assert_not_called()
        self.assertEqual(res_resumed.state, "succeeded")
        self.assertEqual(res_resumed.download_option, "1080p_credits")
        self.assertEqual(res_resumed.download_balance_before, 24135)
        self.assertIsNone(res_resumed.credits_spent)
        self.assertFalse(self.driver._pending_video_path.exists())
        saved1 = self.driver._load_attempt_meta("hd-att-1")
        self.assertEqual(saved1["download_option"]["code"], "1080p_credits")
        self.assertEqual(saved1["download_option"]["hd_max_credits"], 5)
        self.assertEqual(saved1["download_option"]["expected_credits"], 5)
        if shutil.which("ffprobe"):
            self.assertEqual(saved1["download_facts"], {"width": 1920, "height": 1080, "duration_ms": 15000})

        # 4) 已落盘永不重进；若暂存文件被删，也绝不重新点击下载
        with mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("no browser")):
            cached = self.driver.query(req1)
        self.assertEqual((cached.state, cached.download_option, cached.download_balance_before), ("succeeded", "1080p_credits", 24135))

        pathlib.Path(saved1["staged_media_path"]).unlink()
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=menu_snap),
            mock.patch.object(self.driver, "_click_control") as click_deleted,
        ):
            with self.assertRaises(UiDriverError) as err_deleted:
                self.driver.query(req1)
        self.assertEqual(err_deleted.exception.code, "MEDIA_UNAVAILABLE")
        click_deleted.assert_not_called()

        # 5) 现场复核拒点（action_attempted=False）：安全释放 pending，下一轮回退原生 720p
        prompt3 = "Soft harbor fog clearing over wooden pier"
        bound3 = "tile-" + hashlib.sha256(prompt3.encode()).hexdigest()[:16] + "-1"
        editor3 = "flow.google.com/project/pier/edit/asset17"
        meta3 = {
            **meta1,
            "attempt_id": "hd-att-3",
            "project_id": "pier",
            "verified_asset_id": "asset17",
            "verified_tile_id": "tile-pier-1",
            "task_id": bound3,
            "expected_tile_id": bound3,
        }
        self.driver._save_attempt_meta("hd-att-3", dict(meta3))
        req3 = UiQueryRequest(
            attempt_id="hd-att-3",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound3,
            output_dir=self.driver._media_root / "hd-att-3" / "raw",
            meta={},
            prompt=prompt3,
        )
        snap3_first = {**menu_snap, "address_url": f"https://{editor3}", "history_texts": [prompt3]}
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap3_first),
            mock.patch.object(
                self.driver,
                "_run_atspi",
                return_value={"ok": True, "do_action": False, "action_attempted": False},
            ),
        ):
            with self.assertRaises(UiDriverError) as err_abort:
                self.driver.query(req3)
        self.assertEqual(err_abort.exception.code, "MEDIA_UNAVAILABLE")
        self.assertFalse(self.driver._pending_video_path.exists())

        # 价格升到 10 点后安全回退 720p_original
        hd_10 = _menu_item("1080p 已高清重塑 · 消耗 10 个点数", index=11)
        snap3_second = {**snap3_first, "controls": [orig, hd_10, four_k]}
        clicked_3: list[str] = []

        def click_720(ctrl: dict, *, not_submitted: bool) -> None:
            clicked_3.append(str(ctrl["name"]))
            _write_mp4(self.driver._browser_downloads_dir / "pier_720.mp4", 15, height=720)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap3_second),
            mock.patch.object(self.driver, "_click_control", side_effect=click_720),
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=snap3_second),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_fb = self.driver.query(req3)
        self.assertEqual(res_fb.state, "succeeded")
        self.assertEqual(res_fb.download_option, "720p_original")
        self.assertEqual(clicked_3, ["720p 原始尺寸"])

        # 6) 提交后篡改 hdMaxCredits（未授权提权或超额改预算）：返回 unknown 且零点击
        meta_no_hd = {**meta3, "attempt_id": "hd-att-legacy", "hd_max_credits": None}
        self.driver._save_attempt_meta("hd-att-legacy", dict(meta_no_hd))
        req_escalate = UiQueryRequest(
            attempt_id="hd-att-legacy",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound3,
            output_dir=self.driver._media_root / "hd-att-legacy" / "raw",
            meta={},
            prompt=prompt3,
        )
        with mock.patch.object(self.driver, "_click_control") as click_esc:
            res_esc = self.driver.query(req_escalate)
        self.assertEqual(res_esc.state, "unknown")
        click_esc.assert_not_called()

        # 7) 1080p 初始禁用随后启用：等待重采样后点中 1080p_credits
        meta_wait = {**meta3, "attempt_id": "hd-att-wait"}
        self.driver._save_attempt_meta("hd-att-wait", dict(meta_wait))
        req_wait = UiQueryRequest(
            attempt_id="hd-att-wait",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound3,
            output_dir=self.driver._media_root / "hd-att-wait" / "raw",
            meta={},
            prompt=prompt3,
        )
        disabled_hd = {**real_hd, "states": ["showing", "visible"]}
        snap_wait_1 = {**snap3_first, "controls": [orig, disabled_hd, four_k]}
        snap_wait_2 = {**snap3_first, "controls": [orig, real_hd, four_k]}
        clicked_wait: list[str] = []

        def click_enabled_hd(ctrl: dict, *, not_submitted: bool) -> None:
            clicked_wait.append(str(ctrl["name"]))
            _write_mp4(self.driver._browser_downloads_dir / "pier_1080.mp4", 15, height=1080)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap_wait_1),
            mock.patch.object(self.driver, "_snapshot", return_value=snap_wait_2),
            mock.patch.object(self.driver, "_click_control", side_effect=click_enabled_hd),
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=snap_wait_2),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_wait = self.driver.query(req_wait)
        self.assertEqual(res_wait.state, "succeeded")
        self.assertEqual(res_wait.download_option, "1080p_credits")
        self.assertEqual(clicked_wait, ["1080p 已高清重塑 · 消耗 5 个点数"])

    def test_persisted_pre_download_balance_across_detail_retries_isolation_and_fresh_override(self) -> None:
        """Persist shot-bound pre-download balance across detail retries (0/4 -> 720p, >=5 -> 1080p, fresh wins, no cross-leak)."""
        def btn(label: str, index: int, role: str = "button") -> dict:
            return {
                "index": index,
                "role": role,
                "name": label,
                "text": label,
                "description": "",
                "states": ["enabled", "sensitive"],
            }

        orig = _menu_item("720p 原始尺寸", index=10, states=["enabled", "focusable", "sensitive", "showing", "visible"])
        real_hd = _menu_item(
            "1080p 已高清重塑 · 消耗 5 个点数",
            index=11,
            text="1080p 已高清重塑 · 消耗 5 个点数",
            description="",
            states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"],
        )
        four_k = _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12)

        def build_fixture(tag: str, grid_balance: int):
            prompt = f"Wind rippling across quiet bamboo pond {tag}"
            bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
            title = f"Bamboo pond clip {tag}"
            tile_id = "tile-" + hashlib.sha256(title.encode()).hexdigest()[:16] + "-1"
            project_id = f"proj_{tag}"
            asset_id = f"asset_{tag}"
            project_url = f"https://flow.google.com/project/{project_id}"
            editor = f"flow.google.com/project/{project_id}/edit/{asset_id}"

            acct_btn = btn("账号详情", 1)
            close_acct = btn("关闭账号面板", 2)
            card = {
                "name": title,
                "is_grid_tile": True,
                "card_id": tile_id,
                "video_thumbnail": True,
                "bbox": [40, 60, 300, 180],
            }
            grid = {
                "address_url": project_url,
                "has_document": True,
                "doc_busy": False,
                "texts": ["Flow"],
                "controls": [acct_btn],
                "cards": [card],
            }
            acct_open = {
                **grid,
                "texts": ["账号详情", f"{grid_balance:,} 个 Google Flow 点数"],
                "controls": [close_acct],
            }
            title_entry = {"index": 3, "role": "entry", "name": "可编辑文本", "text": title, "states": ["enabled", "editable"]}
            dl_btn = btn("下载媒体内容", 4)
            back_btn = btn("返回按钮，用于前往上一页", 5)
            # 详情页完全不含余额文本、也无账号面板按钮（贴近真机详情页）
            detail_no_btn = {
                "address_url": f"https://{editor}",
                "has_document": True,
                "doc_busy": False,
                "texts": [],
                "history_texts": [prompt],
                "video_duration_seconds": 15,
                "controls": [title_entry, back_btn],
                "cards": [],
            }
            detail_with_btn = {**detail_no_btn, "controls": [title_entry, dl_btn, back_btn]}
            detail_empty_menu = {**detail_no_btn, "controls": [title_entry, back_btn]}
            detail_ready_menu = {**detail_no_btn, "controls": [title_entry, back_btn, orig, real_hd, four_k]}

            attempt_id = f"bal-retry-{tag}"
            meta = {
                "attempt_id": attempt_id,
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "submitted": True,
                "project_id": project_id,
                "duration_seconds": 15,
                "hd_max_credits": 5,
                "task_id": bound,
                "expected_tile_id": bound,
                "is_grid_tile": True,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [],
                "credits_quoted": 60,
                "observed_balance_before": 10000,
            }
            self.driver._save_attempt_meta(attempt_id, dict(meta))
            req = UiQueryRequest(
                attempt_id=attempt_id,
                channel="flow_video",
                unit="flow_video_credits",
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "hdMaxCredits": 5},
                task_id=bound,
                output_dir=self.driver._media_root / attempt_id / "raw",
                meta={},
                prompt=prompt,
            )
            return {
                "attempt_id": attempt_id,
                "project_id": project_id,
                "asset_id": asset_id,
                "tile_id": tile_id,
                "grid": grid,
                "acct_open": acct_open,
                "detail_no_btn": detail_no_btn,
                "detail_with_btn": detail_with_btn,
                "detail_empty_menu": detail_empty_menu,
                "detail_ready_menu": detail_ready_menu,
                "req": req,
            }

        # 1) 网格读到 0 点与 4 点 -> 连续两轮停在缺余额详情页 -> 仍必须回退 720p，绝不误点 5 点高清或卡死 pending
        for low_bal in (0, 4):
            with self.subTest(low_grid_balance=low_bal):
                fx = build_fixture(f"low{low_bal}", low_bal)
                # 第 1 轮：从网格读到 0 / 4，进入详情保存 verified_asset_id + verified_download_balance，但下载按钮未就绪返回 unknown
                snaps_r1 = iter([fx["acct_open"], fx["grid"], fx["detail_no_btn"]])
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx["grid"]),
                    mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps_r1)),
                    mock.patch.object(self.driver, "_move_mouse"),
                    mock.patch.object(self.driver, "_click_bbox"),
                    mock.patch.object(self.driver, "_click_control"),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    r1 = self.driver.query(fx["req"])
                self.assertEqual(r1.state, "unknown")
                self.assertFalse(self.driver._pending_video_path.exists())
                saved_r1 = self.driver._load_attempt_meta(fx["attempt_id"])
                self.assertEqual(saved_r1["verified_asset_id"], fx["asset_id"])
                self.assertEqual(saved_r1["verified_tile_id"], fx["tile_id"])
                self.assertEqual(
                    saved_r1["verified_download_balance"],
                    {
                        "attempt_id": fx["attempt_id"],
                        "project_id": fx["project_id"],
                        "asset_id": fx["asset_id"],
                        "tile_id": fx["tile_id"],
                        "balance": low_bal,
                    },
                )

                # 第 2 轮（第 1 次停留在缺余额详情页）：点击下载按钮后菜单为空，仍返回 unknown 且保留落盘余额
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx["detail_with_btn"]),
                    mock.patch.object(self.driver, "_snapshot", return_value=fx["detail_empty_menu"]),
                    mock.patch.object(self.driver, "_click_control"),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    r2 = self.driver.query(fx["req"])
                self.assertEqual(r2.state, "unknown")
                self.assertFalse(self.driver._pending_video_path.exists())
                self.assertEqual(
                    self.driver._load_attempt_meta(fx["attempt_id"])["verified_download_balance"]["balance"],
                    low_bal,
                )

                # 第 3 轮（第 2 次停留在缺余额详情页）：菜单就绪，复用同单落盘的 0 / 4，跳过 5 点高清并下载 720p
                clicked_r3: list[dict] = []

                def click_r3(ctrl: dict, *, not_submitted: bool) -> None:
                    clicked_r3.append(dict(ctrl))
                    if ctrl["name"] == "720p 原始尺寸":
                        _write_mp4(self.driver._browser_downloads_dir / f"low_{low_bal}.mp4", 15, height=720)

                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx["detail_ready_menu"]),
                    mock.patch.object(self.driver, "_click_control", side_effect=click_r3),
                    mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=fx["detail_ready_menu"]),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    r3 = self.driver.query(fx["req"])
                self.assertEqual(r3.state, "succeeded")
                self.assertEqual(r3.download_option, "720p_original")
                self.assertEqual(r3.download_balance_before, low_bal)
                self.assertFalse(self.driver._pending_video_path.exists())
                self.assertEqual([c["name"] for c in clicked_r3], ["720p 原始尺寸"])
                self.assertEqual(clicked_r3[0]["hd_download_policy"]["available_balance"], low_bal)

                # 第 4 轮重查：已落盘原单零点击直接返回
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("should not touch browser")),
                    mock.patch.object(self.driver, "_click_control") as click_r4,
                ):
                    r4 = self.driver.query(fx["req"])
                self.assertEqual((r4.state, r4.download_option, r4.download_balance_before), ("succeeded", "720p_original", low_bal))
                click_r4.assert_not_called()

        # 2) 网格读到足额余额 (24135) -> 连续两轮缺余额详情页 -> 第 3 轮选中 5 点高清且超时续取零重复点击
        fx_ok = build_fixture("ok24135", 24135)
        snaps_ok1 = iter([fx_ok["acct_open"], fx_ok["grid"], fx_ok["detail_no_btn"]])
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_ok["grid"]),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps_ok1)),
            mock.patch.object(self.driver, "_move_mouse"),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(ui.time, "sleep"),
        ):
            self.assertEqual(self.driver.query(fx_ok["req"]).state, "unknown")

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_ok["detail_with_btn"]),
            mock.patch.object(self.driver, "_snapshot", return_value=fx_ok["detail_empty_menu"]),
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(ui.time, "sleep"),
        ):
            self.assertEqual(self.driver.query(fx_ok["req"]).state, "unknown")

        # 第 3 轮点击 1080p 后模拟下载超时（留 pending），第 4 轮原单续取不重复点
        clicked_ok3: list[dict] = []
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_ok["detail_ready_menu"]),
            mock.patch.object(self.driver, "_click_control", side_effect=lambda c, *, not_submitted: clicked_ok3.append(dict(c))),
            mock.patch.object(self.driver, "_snapshot", return_value=fx_ok["detail_ready_menu"]),
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as err_ok3:
                self.driver.query(fx_ok["req"])
        self.assertEqual(err_ok3.exception.code, "MEDIA_UNAVAILABLE")
        self.assertEqual([c["name"] for c in clicked_ok3], ["1080p 已高清重塑 · 消耗 5 个点数"])
        self.assertEqual(clicked_ok3[0]["hd_download_policy"]["available_balance"], 24135)
        self.assertTrue(self.driver._pending_video_path.is_file())

        _write_mp4(self.driver._browser_downloads_dir / "ok_24135_1080.mp4", 15, height=1080)
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_ok["detail_ready_menu"]),
            mock.patch.object(self.driver, "_click_control") as click_ok4,
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=fx_ok["detail_ready_menu"]),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_ok4 = self.driver.query(fx_ok["req"])
        click_ok4.assert_not_called()
        self.assertEqual(r_ok4.state, "succeeded")
        self.assertEqual(r_ok4.download_option, "1080p_credits")
        self.assertEqual(r_ok4.download_balance_before, 24135)
        self.assertFalse(self.driver._pending_video_path.exists())

        # 3) 新鲜网页读数优先于同单落盘值（双向：4 -> 24135 放行高清；24135 -> 0 回退 720p）
        for saved_val, fresh_val, expected_opt in ((4, 24135, "1080p_credits"), (24135, 0, "720p_original")):
            with self.subTest(saved_val=saved_val, fresh_val=fresh_val):
                fx_fresh = build_fixture(f"fresh_{saved_val}_{fresh_val}", saved_val)
                meta_f = self.driver._load_attempt_meta(fx_fresh["attempt_id"])
                meta_f.update(
                    verified_asset_id=fx_fresh["asset_id"],
                    verified_tile_id=fx_fresh["tile_id"],
                    verified_download_balance={
                        "attempt_id": fx_fresh["attempt_id"],
                        "project_id": fx_fresh["project_id"],
                        "asset_id": fx_fresh["asset_id"],
                        "tile_id": fx_fresh["tile_id"],
                        "balance": saved_val,
                    },
                )
                self.driver._save_attempt_meta(fx_fresh["attempt_id"], meta_f)
                fresh_menu = {**fx_fresh["detail_ready_menu"], "texts": [f"{fresh_val:,} 个 Google Flow 点数"]}
                choice, _ = self.driver._renamed_video_download(fx_fresh["req"], fresh_menu, meta_f, fx_fresh["req"].task_id)
                self.assertIsNotNone(choice)
                self.assertEqual(choice["download_option"], expected_opt)
                self.assertEqual(choice["download_balance_before"], fresh_val)
                self.assertEqual(
                    self.driver._load_attempt_meta(fx_fresh["attempt_id"])["verified_download_balance"]["balance"],
                    fresh_val,
                )

        # 4) 拒绝非法落盘值、跨单/跨镜头归属不匹配，且绝不混取生成前 observed_balance_before
        fx_iso = build_fixture("iso", 0)
        base_verified = {
            **self.driver._load_attempt_meta(fx_iso["attempt_id"]),
            "verified_asset_id": fx_iso["asset_id"],
            "verified_tile_id": fx_iso["tile_id"],
            "observed_balance_before": 2,
        }
        invalid_records = [
            None,
            {"attempt_id": "other-attempt", "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": 0},
            {"attempt_id": fx_iso["attempt_id"], "project_id": "other_proj", "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": 0},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": "other_asset", "tile_id": fx_iso["tile_id"], "balance": 0},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": "tile-other-1", "balance": 0},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": -1},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": True},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": False},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": "0"},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": float("nan")},
            {"attempt_id": fx_iso["attempt_id"], "project_id": fx_iso["project_id"], "asset_id": fx_iso["asset_id"], "tile_id": fx_iso["tile_id"], "balance": float("inf")},
        ]
        for bad_rec in invalid_records:
            with self.subTest(bad_rec=bad_rec):
                meta_bad = dict(base_verified)
                if bad_rec is not None:
                    meta_bad["verified_download_balance"] = bad_rec
                choice, _ = self.driver._renamed_video_download(
                    fx_iso["req"], fx_iso["detail_ready_menu"], meta_bad, fx_iso["req"].task_id
                )
                self.assertIsNotNone(choice)
                # 既不采信非法/跨单记录，也不把生成前 observed_balance_before=2 当下载前余额
                self.assertIsNone(choice["download_balance_before"])
                self.assertNotIn("available_balance", choice["hd_download_policy"])
                self.assertEqual(choice["download_option"], "1080p_credits")

    def test_direct_video_command_popover_mode_and_slider_matrix(self) -> None:
        """Verify direct /video command (prod-pop.json structure) in popover mode, duration slider, and compiled AT-SPI helper."""
        base_states = ["enabled", "focusable", "sensitive", "showing", "visible"]

        def ctrl(index: int, role: str, name: str, *, extra_states: tuple[str, ...] = (), **extra: object) -> dict:
            return {
                "index": index,
                "role": role,
                "name": name,
                "text": "",
                "description": "",
                "states": sorted([*base_states, *extra_states]),
                "in_grid": False,
                "in_menu": False,
                **extra,
            }

        def build_controls(
            *,
            grid_video_pressed: bool = False,
            prompt: str = "请描述视频内容",
            remove_pos: str = "before",
            trigger: str | None = "设置触发器",
            model_family: str | None = "选择模型系列",
            res_checked: str | None = "720p",
            slider_dur: object = 15,
            slider_pos: str = "after",
            slider_tag: str = "input",
            x_checked: str | None = "x1",
            extra_before: tuple[dict, ...] = (),
            extra_panel: tuple[dict, ...] = (),
        ) -> list[dict]:
            items = [
                ctrl(3, "link", "所有媒体", extra_states=("active", "visited")),
                ctrl(17, "toggle button", "所有媒体", extra_states=() if grid_video_pressed else ("pressed",)),
                ctrl(18, "toggle button", "图片"),
                ctrl(19, "toggle button", "视频", extra_states=("pressed",) if grid_video_pressed else ()),
                ctrl(32, "entry", prompt, text="\ufffc", has_draft=False, extra_states=("editable", "multi line", "selectable text")),
                *extra_before,
            ]
            if remove_pos == "before":
                items.append(ctrl(34, "button", "移除命令"))
            slider_ctrl = ctrl(42, "slider", "时长", tag=slider_tag, duration_seconds=slider_dur, extra_states=("horizontal",))
            if slider_pos == "before":
                items.append(slider_ctrl)
            if trigger is not None:
                items.append(ctrl(35, "button", trigger, text="Omni 1.2 Flash15 秒x1", extra_states=("focused",)))
            if remove_pos == "after":
                items.append(ctrl(36, "button", "移除命令"))
            items.extend([
                ctrl(36, "button", "开始生成", states=["showing", "visible"]),
                ctrl(37, "radio button", "16:9", text="16:9", extra_states=("checkable", "checked")),
                ctrl(38, "radio button", "9:16", text="9:16", extra_states=("checkable",)),
            ])
            if model_family is not None:
                items.append(ctrl(39, "button", model_family, extra_states=("expandable", "has popup")))
            if res_checked is not None:
                items.extend([
                    ctrl(40, "radio button", "360p 360p 分辨率的清晰度较低，生成速度较快", extra_states=("checkable", *(["checked"] if res_checked == "360p" else []))),
                    ctrl(41, "radio button", "720p", text="720p", extra_states=("checkable", *(["checked"] if res_checked == "720p" else []))),
                ])
            if slider_pos == "after":
                items.append(slider_ctrl)
            if x_checked is not None:
                items.extend(
                    ctrl(43 + i, "radio button", f"x{i + 1}", text=f"x{i + 1}", extra_states=("checkable", *(["checked"] if x_checked == f"x{i + 1}" else [])))
                    for i in range(4)
                )
            items.append(ctrl(47, "link", "60 个点数", text="60 个点数"))
            items.extend(extra_panel)
            return items

        project_url = "https://flow.google.com/project/direct-video-1"

        def snap_of(controls: list[dict]) -> dict:
            return {"address_url": project_url, "texts": ["60 个点数"], "controls": controls}

        # 1) 正例：真实 prod-pop.json 直接 /video 命令态（网格「视频」未按/已按、8s/15s）均零误点放行，并识别时长滑块
        for grid_pressed, dur in ((False, 8), (False, 15), (True, 8), (True, 15)):
            with self.subTest(positive=(grid_pressed, dur)):
                controls = build_controls(grid_video_pressed=grid_pressed, slider_dur=dur)
                snap = snap_of(controls)
                self.assertTrue(ui._is_direct_video_command_popover(controls))
                with (
                    mock.patch.object(self.driver, "_click_control") as click_mock,
                    mock.patch.object(self.driver, "_close_settings_popover", return_value=snap) as close_mock,
                ):
                    self.assertIs(self.driver._ensure_popover_video_mode(snap), snap)
                click_mock.assert_not_called()
                close_mock.assert_not_called()
                slider = ui._video_duration_slider(controls, 1)
                self.assertIsNotNone(slider)
                self.assertEqual((slider["index"], slider["duration_seconds"]), (42, dur))

        # 2) 旧版弹层显式 radio「视频」：仍点击弹层单选（绝不点网格 toggle），未选中时滑块被拒
        old_unchecked = build_controls(
            prompt="您希望创作什么？",
            remove_pos="none",
            extra_panel=(ctrl(50, "radio button", "图片"), ctrl(51, "radio button", "视频")),
        )
        old_checked = build_controls(
            prompt="您希望创作什么？",
            remove_pos="none",
            extra_panel=(ctrl(50, "radio button", "图片"), ctrl(51, "radio button", "视频", extra_states=("checked",))),
        )
        self.assertIsNone(ui._video_duration_slider(old_unchecked, 1))
        self.assertIsNotNone(ui._video_duration_slider(old_checked, 1))
        clicked_indices: list[int] = []
        with (
            mock.patch.object(self.driver, "_click_control", side_effect=lambda c, *, not_submitted: clicked_indices.append(c["index"])),
            mock.patch.object(self.driver, "_snapshot", return_value=snap_of(old_checked)),
            mock.patch.object(ui.time, "sleep"),
        ):
            self.driver._ensure_popover_video_mode(snap_of(old_unchecked))
        self.assertEqual(clicked_indices, [51])

        # 3) 反例矩阵：图片命令/比例、无命令旧页、缺控件、智能体、顺序错乱、无触发器网格筛选，双入口一律拒绝且零点击
        neg_cases = {
            "image_cmd_grid_unpressed": build_controls(prompt="请描述图片内容", grid_video_pressed=False),
            "image_cmd_grid_pressed": build_controls(prompt="请描述图片内容", grid_video_pressed=True),
            "image_ratio_1x1_in_panel": build_controls(extra_panel=(ctrl(48, "radio button", "1:1", extra_states=("checkable",)),)),
            "image_ratio_4x3_in_panel": build_controls(extra_panel=(ctrl(48, "radio button", "4:3", extra_states=("checkable",)),)),
            "generic_prompt_grid_video_pressed": build_controls(prompt="您希望创作什么？", remove_pos="none", grid_video_pressed=True),
            "missing_remove_cmd": build_controls(remove_pos="none", grid_video_pressed=True),
            "remove_after_trigger": build_controls(remove_pos="after", grid_video_pressed=True),
            "duplicate_multiline_entry": build_controls(extra_before=(ctrl(33, "entry", "额外输入", extra_states=("editable", "multi line")),)),
            "duplicate_trigger": build_controls(extra_panel=(ctrl(52, "button", "设置触发器"),)),
            "flow_agent_pressed": build_controls(
                extra_before=(ctrl(10, "toggle button", "Flow 智能体", extra_states=("pressed",)),),
                grid_video_pressed=True,
            ),
            "panel_image_radio_checked": build_controls(
                extra_panel=(ctrl(50, "radio button", "图片", extra_states=("checked",)),),
                grid_video_pressed=True,
            ),
            "missing_model_family": build_controls(model_family=None, grid_video_pressed=True),
            "missing_720p": build_controls(res_checked=None, grid_video_pressed=True),
            "missing_slider": build_controls(slider_pos="none", grid_video_pressed=True),
            "missing_output_x": build_controls(x_checked=None, grid_video_pressed=True),
            "no_trigger_with_grid_video_pressed": build_controls(trigger=None, grid_video_pressed=True),
        }
        for label, controls in neg_cases.items():
            with self.subTest(neg=label):
                snap = snap_of(controls)
                self.assertFalse(ui._is_direct_video_command_popover(controls))
                with (
                    mock.patch.object(self.driver, "_click_control") as click_mock,
                    mock.patch.object(self.driver, "_close_settings_popover", return_value=snap) as close_mock,
                ):
                    with self.assertRaises(UiDriverError) as ctx:
                        self.driver._ensure_popover_video_mode(snap)
                self.assertEqual((ctx.exception.code, ctx.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                click_mock.assert_not_called()
                close_mock.assert_called_once()
                self.assertIsNone(ui._video_duration_slider(controls, 1))

        # 4) 滑块专项边界：缺失/非法/越界时长、分辨率非 720p、份数不符、滑块位于触发器前、非 input/in_menu 均拒绝
        slider_bad_cases = {
            "none_duration": build_controls(slider_dur=None),
            "bool_duration": build_controls(slider_dur=True),
            "too_short_duration": build_controls(slider_dur=2),
            "too_long_duration": build_controls(slider_dur=16),
            "res_360p_checked": build_controls(res_checked="360p"),
            "output_x2_mismatch": build_controls(x_checked="x2"),
            "slider_before_trigger": build_controls(slider_pos="before"),
            "slider_non_input_tag": build_controls(slider_tag="div"),
            "slider_in_menu": build_controls(slider_pos="none", extra_panel=(ctrl(42, "slider", "时长", tag="input", duration_seconds=8, in_menu=True),)),
        }
        for label, controls in slider_bad_cases.items():
            with self.subTest(slider_bad=label):
                self.assertIsNone(ui._video_duration_slider(controls, 1))

        # 5) 内联 _ATSPI_HELPER_SCRIPT 编译与同源 helper / set_video_duration 执行回归（防止 inspect.getsource 漏注入）
        fake_pyatspi = types.ModuleType("pyatspi")
        fake_gi = types.ModuleType("gi")
        fake_gi_repo = types.ModuleType("gi.repository")
        fake_gi_repo.GLib = types.SimpleNamespace(Error=Exception)
        fake_gi.repository = fake_gi_repo
        atspi_ns: dict = {"__name__": "atspi_helper_test"}
        code = compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec")
        with mock.patch.dict(sys.modules, {"pyatspi": fake_pyatspi, "gi": fake_gi, "gi.repository": fake_gi_repo}):
            exec(code, atspi_ns)

        for helper_name in ("_settings_trigger_index", "_is_direct_video_command_popover", "_video_duration_slider"):
            self.assertIn(helper_name, atspi_ns)

        direct_8s = build_controls(grid_video_pressed=False, slider_dur=8)
        self.assertEqual(atspi_ns["_video_duration_slider"](direct_8s, 1)["index"], 42)
        for bad_label in ("image_cmd_grid_pressed", "image_ratio_1x1_in_panel", "flow_agent_pressed"):
            self.assertIsNone(atspi_ns["_video_duration_slider"](neg_cases[bad_label], 1))
        for bad_label in ("none_duration", "too_short_duration", "too_long_duration"):
            self.assertIsNone(atspi_ns["_video_duration_slider"](slider_bad_cases[bad_label], 1))

        # 通过已编译脚本的 main("set_video_duration", ...) 验证 8s->15s 写入 offset=12，及非法态拒绝写入
        slider_val = types.SimpleNamespace(currentValue=5)
        live_slider = types.SimpleNamespace(queryValue=lambda: slider_val)

        def run_set_duration(controls: list[dict], requested: str) -> dict:
            def fake_collect(live_out=None):
                if live_out is not None:
                    live_out.extend([live_slider if i == 42 else None for i in range(48)])
                return {"address_url": project_url, "controls": controls}

            buf = io.StringIO()
            atspi_ns["collect"] = fake_collect
            with (
                mock.patch.object(sys, "argv", ["atspi_helper", "set_video_duration", project_url, "42", "8", requested, "1"]),
                redirect_stdout(buf),
            ):
                rc = atspi_ns["main"]()
            self.assertEqual(rc, 0)
            return json.loads(buf.getvalue().splitlines()[-1])

        self.assertTrue(run_set_duration(direct_8s, "15")["do_action"])
        self.assertEqual(slider_val.currentValue, 12)

        slider_val.currentValue = 5
        for bad_controls, req_dur in (
            (neg_cases["image_cmd_grid_pressed"], "15"),
            (neg_cases["image_ratio_1x1_in_panel"], "15"),
            (neg_cases["missing_remove_cmd"], "15"),
            (neg_cases["flow_agent_pressed"], "15"),
            (slider_bad_cases["none_duration"], "15"),
            (slider_bad_cases["too_short_duration"], "15"),
            (slider_bad_cases["too_long_duration"], "15"),
            (direct_8s, "12"),
        ):
            self.assertFalse(run_set_duration(bad_controls, req_dur)["do_action"])
            self.assertEqual(slider_val.currentValue, 5)

    def _seed_stalled_beijing_hd_attempt(
        self,
        tag: str,
        *,
        age_s: float = 720.0,
        legacy_no_started_at: bool = True,
        download_stalled: bool = True,
        download_reloaded: bool = True,
        before_files: dict | None = None,
    ) -> dict:
        prompt = f"Beijing 15s landscape omni shot {tag}"
        expected_tile = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        project_id = f"proj_{tag}"
        asset_id = f"asset_{tag}"
        editor = f"flow.google.com/project/{project_id}/edit/{asset_id}"
        attempt_id = f"att-hd-rec-{tag}"
        raw_dir = self.driver._media_root / attempt_id / "raw"
        raw_dir.mkdir(parents=True, exist_ok=True)
        self.driver._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
        now_ts = time.time()
        started_at = now_ts - age_s
        hd_opt = {
            "name": "1080p 已高清重塑 · 消耗 5 个点数",
            "tier": "1080p",
            "pricing": "explicit_credits",
            "code": "1080p_credits",
            "hd_max_credits": 5,
            "expected_credits": 5,
        }
        meta = {
            "attempt_id": attempt_id,
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "submitted": True,
            "project_id": project_id,
            "verified_asset_id": asset_id,
            "verified_tile_id": f"tile-renamed-{tag}-1",
            "expected_tile_id": expected_tile,
            "task_id": expected_tile,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
            "duration_seconds": 15,
            "hd_max_credits": 5,
            "credits_quoted": 60,
            "observed_balance_before": 24130,
            "download_option": hd_opt,
            "download_option_code": "1080p_credits",
            "download_balance_before": 24070,
            "download_stalled": download_stalled,
            "download_reloaded": download_reloaded,
            "staged_media_path": None,
        }
        if not legacy_no_started_at:
            meta["download_started_at"] = started_at
        self.driver._save_attempt_meta(attempt_id, meta)
        pending = {
            "attempt_id": attempt_id,
            "editor": editor,
            "name": hd_opt["name"],
            "download_option": hd_opt,
            "download_balance_before": 24070,
            "before": {} if before_files is None else before_files,
            "capture_sha256": None,
        }
        if not legacy_no_started_at:
            pending["started_at"] = started_at
        self.driver._save_private_json(self.driver._pending_video_path, pending)
        os.utime(self.driver._pending_video_path, (started_at, started_at))

        dl_btn = {
            "index": 4,
            "role": "button",
            "name": "下载媒体内容",
            "text": "",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
        }
        back_btn = {
            "index": 1,
            "role": "button",
            "name": "返回按钮，用于前往上一页",
            "text": "",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
        }
        menu_items = [
            _menu_item("720p 原始尺寸", index=10),
            _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11),
            _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12),
        ]
        detail_closed = {
            "address_url": f"https://{editor}",
            "history_texts": [prompt],
            "video_duration_seconds": 15,
            "texts": ["24,065 个 Google Flow 点数"],
            "controls": [back_btn, dl_btn],
            "cards": [],
        }
        detail_menu = {
            "address_url": f"https://{editor}",
            "history_texts": [prompt],
            "video_duration_seconds": 15,
            "texts": ["24,065 个 Google Flow 点数"],
            "controls": [back_btn, *menu_items],
            "cards": [],
        }
        grid_after = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "history_texts": [],
            "texts": ["24,065 个 Google Flow 点数"],
            "controls": [],
            "cards": [],
        }
        req = UiQueryRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=expected_tile,
            output_dir=raw_dir,
            meta={},
            prompt=prompt,
        )
        return {
            "req": req,
            "meta": meta,
            "pending": pending,
            "editor": editor,
            "prompt": prompt,
            "detail_closed": detail_closed,
            "detail_menu": detail_menu,
            "grid_after": grid_after,
            "menu_items": menu_items,
            "back_btn": back_btn,
        }

    def test_stalled_hd_recovery_beijing_57c6ee9_one_shot_720p_fallback_honest_reporting_and_crash_safety(self) -> None:
        """Reproduce Beijing 57c6ee9 (12m stalled 1080p_credits): atomic one-shot 720p fallback, crash safety, late HD & conflict."""
        # 1) 真实北京 57c6ee9 形态：旧版 pending（无 started_at，mtime 12 分钟前）、已 stalled/reloaded、余额 24065。
        #    仅打开一次原生菜单并点击免单 720p，绝不再点 1080p/4K；结果诚实报 720p_original 并保留原 HD 尝试与余额。
        fx = self._seed_stalled_beijing_hd_attempt("bj1", age_s=720.0, legacy_no_started_at=True)
        clicked: list[dict] = []
        pending_at_720_click: list[dict] = []

        def fake_click(ctrl: dict, *, not_submitted: bool) -> None:
            clicked.append(dict(ctrl))
            if ctrl.get("name") == "720p 原始尺寸":
                pending_at_720_click.append(json.loads(self.driver._pending_video_path.read_text(encoding="utf-8")))
                _write_mp4(self.driver._browser_downloads_dir / "bj1_fallback_720p.mp4", 15, height=720)

        snaps = iter([fx["detail_closed"], fx["detail_menu"]])
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx["detail_closed"]),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_click),
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=fx["grid_after"]),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(24065, fx["grid_after"])),
            mock.patch.object(ui.time, "sleep"),
        ):
            res = self.driver.query(fx["req"])

        self.assertEqual([c["name"] for c in clicked], ["下载媒体内容", "720p 原始尺寸"])
        self.assertEqual(
            clicked[1]["hd_download_policy"],
            {"duration_seconds": 15, "download_option": "720p_original", "native_720p_only": True},
        )
        # 点击 720p 前 pending 已原子转移，保留原 HD 尝试与原基线
        self.assertEqual(len(pending_at_720_click), 1)
        self.assertTrue(pending_at_720_click[0]["fallback_attempted"])
        self.assertEqual(pending_at_720_click[0]["download_option"]["code"], "720p_original")
        self.assertEqual(pending_at_720_click[0]["fallback_from_hd"]["download_option"]["code"], "1080p_credits")
        self.assertEqual(pending_at_720_click[0]["fallback_from_hd"]["fallback_balance_before"], 24065)

        self.assertEqual(res.state, "succeeded")
        self.assertEqual(res.download_option, "720p_original")
        self.assertEqual(res.download_balance_before, 24070)
        self.assertEqual(res.observed_balance_before, 24130)
        self.assertEqual(res.observed_balance_after, 24065)
        self.assertFalse(self.driver._pending_video_path.exists())
        saved_meta = self.driver._load_attempt_meta(fx["req"].attempt_id)
        self.assertEqual(saved_meta["download_facts"]["height"], 720)
        self.assertEqual(saved_meta["hd_download_attempt"]["download_option"]["code"], "1080p_credits")
        self.assertEqual(saved_meta["hd_fallback_outcome"], "fallback_720p_delivered")

        # 2) 崩溃/重启幂等：点击 720p 后进程崩溃，重启后绝不重复点击 720p 或 1080p；720p 落盘后直接收口。
        fx_crash = self._seed_stalled_beijing_hd_attempt("crash", age_s=400.0, legacy_no_started_at=False)
        self.driver._download_timeout_s = 0.0
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_crash["detail_menu"]),
            mock.patch.object(self.driver, "_snapshot", return_value=fx_crash["detail_menu"]),
            mock.patch.object(self.driver, "_click_control") as click_first,
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as err1:
                self.driver.query(fx_crash["req"])
        self.assertEqual(err1.exception.code, "MEDIA_UNAVAILABLE")
        click_first.assert_called_once()
        self.assertEqual(click_first.call_args[0][0]["name"], "720p 原始尺寸")

        restarted = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.35,
        )
        with (
            mock.patch.object(restarted, "_navigate_to_channel", return_value=fx_crash["detail_menu"]),
            mock.patch.object(restarted, "_snapshot", return_value=fx_crash["detail_menu"]),
            mock.patch.object(restarted, "_click_control") as click_retry,
            mock.patch.object(restarted, "_press_key"),
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as err2:
                restarted.query(fx_crash["req"])
        self.assertEqual(err2.exception.code, "MEDIA_UNAVAILABLE")
        click_retry.assert_not_called()

        # 720p 文件稍后落盘 -> 重启实例零点击收口，诚实报 720p_original
        _write_mp4(restarted._browser_downloads_dir / "crash_720p.mp4", 15, height=720)
        with (
            mock.patch.object(restarted, "_navigate_to_channel", return_value=fx_crash["detail_closed"]),
            mock.patch.object(restarted, "_click_control") as click_done,
            mock.patch.object(restarted, "_return_from_asset_detail_to_project_grid", return_value=fx_crash["grid_after"]),
            mock.patch.object(restarted, "_read_balance_from_account_panel", return_value=(24065, fx_crash["grid_after"])),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_crash = restarted.query(fx_crash["req"])
        click_done.assert_not_called()
        self.assertEqual((res_crash.state, res_crash.download_option, res_crash.download_balance_before), ("succeeded", "720p_original", 24070))

        # 3) AT-SPI 明确未执行点击（MEDIA_UNAVAILABLE）时安全回滚 pending 与 hd_fallback_attempted，不丢原单追踪
        fx_rb = self._seed_stalled_beijing_hd_attempt("rollback", age_s=400.0, legacy_no_started_at=False)
        self.driver._download_timeout_s = 0.35
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_rb["detail_menu"]),
            mock.patch.object(self.driver, "_snapshot", return_value=fx_rb["detail_menu"]),
            mock.patch.object(self.driver, "_click_control", side_effect=UiDriverError("MEDIA_UNAVAILABLE", state="unknown", not_submitted=False)),
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as err_rb:
                self.driver.query(fx_rb["req"])
        self.assertEqual(err_rb.exception.code, "MEDIA_UNAVAILABLE")
        rb_pending = json.loads(self.driver._pending_video_path.read_text(encoding="utf-8"))
        self.assertNotIn("fallback_attempted", rb_pending)
        self.assertEqual(rb_pending["download_option"]["code"], "1080p_credits")
        self.assertNotIn("hd_fallback_attempted", self.driver._load_attempt_meta(fx_rb["req"].attempt_id))

        # 4) 迟到 1080p（超 5 分钟后但在兜底前到达）直接认领 1080p，零兜底点击
        fx_late = self._seed_stalled_beijing_hd_attempt("latehd", age_s=720.0, legacy_no_started_at=True)
        _write_mp4(self.driver._browser_downloads_dir / "late_1080p.mp4", 15, height=1080)
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_late["detail_closed"]),
            mock.patch.object(self.driver, "_click_control") as click_late,
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=fx_late["grid_after"]),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(24065, fx_late["grid_after"])),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_late = self.driver.query(fx_late["req"])
        click_late.assert_not_called()
        self.assertEqual((res_late.state, res_late.download_option), ("succeeded", "1080p_credits"))
        self.assertEqual(self.driver._load_attempt_meta(fx_late["req"].attempt_id)["download_facts"]["height"], 1080)

        # 5) 兜底后若同时落盘迟到 1080p 与 720p 两文件 -> 严格 CONFLICT 防串单；若仅迟到 1080p 唯一落盘 -> 诚实报 1080p_credits
        fx_dual = self._seed_stalled_beijing_hd_attempt("dual", age_s=400.0, legacy_no_started_at=False)

        def click_drops_both(ctrl: dict, *, not_submitted: bool) -> None:
            _write_mp4(self.driver._browser_downloads_dir / "dual_1080p.mp4", 15, height=1080)
            _write_mp4(self.driver._browser_downloads_dir / "dual_720p.mp4", 15, height=720)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_dual["detail_menu"]),
            mock.patch.object(self.driver, "_snapshot", return_value=fx_dual["detail_menu"]),
            mock.patch.object(self.driver, "_click_control", side_effect=click_drops_both),
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as err_dual:
                self.driver.query(fx_dual["req"])
        self.assertEqual(err_dual.exception.code, "CONFLICT")
        self.assertTrue(self.driver._pending_video_path.is_file())
        # 清掉 720p 只留唯一 1080p（模拟兜底后只有原 1080p 迟到落盘）-> 零二次点击，诚实报 1080p_credits
        (self.driver._browser_downloads_dir / "dual_720p.mp4").unlink()
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_dual["detail_closed"]),
            mock.patch.object(self.driver, "_click_control") as click_after_dual,
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=fx_dual["grid_after"]),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(24065, fx_dual["grid_after"])),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_late_after_fb = self.driver.query(fx_dual["req"])
        click_after_dual.assert_not_called()
        self.assertEqual((res_late_after_fb.state, res_late_after_fb.download_option), ("succeeded", "1080p_credits"))
        self.assertEqual(self.driver._load_attempt_meta(fx_dual["req"].attempt_id)["hd_fallback_outcome"], "late_hd_delivered")

    def test_stalled_hd_fallback_gates_identity_baseline_wait_reload_grace_and_atspi_720p_only(self) -> None:
        """Verify HD reload grace vs normal 720p, <5m wait, strict identity/baseline/menu rejection, and AT-SPI native_720p_only."""
        # 1) 避免过早刷新打断在途 HD，同时不阻塞普通 720p 下载刷新
        grace_driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.0,
            hd_reload_wait_s=180.0,
            hd_fallback_wait_s=300.0,
        )
        fx_wait = self._seed_stalled_beijing_hd_attempt("grace", age_s=120.0, legacy_no_started_at=False, download_stalled=True, download_reloaded=False)
        with (
            mock.patch.object(grace_driver, "_navigate_to_channel", return_value=fx_wait["detail_closed"]),
            mock.patch.object(grace_driver, "_snapshot", return_value=fx_wait["detail_closed"]),
            mock.patch.object(grace_driver, "_press_key") as press_hd_early,
            mock.patch.object(grace_driver, "_click_control") as click_hd_early,
        ):
            with self.assertRaises(UiDriverError):
                grace_driver.query(fx_wait["req"])
        press_hd_early.assert_not_called()
        click_hd_early.assert_not_called()

        # 普通 720p 下载不受 HD 180s 保护期阻塞，仍按原机制及时刷新一次
        p720 = json.loads(grace_driver._pending_video_path.read_text(encoding="utf-8"))
        p720["name"] = "720p 原始尺寸"
        p720["download_option"] = {"name": "720p 原始尺寸", "tier": "720p", "pricing": "native_original", "code": "720p_original"}
        grace_driver._save_private_json(grace_driver._pending_video_path, p720)
        with (
            mock.patch.object(grace_driver, "_navigate_to_channel", return_value=fx_wait["detail_closed"]),
            mock.patch.object(grace_driver, "_snapshot", return_value=fx_wait["detail_closed"]),
            mock.patch.object(grace_driver, "_press_key") as press_720,
            mock.patch.object(grace_driver, "_click_control") as click_720,
        ):
            with self.assertRaises(UiDriverError):
                grace_driver.query(fx_wait["req"])
        press_720.assert_called_once_with("ctrl+r", not_submitted=False)
        click_720.assert_not_called()

        # 超过 180s 但未满 300s 的 HD：仍在高清重塑文案时禁止刷新；空闲后允许刷新一次但仍不提前兜底
        fx_mid = self._seed_stalled_beijing_hd_attempt("mid", age_s=200.0, legacy_no_started_at=False, download_stalled=True, download_reloaded=False)
        busy_snap = {**fx_mid["detail_closed"], "texts": ["正在高清重塑…"]}
        with (
            mock.patch.object(grace_driver, "_navigate_to_channel", return_value=busy_snap),
            mock.patch.object(grace_driver, "_snapshot", return_value=busy_snap),
            mock.patch.object(grace_driver, "_press_key") as press_busy,
            mock.patch.object(grace_driver, "_click_control") as click_busy,
        ):
            with self.assertRaises(UiDriverError):
                grace_driver.query(fx_mid["req"])
        press_busy.assert_not_called()
        click_busy.assert_not_called()

        with (
            mock.patch.object(grace_driver, "_navigate_to_channel", return_value=fx_mid["detail_closed"]),
            mock.patch.object(grace_driver, "_snapshot", return_value=fx_mid["detail_closed"]),
            mock.patch.object(grace_driver, "_press_key") as press_idle,
            mock.patch.object(grace_driver, "_click_control") as click_idle,
        ):
            with self.assertRaises(UiDriverError):
                grace_driver.query(fx_mid["req"])
        press_idle.assert_called_once_with("ctrl+r", not_submitted=False)
        click_idle.assert_not_called()

        # 2) 超 5 分钟后的严校验负例矩阵：身份不清/活跃重塑/草稿/部分文件/基线变动/无免单 720p -> 零点击、保持 unknown/MEDIA_UNAVAILABLE
        fx_neg = self._seed_stalled_beijing_hd_attempt("neg", age_s=420.0, legacy_no_started_at=False)
        neg_snaps = {
            "wrong_asset": {**fx_neg["detail_menu"], "address_url": f"https://flow.google.com/project/proj_neg/edit/other_asset"},
            "wrong_history": {**fx_neg["detail_menu"], "history_texts": ["Unrelated shot prompt"]},
            "wrong_duration": {**fx_neg["detail_menu"], "video_duration_seconds": 8},
            "active_upscaling": {**fx_neg["detail_menu"], "texts": ["正在高清重塑…"]},
            "focused_editable": {
                **fx_neg["detail_menu"],
                "controls": [
                    *fx_neg["detail_menu"]["controls"],
                    {"index": 20, "role": "entry", "name": "prompt", "text": "", "states": ["focused", "editable"]},
                ],
            },
            "unsaved_draft": {
                **fx_neg["detail_menu"],
                "controls": [
                    *fx_neg["detail_menu"]["controls"],
                    {"index": 21, "role": "entry", "name": "prompt", "text": "未发送草稿", "states": ["multi line", "editable"]},
                ],
            },
            "paid_options_only_no_720p": {
                **fx_neg["detail_menu"],
                "controls": [
                    fx_neg["back_btn"],
                    _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11),
                    _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12),
                ],
            },
            "paid_720p_refused": {
                **fx_neg["detail_menu"],
                "controls": [
                    fx_neg["back_btn"],
                    _menu_item("720p 原始尺寸 · 消耗 1 个点数", index=10),
                    _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11),
                ],
            },
        }
        for label, bad_snap in neg_snaps.items():
            with self.subTest(neg_fallback=label):
                with (
                    mock.patch.object(grace_driver, "_navigate_to_channel", return_value=fx_neg["detail_closed"]),
                    mock.patch.object(grace_driver, "_snapshot", return_value=bad_snap),
                    mock.patch.object(grace_driver, "_click_control") as click_bad,
                ):
                    with self.assertRaises(UiDriverError) as err_bad:
                        grace_driver.query(fx_neg["req"])
                self.assertEqual(err_bad.exception.code, "MEDIA_UNAVAILABLE")
                click_bad.assert_not_called()
                self.assertNotIn("hd_fallback_attempted", grace_driver._load_attempt_meta(fx_neg["req"].attempt_id))

        # 存在 .crdownload 部分文件或基线新增无关文件 -> 严禁触发 720p 兜底
        part_file = grace_driver._browser_downloads_dir / "in_flight.mp4.crdownload"
        part_file.write_bytes(b"partial")
        try:
            with (
                mock.patch.object(grace_driver, "_navigate_to_channel", return_value=fx_neg["detail_menu"]),
                mock.patch.object(grace_driver, "_snapshot", return_value=fx_neg["detail_menu"]),
                mock.patch.object(grace_driver, "_click_control") as click_part,
            ):
                with self.assertRaises(UiDriverError):
                    grace_driver.query(fx_neg["req"])
            click_part.assert_not_called()
        finally:
            part_file.unlink(missing_ok=True)

        extra_file = grace_driver._browser_downloads_dir / "unrelated.txt"
        extra_file.write_text("other", encoding="utf-8")
        try:
            with (
                mock.patch.object(grace_driver, "_navigate_to_channel", return_value=fx_neg["detail_menu"]),
                mock.patch.object(grace_driver, "_snapshot", return_value=fx_neg["detail_menu"]),
                mock.patch.object(grace_driver, "_click_control") as click_extra,
            ):
                with self.assertRaises(UiDriverError):
                    grace_driver.query(fx_neg["req"])
            click_extra.assert_not_called()
        finally:
            extra_file.unlink(missing_ok=True)

        # 其他任务绝不能借用或触发当前 pending 的兜底
        other_req = UiQueryRequest(
            attempt_id="other-shot",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15},
            task_id="tile-other-1",
            output_dir=self.driver._media_root / "other-shot" / "raw",
            meta={},
            prompt="Other shot",
        )
        with self.assertRaises(UiDriverError) as err_other:
            grace_driver._pending_video_download(other_req.attempt_id, fx_neg["editor"])
        self.assertEqual((err_other.exception.code, err_other.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))

        # 3) _video_download_options(native_720p_only=True) 与真实编译的 _ATSPI_HELPER_SCRIPT 现场复核
        free_1080_menu = [
            _menu_item("720p 原始尺寸", index=10),
            _menu_item("1080p 已高清重塑", index=11, description="免费"),
            _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12),
        ]
        only_720, pend_hd = ui._video_download_options(free_1080_menu, duration_seconds=15, native_720p_only=True)
        self.assertFalse(pend_hd)
        self.assertIsNotNone(only_720)
        self.assertEqual((only_720["name"], only_720["download_option"]), ("720p 原始尺寸", "720p_original"))

        addr = f"https://{fx_neg['editor']}"
        harness = _FakeAtspiHarness(
            address_url=addr,
            duration_str="00:15:00",
            balance_text="24,065 个 Google Flow 点数",
            menu_items=[],
        )
        harness._menu_items = [
            harness._make_node("menu item", "720p 原始尺寸", text="720p 原始尺寸", states=["enabled", "focusable", "sensitive", "showing", "visible"]),
            harness._make_node("menu item", "1080p 已高清重塑 · 消耗 5 个点数", text="1080p 已高清重塑 · 消耗 5 个点数", states=["enabled", "focusable", "sensitive", "showing", "visible"]),
            harness._make_node("menu item", "4K 已高清重塑 · 消耗 75 个点数", text="4K 已高清重塑 · 消耗 75 个点数", states=["enabled", "focusable", "sensitive", "showing", "visible"]),
        ]
        harness._build_tree()
        _, snap_h = harness.run("snapshot")
        idx_720 = next(c["index"] for c in snap_h["controls"] if c.get("name") == "720p 原始尺寸")
        idx_1080 = next(c["index"] for c in snap_h["controls"] if "1080p" in c.get("name", ""))

        # 篡改策略（同时带 hd_max_credits 或指向 1080p）必须被 AT-SPI 现场拒绝
        for bad_idx, bad_name, bad_pol in (
            (idx_1080, "1080p 已高清重塑 · 消耗 5 个点数", {"duration_seconds": 15, "download_option": "720p_original", "native_720p_only": True}),
            (idx_720, "720p 原始尺寸", {"duration_seconds": 15, "hd_max_credits": 5, "download_option": "720p_original", "native_720p_only": True}),
            (idx_720, "720p 原始尺寸", {"duration_seconds": 15, "download_option": "1080p_credits", "native_720p_only": True}),
        ):
            _, r_bad = harness.run("act", str(bad_idx), "click", "menu item", bad_name, fx_neg["editor"], "15", json.dumps(bad_pol, ensure_ascii=False))
            self.assertEqual((r_bad["do_action"], r_bad["action_attempted"]), (False, False))

        ok_pol = json.dumps({"duration_seconds": 15, "download_option": "720p_original", "native_720p_only": True}, ensure_ascii=False)
        _, r_ok = harness.run("act", str(idx_720), "click", "menu item", "720p 原始尺寸", fx_neg["editor"], "15", ok_pol)
        self.assertTrue(r_ok["do_action"])
        self.assertEqual(harness.action_log, [("click", "720p 原始尺寸")])

        # 即使菜单里同屏存在免费的 1080p，native_720p_only=True 仍只在 AT-SPI 现场点击 720p 原片
        harness.action_log.clear()
        harness._menu_items[1] = harness._make_node(
            "menu item", "1080p 已高清重塑", text="1080p 已高清重塑", description="免费",
            states=["enabled", "focusable", "sensitive", "showing", "visible"],
        )
        harness._build_tree()
        _, r_ok_free_sibling = harness.run("act", str(idx_720), "click", "menu item", "720p 原始尺寸", fx_neg["editor"], "15", ok_pol)
        self.assertTrue(r_ok_free_sibling["do_action"])
        self.assertEqual(harness.action_log, [("click", "720p 原始尺寸")])

    def test_more_hover_download_1080p_submenu_coordinate_and_index_drift_and_hd_budget_preserved(self) -> None:
        """Verify More -> hover Download -> 1080p cascading submenu with popup coordinate shift and live AT-SPI index drift."""
        editor_path = "flow.google.com/project/proj-sub-1/edit/asset-sub-1"
        editor_url = f"https://{editor_path}"
        orig_label = "720p 原始尺寸"
        hd_label = "1080p 已高清重塑 · 消耗 5 个点数"
        four_k_label = "4K 已高清重塑 · 消耗 75 个点数"

        # 1) 真实编译的 _ATSPI_HELPER_SCRIPT：弹出菜单导致 1080p 控件 live index 漂移时，只要 live 预算/时长/余额/名称全校验通过即点现场节点；4K/超预算仍拒点
        harness = _FakeAtspiHarness(
            address_url=editor_url,
            duration_str="00:15:00",
            balance_text="24,135 个 Google Flow 点数",
            menu_items=[],
        )
        orig_acc = harness._make_node("menu item", orig_label, text=orig_label, states=["enabled", "focusable", "sensitive", "showing", "visible"])
        hd_acc = harness._make_node("menu item", hd_label, text=hd_label, states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"])
        four_k_acc = harness._make_node("menu item", four_k_label, text=four_k_label, states=["enabled", "expandable", "focusable", "sensitive", "showing", "visible"])
        harness.menu_node._children = [orig_acc, hd_acc, four_k_acc]
        rc, snap0 = harness.run("snapshot")
        self.assertEqual(rc, 0)
        stale_hd_idx = str(next(c["index"] for c in snap0["controls"] if c.get("name") == hd_label))

        # 在菜单前插入两个新项使 1080p live index 后移 +2
        extra_a = harness._make_node("menu item", "下载", text="下载", states=["enabled", "expandable", "showing", "visible"])
        extra_b = harness._make_node("menu item", "添加到收藏", text="添加到收藏", states=["enabled", "showing", "visible"])
        harness.menu_node._children = [extra_a, extra_b, orig_acc, hd_acc, four_k_acc]
        full_policy = json.dumps(
            {
                "hd_max_credits": 5,
                "model_id": "omni-flash-1.2",
                "duration_seconds": 15,
                "available_balance": 24135,
                "download_option": "1080p_credits",
                "expected_credits": 5,
            },
            separators=(",", ":"),
        )
        harness.action_log.clear()
        _, res_drift_ok = harness.run("act", stale_hd_idx, "click", "menu item", hd_label, editor_path, "15", full_policy)
        self.assertTrue(res_drift_ok["do_action"])
        self.assertEqual(harness.action_log, [("click", hd_label)])

        # 4K 即使带 stale/live 任意 index 也绝不点击
        harness.action_log.clear()
        _, res_4k_rej = harness.run("act", stale_hd_idx, "click", "menu item", four_k_label, editor_path, "15", full_policy)
        self.assertFalse(res_4k_rej["do_action"])
        self.assertEqual(harness.action_log, [])

        # 2) 详情页无直接“下载媒体内容”按钮，走 更多 -> 悬停下载（首次弹出坐标偏移后自动按新 live bbox 再悬停一次）-> 1080p 子菜单
        prompt = "Coastal sunrise timelapse over calm pier."
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        meta = {
            "project_id": "proj-sub-1",
            "verified_asset_id": "asset-sub-1",
            "verified_tile_id": "clip-sub-1",
            "duration_seconds": 15,
            "hd_max_credits": 5,
            "submitted": True,
            "task_id": bound,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
        }
        req = UiQueryRequest(
            attempt_id="att-sub-more-hover",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound,
            output_dir=self.driver._media_root / "att-sub-more-hover" / "raw",
            meta={},
            prompt=prompt,
        )
        base_detail = {
            "address_url": editor_url,
            "window_bbox": [0, 0, 1280, 900],
            "doc_bbox": [0, 80, 1280, 820],
            "texts": ["24,135 个 Google Flow 点数"],
            "history_texts": [prompt],
            "video_duration_seconds": 15,
            "cards": [],
        }
        more_btn = {
            "index": 1,
            "role": "button",
            "name": "更多",
            "text": "",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "bbox": [1120, 130, 36, 36],
            "states": ["enabled", "sensitive", "showing", "visible"],
        }
        snap_closed = {**base_detail, "controls": [more_btn]}
        dl_menu_v1 = {
            "index": 5,
            "role": "menu item",
            "name": "下载",
            "text": "下载",
            "description": "",
            "in_grid": False,
            "in_menu": True,
            "bbox": [880, 320, 120, 36],
            "states": ["enabled", "expandable", "sensitive", "showing", "visible"],
        }
        dl_menu_v2_shifted = {**dl_menu_v1, "index": 7, "bbox": [840, 290, 120, 36]}
        snap_menu_v1 = {**base_detail, "controls": [more_btn, dl_menu_v1]}
        snap_menu_v2_shifted = {**base_detail, "controls": [more_btn, dl_menu_v2_shifted]}
        snap_submenu_ready = {
            **base_detail,
            "controls": [
                more_btn,
                dl_menu_v2_shifted,
                _menu_item(orig_label, index=10),
                _menu_item(hd_label, index=11),
                _menu_item(four_k_label, index=12),
            ],
        }
        hovers: list[tuple[int, int]] = []
        clicked: list[dict[str, Any]] = []
        with (
            mock.patch.object(self.driver, "_click_control", side_effect=lambda c, **kw: clicked.append(dict(c))),
            mock.patch.object(self.driver, "_move_mouse", side_effect=lambda x, y, **kw: hovers.append((x, y))),
            mock.patch.object(self.driver, "_snapshot", side_effect=[snap_menu_v1, snap_menu_v2_shifted, snap_submenu_ready]),
            mock.patch.object(ui.time, "sleep"),
        ):
            choice, _ = self.driver._renamed_video_download(req, snap_closed, dict(meta), bound)
        self.assertIsNotNone(choice)
        self.assertEqual(choice["name"], hd_label)
        self.assertEqual(choice["download_option"], "1080p_credits")
        self.assertEqual(choice["download_expected_credits"], 5)
        self.assertEqual([c["name"] for c in clicked], ["更多"])
        self.assertEqual(clicked[0].get("verified_editor"), editor_path)
        # 第一次悬停旧坐标 (940, 338) 后子菜单未展开且坐标偏移 -> 按新 live bbox 再悬停 (900, 308) 一次成功
        self.assertEqual(hovers, [(940, 338), (900, 308)])

        # 反例：多个“更多”按钮存在歧义，或“下载”菜单项在视口外 -> 零误点/零悬停并返回 None
        dup_more_snap = {**base_detail, "controls": [more_btn, {**more_btn, "index": 2}]}
        with (
            mock.patch.object(self.driver, "_click_control") as click_dup,
            mock.patch.object(self.driver, "_move_mouse") as hover_dup,
        ):
            c_dup, _ = self.driver._renamed_video_download(req, dup_more_snap, dict(meta), bound)
        self.assertIsNone(c_dup)
        click_dup.assert_not_called()
        hover_dup.assert_not_called()

        oob_dl_snap = {**base_detail, "controls": [more_btn, {**dl_menu_v1, "bbox": [880, 1200, 120, 36]}]}
        with (
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(self.driver, "_move_mouse") as hover_oob,
            mock.patch.object(self.driver, "_snapshot", return_value=oob_dl_snap),
            mock.patch.object(ui.time, "sleep"),
        ):
            c_oob, _ = self.driver._renamed_video_download(req, snap_closed, dict(meta), bound)
        self.assertIsNone(c_oob)
        hover_oob.assert_not_called()

    def test_pending_hd_menu_wait_survives_slow_snapshots_and_default_download_timeout_is_90s(self) -> None:
        """Verify default video download timeout is 90s and pending_hd retry window survives real 3.9~7s snapshots."""
        default_driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "default-state",
            media_root=self.root / "default-media",
            home_override=str(self.root),
        )
        self.assertEqual(default_driver._download_timeout_s, 90.0)
        self.assertEqual(default_driver._hd_reload_wait_s, 180.0)
        self.assertEqual(default_driver._hd_fallback_wait_s, 300.0)

        prompt = "Slow snapshot HD menu readiness check."
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        editor_path = "flow.google.com/project/proj-slow-hd/edit/asset-slow-hd"
        meta = {
            "project_id": "proj-slow-hd",
            "verified_asset_id": "asset-slow-hd",
            "verified_tile_id": "clip-slow-hd",
            "duration_seconds": 15,
            "hd_max_credits": 5,
            "submitted": True,
            "task_id": bound,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
        }
        req = UiQueryRequest(
            attempt_id="att-slow-hd-menu",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound,
            output_dir=default_driver._media_root / "att-slow-hd-menu" / "raw",
            meta={},
            prompt=prompt,
        )
        orig = _menu_item("720p 原始尺寸", index=1)
        hd_disabled = {**_menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=2), "states": ["showing", "visible"]}
        hd_ready = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=2)
        base = {
            "address_url": f"https://{editor_path}",
            "texts": ["24,000 个 Google Flow 点数"],
            "history_texts": [prompt],
            "video_duration_seconds": 15,
        }
        waiting = {**base, "controls": [orig, hd_disabled]}
        ready = {**base, "controls": [orig, hd_ready]}

        clock = {"t": 0.0}
        seen_timeouts: list[float] = []

        def slow_snapshot(*, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            assert timeout_s is not None
            seen_timeouts.append(timeout_s)
            if timeout_s < 5.0:
                raise UiDriverError("BROWSER_UNAVAILABLE", state="unknown")
            clock["t"] += 5.0
            return waiting if len(seen_timeouts) == 1 else ready

        with (
            mock.patch.object(default_driver, "_snapshot", side_effect=slow_snapshot),
            mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock["t"]),
            mock.patch.object(ui.time, "sleep", side_effect=lambda s: clock.__setitem__("t", clock["t"] + s)),
        ):
            choice, _ = default_driver._renamed_video_download(req, waiting, dict(meta), bound)

        self.assertIsNotNone(choice)
        self.assertEqual(choice["download_option"], "1080p_credits")
        self.assertEqual(len(seen_timeouts), 2)
        self.assertTrue(all(7.0 <= ts <= ui.FLOW_VIDEO_HD_MENU_WAIT_S for ts in seen_timeouts))

    def test_dynamic_title_card_waits_for_editable_title_hydration_and_refreshes_hover_bbox(self) -> None:
        """Dynamic title detail wait must survive >8s slow snapshots while 可编辑文本 hydrates and refresh card bbox after hover clear."""
        prompt = "Dynamic card title hydration and hover bbox refresh test."
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        title = "Studio glass atrium dolly shot"
        project_id = "proj-dyn-title"
        card_v1 = {
            "card_id": "tile-" + hashlib.sha256(title.encode()).hexdigest()[:16] + "-1",
            "name": title,
            "is_grid_tile": True,
            "video_thumbnail": True,
            "bbox": [40, 120, 300, 180],
            "texts": [title],
        }
        card_v2_shifted = {**card_v1, "bbox": [40, 148, 300, 180]}
        # 首次快照中心 (190, 210) 被 grid 内 hover 浮层遮挡
        hover_overlay = {"index": 0, "role": "button", "name": "操作浮层", "in_grid": True, "bbox": [120, 160, 140, 100], "states": ["enabled"]}
        grid_covered = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "window_bbox": [0, 0, 1280, 900],
            "doc_bbox": [0, 80, 1280, 820],
            "texts": ["20,000 个 Google Flow 点数"],
            "controls": [hover_overlay],
            "cards": [card_v1],
        }
        grid_clear_shifted = {
            **grid_covered,
            "controls": [],
            "cards": [card_v2_shifted],
        }
        detail_hydrating = {
            "address_url": f"https://flow.google.com/project/{project_id}/edit/asset-dyn-1",
            "texts": ["20,000 个 Google Flow 点数"],
            "history_texts": [prompt],
            "video_duration_seconds": 15,
            "doc_busy": False,
            "controls": [
                {"index": 0, "role": "entry", "name": "可编辑文本", "text": "", "in_grid": False, "in_menu": False, "states": ["enabled", "editable"]},
            ],
            "cards": [],
        }
        orig = _menu_item("720p 原始尺寸", index=1)
        detail_hydrated = {
            **detail_hydrating,
            "controls": [
                {"index": 0, "role": "entry", "name": "可编辑文本", "text": title, "in_grid": False, "in_menu": False, "states": ["enabled", "editable"]},
                orig,
            ],
        }
        meta = {
            "project_id": project_id,
            "duration_seconds": 15,
            "submitted": True,
            "task_id": bound,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
        }
        req = UiQueryRequest(
            attempt_id="att-dyn-title",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15},
            task_id=bound,
            output_dir=self.driver._media_root / "att-dyn-title" / "raw",
            meta={},
            prompt=prompt,
        )
        clock = {"t": 0.0}
        snaps = [grid_clear_shifted, detail_hydrating, detail_hydrated]
        snap_idx = {"i": 0}
        clicked_boxes: list[list[int]] = []

        def fake_snap(*, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            clock["t"] += 5.0
            i = min(snap_idx["i"], len(snaps) - 1)
            snap_idx["i"] += 1
            return snaps[i]

        with (
            mock.patch.object(self.driver, "_move_mouse", return_value=None),
            mock.patch.object(self.driver, "_click_bbox", side_effect=lambda b, **kw: clicked_boxes.append(list(b))),
            mock.patch.object(self.driver, "_snapshot", side_effect=fake_snap),
            mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock["t"]),
            mock.patch.object(ui.time, "sleep", side_effect=lambda s: clock.__setitem__("t", clock["t"] + s)),
        ):
            choice, _ = self.driver._renamed_video_download(req, grid_covered, dict(meta), bound)

        self.assertIsNotNone(choice)
        self.assertEqual(choice["download_option"], "720p_original")
        # 悬停浮层退去后必须使用刷新后的新卡坐标 [40, 148, 300, 180] 而非旧坐标 [40, 120, 300, 180]
        self.assertEqual(clicked_boxes, [[40, 148, 300, 180]])


if __name__ == "__main__":
    unittest.main()
