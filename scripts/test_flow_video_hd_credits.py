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
from scripts.ultra_media_common import MediaProbeTimeoutError, TaskLedger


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
            res_pending = self.driver.query(req1)
        self.assertEqual(
            (
                res_pending.state,
                res_pending.task_id,
                res_pending.download_option,
                res_pending.download_balance_before,
                res_pending.not_submitted,
                res_pending.flow_video_stage,
            ),
            ("submitted", bound1, "1080p_credits", 24135, False, "download_pending"),
        )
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
        self.assertTrue(pending_on_disk["click_confirmed"])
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

        # 3) 原任务再次轮询：直接沿用 pending 本地短查询认领迟到的 1080p 文件，零浏览器切换、零二次点击
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("no browser reentry")),
            mock.patch.object(self.driver, "_click_control") as click_resume,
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

        # 第 3 轮点击 1080p 后未在短窗口落盘：返回 submitted（留 click_confirmed pending），第 4 轮原单续取不重复点
        clicked_ok3: list[dict] = []
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fx_ok["detail_ready_menu"]),
            mock.patch.object(self.driver, "_click_control", side_effect=lambda c, *, not_submitted: clicked_ok3.append(dict(c))),
            mock.patch.object(self.driver, "_snapshot", return_value=fx_ok["detail_ready_menu"]),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_ok3 = self.driver.query(fx_ok["req"])
        self.assertEqual(
            (r_ok3.state, r_ok3.download_option, r_ok3.download_balance_before, r_ok3.not_submitted),
            ("submitted", "1080p_credits", 24135, False),
        )
        self.assertEqual([c["name"] for c in clicked_ok3], ["1080p 已高清重塑 · 消耗 5 个点数"])
        self.assertEqual(clicked_ok3[0]["hd_download_policy"]["available_balance"], 24135)
        self.assertTrue(self.driver._pending_video_path.is_file())
        self.assertTrue(json.loads(self.driver._pending_video_path.read_text(encoding="utf-8"))["click_confirmed"])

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

    def _seed_verified_hd_attempt(
        self,
        tag: str,
        *,
        driver: ui.OfficialFlowUiDriver | None = None,
        hd_max_credits: int | None = 5,
        duration_seconds: int = 15,
    ) -> dict:
        drv = self.driver if driver is None else driver
        attempt_id = f"hd-rec-{tag}"
        prompt = f"Night sleep cycle cinematic shot {tag} with calm moonlight"
        expected_tile = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        project_id = f"proj_{tag}"
        asset_id = f"asset_{tag}"
        tile_id = f"tile-clip-{tag}-1"
        editor = f"flow.google.com/project/{project_id}/edit/{asset_id}"
        raw_dir = drv._media_root / attempt_id / "raw"
        raw_dir.mkdir(parents=True, exist_ok=True)
        meta = {
            "attempt_id": attempt_id,
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "output_count": 1,
            "submitted": True,
            "project_id": project_id,
            "verified_asset_id": asset_id,
            "verified_tile_id": tile_id,
            "duration_seconds": duration_seconds,
            "hd_max_credits": hd_max_credits,
            "task_id": expected_tile,
            "expected_tile_id": expected_tile,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
            "credits_quoted": 60,
            "observed_balance_before": 24195,
            "staged_media_path": None,
        }
        drv._save_attempt_meta(attempt_id, dict(meta))
        orig = _menu_item("720p 原始尺寸", index=10)
        hd = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11)
        four_k = _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12)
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
        detail_closed = {
            "address_url": f"https://{editor}",
            "has_document": True,
            "doc_busy": False,
            "texts": ["24,135 个 Google Flow 点数"],
            "history_texts": [prompt],
            "video_duration_seconds": duration_seconds,
            "controls": [dl_btn],
            "cards": [],
        }
        detail_menu = {
            **detail_closed,
            "controls": [orig, hd, four_k],
        }
        params: dict[str, object] = {"durationSeconds": duration_seconds}
        if hd_max_credits is not None:
            params["hdMaxCredits"] = hd_max_credits
        req = UiQueryRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters=params,
            task_id=expected_tile,
            output_dir=raw_dir,
            meta={},
            prompt=prompt,
        )
        return {
            "attempt_id": attempt_id,
            "prompt": prompt,
            "expected_tile": expected_tile,
            "project_id": project_id,
            "asset_id": asset_id,
            "tile_id": tile_id,
            "editor": editor,
            "raw_dir": raw_dir,
            "meta": meta,
            "detail_closed": detail_closed,
            "detail_menu": detail_menu,
            "req": req,
        }

    def test_hd_110s_late_arrival_short_query_restart_no_reenter_and_no_90s_lock(self) -> None:
        """Default 90s driver must NOT hold lock 90s on confirmed HD click, supports 110s late arrival & restart without re-entering editor."""
        prod_driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "prod-110s-state",
            media_root=self.root / "prod-110s-media",
            home_override=str(self.root / "prod-110s-home"),
        )
        self.assertEqual(prod_driver._download_timeout_s, 90.0)
        self.assertEqual(prod_driver._hd_reload_wait_s, 180.0)
        self.assertEqual(prod_driver._hd_fallback_wait_s, 300.0)
        fx = self._seed_verified_hd_attempt("110s", driver=prod_driver)

        clock = {"mono": 1000.0, "wall": 1_700_000_000.0}

        def advance(dt: float) -> None:
            clock["mono"] += dt
            clock["wall"] += dt

        atspi_acts: list[tuple[str, ...]] = []

        def fake_atspi(*args: str, not_submitted: bool, timeout_s=None) -> dict:
            atspi_acts.append(args)
            return {"ok": True, "do_action": True, "action_attempted": True, "bbox": [10, 20, 160, 36]}

        with (
            mock.patch.object(prod_driver, "_navigate_to_channel", return_value=fx["detail_menu"]),
            mock.patch.object(prod_driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(prod_driver, "_snapshot", return_value=fx["detail_menu"]),
            mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock["mono"]),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
            mock.patch.object(ui.time, "sleep", side_effect=advance),
        ):
            t0 = clock["mono"]
            res_click = prod_driver.query(fx["req"])
            click_elapsed = clock["mono"] - t0

        # 绝不在账号锁内盲等 90s：点击确认后短窗退出并返回 submitted + download_pending
        self.assertLessEqual(click_elapsed, 6.0)
        self.assertEqual(len(atspi_acts), 1)
        self.assertEqual(
            (
                res_click.state,
                res_click.task_id,
                res_click.download_option,
                res_click.download_balance_before,
                res_click.not_submitted,
                res_click.flow_video_stage,
            ),
            ("submitted", fx["expected_tile"], "1080p_credits", 24135, False, "download_pending"),
        )
        pending_disk = json.loads(prod_driver._pending_video_path.read_text(encoding="utf-8"))
        self.assertTrue(pending_disk["click_confirmed"])

        # 重启新 driver 实例：30s / 75s / 95s 短查询与同 attempt submit 重入均 0 浏览器调用、0 重复点击、0s 等待
        restarted = ui.OfficialFlowUiDriver(
            state_dir=self.root / "prod-110s-state",
            media_root=self.root / "prod-110s-media",
            home_override=str(self.root / "prod-110s-home"),
        )
        same_submit = UiSubmitRequest(
            attempt_id=fx["attempt_id"],
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt=fx["prompt"],
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            output_count=1,
            quote_id="q-110s",
            max_credits=60,
            unit="flow_video_credits",
            image_paths=(),
            output_dir=fx["raw_dir"],
        )
        with (
            mock.patch.object(restarted, "_navigate_to_channel", side_effect=AssertionError("must not navigate browser")),
            mock.patch.object(restarted, "_snapshot", side_effect=AssertionError("must not snapshot browser")),
            mock.patch.object(restarted, "_click_control", side_effect=AssertionError("must not click")),
            mock.patch.object(restarted, "_click_bbox", side_effect=AssertionError("must not click bbox")),
            mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock["mono"]),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
            mock.patch.object(ui.time, "sleep", side_effect=advance),
        ):
            for target_age in (30.0, 75.0, 95.0):
                clock["wall"] = 1_700_000_000.0 + target_age
                clock["mono"] = 1000.0 + target_age
                before_mono = clock["mono"]
                r_poll = restarted.submit(same_submit) if target_age == 75.0 else restarted.query(fx["req"])
                self.assertEqual(clock["mono"] - before_mono, 0.0)
                self.assertEqual(
                    (
                        r_poll.state,
                        r_poll.task_id,
                        r_poll.download_option,
                        r_poll.download_balance_before,
                        r_poll.flow_video_stage,
                    ),
                    ("submitted", fx["expected_tile"], "1080p_credits", 24135, "download_pending"),
                )

            # 105s 时浏览器开始写入 .crdownload：短窗探测（<=4s，非 90s）并保持 submitted + download_pending
            clock["wall"] = 1_700_000_000.0 + 105.0
            clock["mono"] = 1000.0 + 105.0
            part_path = restarted._browser_downloads_dir / "flow_110s.mp4.crdownload"
            part_path.write_bytes(b"downloading")
            t_part = clock["mono"]
            r_part = restarted.query(fx["req"])
            self.assertLessEqual(clock["mono"] - t_part, 4.0)
            self.assertEqual(
                (r_part.state, r_part.download_option, r_part.flow_video_stage),
                ("submitted", "1080p_credits", "download_pending"),
            )

            # 110s 迟到 1080p 成片落盘：本地直接核验稳定性、probe 与收口，零浏览器导航、零重复点击
            part_path.unlink()
            clock["wall"] = 1_700_000_000.0 + 110.0
            clock["mono"] = 1000.0 + 110.0
            _write_mp4(restarted._browser_downloads_dir / "flow_110s.mp4", 15, height=1080)
            r_done = restarted.query(fx["req"])
            self.assertEqual(
                (
                    r_done.state,
                    r_done.task_id,
                    r_done.download_option,
                    r_done.download_balance_before,
                    r_done.not_submitted,
                    r_done.flow_video_stage,
                ),
                ("succeeded", fx["expected_tile"], "1080p_credits", 24135, False, None),
            )
            self.assertFalse(restarted._pending_video_path.exists())
            saved = restarted._load_attempt_meta(fx["attempt_id"])
            if shutil.which("ffprobe"):
                self.assertEqual(saved["download_facts"], {"width": 1920, "height": 1080, "duration_ms": 15000})

            # 完成后同 attempt 重入 submit/query 直接命中已落盘缓存
            r_again = restarted.submit(same_submit)
            self.assertEqual((r_again.state, r_again.media_path), ("succeeded", r_done.media_path))

    def test_hd_conservative_errors_crash_unconfirmed_wrong_clip_probe_timeout_and_bounded_stall(self) -> None:
        """Click error/crash, unclear ownership, wrong clip, probe timeout, foreign files, and >180s/>300s stall stay conservative."""
        # 1) 点击异常（action_attempted=True, do_action=False）：click_confirmed=False，重启后绝不误报 submitted、绝不双击
        drv_err = ui.OfficialFlowUiDriver(
            state_dir=self.root / "err-state",
            media_root=self.root / "err-media",
            home_override=str(self.root / "err-home"),
        )
        fx_err = self._seed_verified_hd_attempt("clickerr", driver=drv_err)
        with (
            mock.patch.object(drv_err, "_navigate_to_channel", return_value=fx_err["detail_menu"]),
            mock.patch.object(drv_err, "_run_atspi", return_value={"ok": True, "do_action": False, "action_attempted": True}),
        ):
            with self.assertRaises(UiDriverError) as e_click:
                drv_err.query(fx_err["req"])
        self.assertEqual((e_click.exception.code, e_click.exception.state), ("BROWSER_UNAVAILABLE", "unknown"))
        self.assertFalse(json.loads(drv_err._pending_video_path.read_text(encoding="utf-8"))["click_confirmed"])

        drv_err2 = ui.OfficialFlowUiDriver(
            state_dir=self.root / "err-state",
            media_root=self.root / "err-media",
            home_override=str(self.root / "err-home"),
            download_timeout_s=0.35,
        )
        with (
            mock.patch.object(drv_err2, "_navigate_to_channel", return_value=fx_err["detail_closed"]),
            mock.patch.object(drv_err2, "_snapshot", return_value=fx_err["detail_closed"]),
            mock.patch.object(drv_err2, "_click_control") as no_reclick,
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as e_after_crash:
                drv_err2.query(fx_err["req"])
        self.assertEqual((e_after_crash.exception.code, e_after_crash.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
        no_reclick.assert_not_called()

        # 2) 所有权/身份被篡改（verified_asset_id 失配、未观测基线、提示词失配）：即使 click_confirmed=True 也绝不返 submitted
        for bad_case in ("asset_mismatch", "missing_pre_cards", "wrong_prompt"):
            with self.subTest(ownership_case=bad_case):
                drv_own = ui.OfficialFlowUiDriver(
                    state_dir=self.root / f"own-{bad_case}-state",
                    media_root=self.root / f"own-{bad_case}-media",
                    home_override=str(self.root / f"own-{bad_case}-home"),
                )
                fx_own = self._seed_verified_hd_attempt(f"own_{bad_case}", driver=drv_own)
                drv_own._save_private_json(
                    drv_own._pending_video_path,
                    {
                        "attempt_id": fx_own["attempt_id"],
                        "editor": fx_own["editor"],
                        "name": "1080p 已高清重塑 · 消耗 5 个点数",
                        "download_option": {"name": "1080p 已高清重塑 · 消耗 5 个点数", "tier": "1080p", "pricing": "explicit_credits", "code": "1080p_credits"},
                        "download_balance_before": 24135,
                        "started_at": time.time(),
                        "before": {},
                        "capture_sha256": None,
                        "click_confirmed": True,
                    },
                )
                req_own = fx_own["req"]
                meta_own = drv_own._load_attempt_meta(fx_own["attempt_id"])
                if bad_case == "asset_mismatch":
                    meta_own["verified_asset_id"] = "other_asset"
                    drv_own._save_attempt_meta(fx_own["attempt_id"], meta_own)
                elif bad_case == "missing_pre_cards":
                    meta_own["pre_click_cards_observed"] = False
                    drv_own._save_attempt_meta(fx_own["attempt_id"], meta_own)
                elif bad_case == "wrong_prompt":
                    req_own = UiQueryRequest(
                        attempt_id=req_own.attempt_id,
                        channel=req_own.channel,
                        unit=req_own.unit,
                        model_id=req_own.model_id,
                        parameters=req_own.parameters,
                        task_id=req_own.task_id,
                        output_dir=req_own.output_dir,
                        meta=req_own.meta,
                        prompt="Completely different shot prompt",
                    )
                with mock.patch.object(drv_own, "_click_control") as click_own:
                    if bad_case == "wrong_prompt":
                        self.assertEqual(drv_own.query(req_own).state, "unknown")
                    else:
                        with self.assertRaises(UiDriverError) as e_own:
                            drv_own.query(req_own)
                        self.assertEqual((e_own.exception.code, e_own.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
                click_own.assert_not_called()

        # 3) 错片（15s 任务落盘 8s 视频）：清理无效暂存、保留 pending 并置 validation_failed，后续绝不返 submitted 或重购/双击
        if shutil.which("ffprobe"):
            drv_bad = ui.OfficialFlowUiDriver(
                state_dir=self.root / "badclip-state",
                media_root=self.root / "badclip-media",
                home_override=str(self.root / "badclip-home"),
                download_timeout_s=0.35,
            )
            fx_bad = self._seed_verified_hd_attempt("badclip", driver=drv_bad)
            drv_bad._save_private_json(
                drv_bad._pending_video_path,
                {
                    "attempt_id": fx_bad["attempt_id"],
                    "editor": fx_bad["editor"],
                    "name": "1080p 已高清重塑 · 消耗 5 个点数",
                    "download_option": {"name": "1080p 已高清重塑 · 消耗 5 个点数", "tier": "1080p", "pricing": "explicit_credits", "code": "1080p_credits"},
                    "download_balance_before": 24135,
                    "started_at": time.time(),
                    "before": {},
                    "capture_sha256": None,
                    "click_confirmed": True,
                },
            )
            _write_mp4(drv_bad._browser_downloads_dir / "wrong_8s.mp4", 8, height=1080)
            with (
                mock.patch.object(drv_bad, "_navigate_to_channel", side_effect=AssertionError("direct check first")),
                mock.patch.object(drv_bad, "_click_control") as click_bad1,
                mock.patch.object(ui.time, "sleep"),
            ):
                with self.assertRaises(UiDriverError) as e_wrong:
                    drv_bad.query(fx_bad["req"])
            self.assertEqual((e_wrong.exception.code, e_wrong.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
            click_bad1.assert_not_called()
            self.assertTrue(drv_bad._pending_video_path.is_file())
            bad_pending = json.loads(drv_bad._pending_video_path.read_text(encoding="utf-8"))
            self.assertTrue(bad_pending["validation_failed"])
            self.assertIsNotNone(bad_pending["capture_sha256"])
            self.assertEqual(list(fx_bad["raw_dir"].iterdir()), [])
            # 后续再查（空下载目录）：绝不返 submitted、绝不补点或兜底
            with (
                mock.patch.object(drv_bad, "_navigate_to_channel", return_value=fx_bad["detail_menu"]),
                mock.patch.object(drv_bad, "_snapshot", return_value=fx_bad["detail_menu"]),
                mock.patch.object(drv_bad, "_click_control") as click_bad2,
                mock.patch.object(ui.time, "sleep"),
            ):
                with self.assertRaises(UiDriverError) as e_wrong2:
                    drv_bad.query(fx_bad["req"])
            self.assertEqual((e_wrong2.exception.code, e_wrong2.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
            click_bad2.assert_not_called()

        # 4) ffprobe 超时：保留已移入 raw 的原文件与 capture_sha256，下一次短查询零浏览器直接回收成功
        drv_probe = ui.OfficialFlowUiDriver(
            state_dir=self.root / "probe-state",
            media_root=self.root / "probe-media",
            home_override=str(self.root / "probe-home"),
        )
        fx_probe = self._seed_verified_hd_attempt("probe", driver=drv_probe)
        drv_probe._save_private_json(
            drv_probe._pending_video_path,
            {
                "attempt_id": fx_probe["attempt_id"],
                "editor": fx_probe["editor"],
                "name": "1080p 已高清重塑 · 消耗 5 个点数",
                "download_option": {"name": "1080p 已高清重塑 · 消耗 5 个点数", "tier": "1080p", "pricing": "explicit_credits", "code": "1080p_credits"},
                "download_balance_before": 24135,
                "started_at": time.time(),
                "before": {},
                "capture_sha256": None,
                "click_confirmed": True,
            },
        )
        _write_mp4(drv_probe._browser_downloads_dir / "probe_1080p.mp4", 15, height=1080)
        with (
            mock.patch.object(ui, "verify_media_file", side_effect=MediaProbeTimeoutError("ffprobe timed out")),
            mock.patch.object(drv_probe, "_navigate_to_channel", side_effect=AssertionError("no browser")),
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as e_probe:
                drv_probe.query(fx_probe["req"])
        self.assertEqual((e_probe.exception.code, e_probe.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
        staged_probe = fx_probe["raw_dir"] / f"receipt_{fx_probe['attempt_id']}.mp4"
        self.assertTrue(staged_probe.is_file())
        self.assertTrue(drv_probe._pending_video_path.is_file())
        with (
            mock.patch.object(drv_probe, "_navigate_to_channel", side_effect=AssertionError("no browser on probe retry")),
            mock.patch.object(drv_probe, "_click_control", side_effect=AssertionError("no click on probe retry")),
        ):
            r_probe_ok = drv_probe.query(fx_probe["req"])
        self.assertEqual((r_probe_ok.state, r_probe_ok.download_option, r_probe_ok.media_path), ("succeeded", "1080p_credits", staged_probe))
        self.assertFalse(drv_probe._pending_video_path.exists())

        # 5) 共享目录无关文件污染 / 双文件冲突 -> 保守拒绝，绝不返 submitted
        drv_dir = ui.OfficialFlowUiDriver(
            state_dir=self.root / "dir-state",
            media_root=self.root / "dir-media",
            home_override=str(self.root / "dir-home"),
        )
        fx_dir = self._seed_verified_hd_attempt("dirguard", driver=drv_dir)
        drv_dir._save_private_json(
            drv_dir._pending_video_path,
            {
                "attempt_id": fx_dir["attempt_id"],
                "editor": fx_dir["editor"],
                "name": "1080p 已高清重塑 · 消耗 5 个点数",
                "download_option": {"name": "1080p 已高清重塑 · 消耗 5 个点数", "tier": "1080p", "pricing": "explicit_credits", "code": "1080p_credits"},
                "download_balance_before": 24135,
                "started_at": time.time(),
                "before": {},
                "capture_sha256": None,
                "click_confirmed": True,
            },
        )
        drv_dir._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
        foreign_txt = drv_dir._browser_downloads_dir / "unrelated.txt"
        foreign_txt.write_text("noise", encoding="utf-8")
        with mock.patch.object(drv_dir, "_navigate_to_channel", side_effect=AssertionError("no browser")):
            with self.assertRaises(UiDriverError) as e_noise:
                drv_dir.query(fx_dir["req"])
        self.assertEqual((e_noise.exception.code, e_noise.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
        foreign_txt.unlink()

        _write_mp4(drv_dir._browser_downloads_dir / "dup_a.mp4", 15, height=1080)
        _write_mp4(drv_dir._browser_downloads_dir / "dup_b.mp4", 15, height=1080)
        with mock.patch.object(drv_dir, "_navigate_to_channel", side_effect=AssertionError("no browser")):
            with self.assertRaises(UiDriverError) as e_dup:
                drv_dir.query(fx_dir["req"])
        self.assertEqual((e_dup.exception.code, e_dup.exception.state), ("CONFLICT", "unknown"))
        self.assertTrue(drv_dir._pending_video_path.is_file())

        # 6) 超过 180s 停滞冷却后退出 submitted，沿用同因有界停滞策略（短等非 90s + 单次 ctrl+r）；超 300s 触发一次 720p 兜底
        drv_stall = ui.OfficialFlowUiDriver(
            state_dir=self.root / "stall-state",
            media_root=self.root / "stall-media",
            home_override=str(self.root / "stall-home"),
        )
        fx_stall = self._seed_verified_hd_attempt("stall180", driver=drv_stall)
        base_wall = 1_700_000_000.0
        clock_s = {"mono": 500.0, "wall": base_wall + 190.0}

        def adv_s(dt: float) -> None:
            clock_s["mono"] += dt
            clock_s["wall"] += dt

        drv_stall._save_private_json(
            drv_stall._pending_video_path,
            {
                "attempt_id": fx_stall["attempt_id"],
                "editor": fx_stall["editor"],
                "name": "1080p 已高清重塑 · 消耗 5 个点数",
                "download_option": {"name": "1080p 已高清重塑 · 消耗 5 个点数", "tier": "1080p", "pricing": "explicit_credits", "code": "1080p_credits"},
                "download_balance_before": 24135,
                "started_at": base_wall,
                "before": {},
                "capture_sha256": None,
                "click_confirmed": True,
            },
        )
        with (
            mock.patch.object(drv_stall, "_navigate_to_channel", return_value=fx_stall["detail_closed"]),
            mock.patch.object(drv_stall, "_snapshot", return_value=fx_stall["detail_closed"]),
            mock.patch.object(drv_stall, "_press_key") as press_stall,
            mock.patch.object(drv_stall, "_click_control") as click_stall,
            mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock_s["mono"]),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock_s["wall"]),
            mock.patch.object(ui.time, "sleep", side_effect=adv_s),
        ):
            t_s1 = clock_s["mono"]
            with self.assertRaises(UiDriverError) as e_st1:
                drv_stall.query(fx_stall["req"])
            self.assertLessEqual(clock_s["mono"] - t_s1, 4.0)
            self.assertEqual((e_st1.exception.code, e_st1.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
            press_stall.assert_not_called()

            # 第 2 次超 180s 空闲复查 -> 单次 ctrl+r，仍不重购 1080p
            with self.assertRaises(UiDriverError) as e_st2:
                drv_stall.query(fx_stall["req"])
            self.assertEqual((e_st2.exception.code, e_st2.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
            press_stall.assert_called_once_with("ctrl+r", not_submitted=False)
            click_stall.assert_not_called()

        # 推进至 310s（超过 300s 兜底窗）-> 合法触发单次免单 720p 兜底
        clock_s["wall"] = base_wall + 310.0
        clock_s["mono"] = 900.0
        fb_clicked: list[str] = []

        def click_fb(ctrl: dict, *, not_submitted: bool) -> None:
            fb_clicked.append(str(ctrl["name"]))
            _write_mp4(drv_stall._browser_downloads_dir / "stall_fb_720p.mp4", 15, height=720)

        with (
            mock.patch.object(drv_stall, "_navigate_to_channel", return_value=fx_stall["detail_menu"]),
            mock.patch.object(drv_stall, "_snapshot", return_value=fx_stall["detail_menu"]),
            mock.patch.object(drv_stall, "_click_control", side_effect=click_fb),
            mock.patch.object(drv_stall, "_return_from_asset_detail_to_project_grid", return_value=fx_stall["detail_menu"]),
            mock.patch.object(drv_stall, "_read_balance_from_account_panel", return_value=(24130, fx_stall["detail_menu"])),
            mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock_s["mono"]),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock_s["wall"]),
            mock.patch.object(ui.time, "sleep", side_effect=adv_s),
        ):
            r_fb = drv_stall.query(fx_stall["req"])
        self.assertEqual((r_fb.state, r_fb.download_option), ("succeeded", "720p_original"))
        self.assertEqual(fb_clicked, ["720p 原始尺寸"])

    def test_hd_shared_downloads_exclusivity_blocks_music_and_other_video_shots_and_api_transitions(self) -> None:
        """Shared downloads dir is exclusive to active pending video: neither other video shots nor flow_music can steal or collide."""
        drv = ui.OfficialFlowUiDriver(
            state_dir=self.root / "excl-state",
            media_root=self.root / "excl-media",
            home_override=str(self.root / "excl-home"),
            download_timeout_s=0.35,
            hd_reload_wait_s=180.0,
        )
        fx_a = self._seed_verified_hd_attempt("shotA", driver=drv)
        drv._save_private_json(
            drv._pending_video_path,
            {
                "attempt_id": fx_a["attempt_id"],
                "editor": fx_a["editor"],
                "name": "1080p 已高清重塑 · 消耗 5 个点数",
                "download_option": {"name": "1080p 已高清重塑 · 消耗 5 个点数", "tier": "1080p", "pricing": "explicit_credits", "code": "1080p_credits"},
                "download_balance_before": 24135,
                "started_at": time.time(),
                "before": {},
                "capture_sha256": None,
                "click_confirmed": True,
            },
        )
        late_a = drv._browser_downloads_dir / "shot_a_1080p.mp4"
        _write_mp4(late_a, 15, height=1080)

        # 1) 另一视频镜头 shotB 停在网格页准备进详情下载：在点击网格卡之前即被排他拦截，绝不切走页面也不抢文件
        prompt_b = "Shot B sunlit library table"
        bound_b = "tile-" + hashlib.sha256(prompt_b.encode()).hexdigest()[:16] + "-1"
        title_b = "Library table pan"
        card_b = {
            "card_id": "tile-" + hashlib.sha256(title_b.encode()).hexdigest()[:16] + "-1",
            "name": title_b,
            "is_grid_tile": True,
            "video_thumbnail": True,
            "bbox": [40, 120, 300, 180],
            "texts": [title_b],
        }
        meta_b = {
            "attempt_id": "shot-b",
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "output_count": 1,
            "submitted": True,
            "project_id": "proj_shotB",
            "duration_seconds": 15,
            "hd_max_credits": 5,
            "task_id": bound_b,
            "expected_tile_id": bound_b,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
        }
        drv._save_attempt_meta("shot-b", meta_b)
        grid_b = {
            "address_url": "https://flow.google.com/project/proj_shotB",
            "window_bbox": [0, 0, 1280, 900],
            "doc_bbox": [0, 80, 1280, 820],
            "texts": ["24,135 个 Google Flow 点数"],
            "controls": [],
            "cards": [card_b],
        }
        req_b = UiQueryRequest(
            attempt_id="shot-b",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5},
            task_id=bound_b,
            output_dir=drv._media_root / "shot-b" / "raw",
            meta={},
            prompt=prompt_b,
        )
        with (
            mock.patch.object(drv, "_snapshot", side_effect=AssertionError("must not touch browser while HD pending")),
            mock.patch.object(drv, "_run_atspi", side_effect=AssertionError("must not switch tabs while HD pending")),
            mock.patch.object(drv, "_return_from_asset_detail_to_project_grid", side_effect=AssertionError("must not leave HD detail")),
            mock.patch.object(drv, "_click_bbox") as click_bbox_b,
            mock.patch.object(drv, "_click_control") as click_ctrl_b,
        ):
            with self.assertRaises(UiDriverError) as e_b:
                drv.query(req_b)
        self.assertEqual((e_b.exception.code, e_b.exception.state, e_b.exception.not_submitted), ("MEDIA_UNAVAILABLE", "unknown", False))
        click_bbox_b.assert_not_called()
        click_ctrl_b.assert_not_called()
        self.assertTrue(late_a.is_file())

        # 1b) 同一账号有高清 pending 时，音乐 side_chat query 与他单 cancel 同样绝不切走浏览器页面
        drv._save_attempt_meta(
            "mus-side-1",
            {
                "attempt_id": "mus-side-1",
                "channel": "flow_music",
                "music_mode": "side_chat",
                "music_title": "Midnight lullaby",
                "requested_format": "wav",
                "submitted": True,
                "staged_media_path": None,
            },
        )
        req_mus_q = UiQueryRequest(
            attempt_id="mus-side-1",
            channel="flow_music",
            unit="flow_music_credits",
            model_id="flow-lyria",
            parameters={"format": "wav"},
            task_id=None,
            output_dir=drv._media_root / "mus-side-1" / "raw",
            meta={},
        )
        with (
            mock.patch.object(drv, "_snapshot", side_effect=AssertionError("must not switch to flow_music")),
            mock.patch.object(drv, "_run_atspi", side_effect=AssertionError("must not select flow_music tab")),
        ):
            with self.assertRaises(UiDriverError) as e_mus_q:
                drv.query(req_mus_q)
        self.assertEqual((e_mus_q.exception.code, e_mus_q.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
        from scripts.flow_browser_contract import UiCancelRequest
        with (
            mock.patch.object(drv, "_snapshot", side_effect=AssertionError("cancel must not touch browser")),
            mock.patch.object(drv, "_navigate_to_channel", side_effect=AssertionError("cancel must not switch tab")),
        ):
            c_other = drv.cancel(
                UiCancelRequest(
                    attempt_id="shot-b",
                    channel="flow_video",
                    unit="flow_video_credits",
                    task_id=bound_b,
                    meta={},
                )
            )
        self.assertEqual((c_other.state, c_other.code), ("unknown", "CANCEL_UNSAFE"))

        # 2) flow_music 在视频 pending 在途时绝不能点击下载或共享下载目录
        music_ctrl = {
            "index": 3,
            "role": "menu item",
            "name": "Download WAV",
            "receipt_id": "song-1",
            "receipt_url": "https://www.flowmusic.app/",
            "format": "wav",
        }
        with mock.patch.object(drv, "_click_control") as click_music:
            with self.assertRaises(UiDriverError) as e_mus:
                drv._download_bound_card_to_output_dir(
                    download_controls=[music_ctrl],
                    output_dir=drv._media_root / "mus-1" / "raw",
                    attempt_id="mus-1",
                    channel="flow_music",
                )
        self.assertEqual((e_mus.exception.code, e_mus.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
        click_music.assert_not_called()
        self.assertTrue(late_a.is_file())

        # 3) 通过 FlowBrowserApiService 验证 submitted -> unknown（不粘滞在 submitted）-> succeeded 账本契约
        ledger = TaskLedger(self.root / "excl-api.db")
        service = api.FlowBrowserApiService(
            ledger=ledger,
            media_root=drv._media_root,
            driver=drv,
        )
        row = {
            "task_id": fx_a["attempt_id"],
            "kind": "flow_video",
            "status": "submitted",
            "external_id": fx_a["expected_tile"],
            "request": {
                "modelId": "omni-flash-1.2",
                "parameters": {"durationSeconds": 15, "hdMaxCredits": 5},
                "prompt": fx_a["prompt"],
            },
            "external_meta": {"unit": "flow_video_credits"},
            "file_sha256": None,
        }
        ledger.create_or_get(
            task_id=fx_a["attempt_id"],
            kind="flow_video",
            idempotency_key=f"flow-attempt:{fx_a['attempt_id']}",
            request=row["request"],
            external_meta={"channel": "flow_video", "unit": "flow_video_credits"},
        )
        ledger.update(fx_a["attempt_id"], status="submitted", external_id=fx_a["expected_tile"])

        # 先把 late_a 移出模拟等待态 -> API 返回 submitted
        late_tmp = self.root / "held_late_a.mp4"
        shutil.move(str(late_a), str(late_tmp))
        q1 = service._query_driver_locked(ledger.get(fx_a["attempt_id"]))
        self.assertEqual((q1["state"], q1["downloadOption"], q1.get("code")), ("submitted", "1080p_credits", None))

        # 放入无关文件触发 MEDIA_UNAVAILABLE(state="unknown") -> API 账本必须转为 unknown，不粘滞在 submitted
        noise = drv._browser_downloads_dir / "noise.txt"
        noise.write_text("x", encoding="utf-8")
        q2 = service._query_driver_locked(ledger.get(fx_a["attempt_id"]))
        self.assertEqual((q2["state"], q2["code"]), ("unknown", "MEDIA_UNAVAILABLE"))
        noise.unlink()

        # 放回原片 late_a -> API 直接收口为 succeeded 并释放 pending
        shutil.move(str(late_tmp), str(late_a))
        with mock.patch.object(ui.time, "sleep"):
            q3 = service._query_driver_locked(ledger.get(fx_a["attempt_id"]))
        self.assertEqual((q3["state"], q3["downloadOption"]), ("succeeded", "1080p_credits"))
        self.assertFalse(drv._pending_video_path.exists())

        # pending 释放后，flow_music 通道不再受排他阻塞（可正常触发下载流程）
        music_clicked: list[str] = []

        def click_music_ok(ctrl: dict, *, not_submitted: bool) -> None:
            music_clicked.append(str(ctrl["name"]))
            (drv._browser_downloads_dir / "song_1.wav").write_bytes(b"RIFF\x24\x00\x00\x00WAVEfmt ")

        with (
            mock.patch.object(drv, "_click_control", side_effect=click_music_ok),
            mock.patch.object(ui, "_verify_flow_music_audio", return_value={"mime_type": "audio/wav"}),
            mock.patch.object(ui.time, "sleep"),
        ):
            mus_path, mus_ct = drv._download_bound_card_to_output_dir(
                download_controls=[music_ctrl],
                output_dir=drv._media_root / "mus-1" / "raw",
                attempt_id="mus-1",
                channel="flow_music",
            )
        self.assertEqual((music_clicked, mus_ct), (["Download WAV"], "audio/wav"))
        self.assertTrue(mus_path.is_file())

    def test_real_generating_grid_tile_returns_submitted_with_bound_task_id_never_fakes_expected_id(self) -> None:
        """Strict generating_bound gate in submit & query: pure-text x1 same-project unique full-prompt card with explicit independent status."""
        self.assertIsNone(UiTaskResult(state="submitted").flow_video_stage)
        prompt = "Quiet bedroom moonlight shifting across linen curtains for eight hours"
        expected = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        project_id = "proj-gen-real"
        attempt_id = "gen-grid-1"
        meta_unbound = {
            "attempt_id": attempt_id,
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "output_count": 1,
            "submitted": True,
            "project_id": project_id,
            "duration_seconds": 15,
            "task_id": None,
            "expected_tile_id": expected,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": ["tile-0123456789abcdef-1"],
            "credits_quoted": 60,
            "observed_balance_before": 24195,
            "staged_media_path": None,
        }
        old_card = {
            "card_id": "tile-0123456789abcdef-1",
            "name": "Older finished clip",
            "is_grid_tile": True,
            "video_thumbnail": True,
            "texts": ["Older finished clip"],
            "control_indices": [],
        }
        req_unbound = UiQueryRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "outputCount": 1},
            task_id=None,
            output_dir=self.driver._media_root / attempt_id / "raw",
            meta={},
            prompt=prompt,
        )

        # 1) 缺卡/旧卡/他单/双卡 -> 绝不计算预期 ID 冒充绑定，state=unknown, task_id=None, flow_video_stage=None
        dup_a = {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": ["12%"], "control_indices": []}
        dup_b = {**dup_a, "card_id": expected[:-1] + "2"}
        other_card = {"card_id": "tile-fedcba9876543210-1", "name": "Other shot", "is_grid_tile": True, "video_thumbnail": False, "texts": ["20%"], "control_indices": []}
        for case, cards in (
            ("empty", []),
            ("old_only", [old_card]),
            ("other_shot", [old_card, other_card]),
            ("duplicate_prefix", [old_card, dup_b, dup_a]),
        ):
            with self.subTest(unbound_case=case):
                self.driver._save_attempt_meta(attempt_id, dict(meta_unbound))
                snap = {
                    "address_url": f"https://flow.google.com/project/{project_id}",
                    "has_document": True,
                    "doc_busy": False,
                    "texts": ["24,135 个 Google Flow 点数"],
                    "controls": [],
                    "cards": cards,
                }
                with mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap):
                    res = self.driver.query(req_unbound)
                self.assertEqual((res.state, res.task_id, res.flow_video_stage), ("unknown", None, None))
                self.assertIsNone(self.driver._load_attempt_meta(attempt_id)["task_id"])

        # 2) 纯文本 x1 同项目、唯一非空完整 prompt 实卡 + 独立生成中状态（单独生成中/百分比）-> query & submit 均标 generating_bound
        for texts_case in ([prompt, "37%"], [prompt, "生成中"], [prompt, "Generating", "37%"], ["0%"], ["100%"], ["正在生成…"]):
            with self.subTest(generating_texts=texts_case):
                self.driver._save_attempt_meta(attempt_id, dict(meta_unbound))
                gen_card = {
                    "card_id": expected,
                    "name": prompt,
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "texts": texts_case,
                    "control_indices": [],
                }
                snap = {
                    "address_url": f"https://flow.google.com/project/{project_id}",
                    "has_document": True,
                    "doc_busy": False,
                    "texts": ["24,135 个 Google Flow 点数"],
                    "controls": [],
                    "cards": [gen_card, old_card],
                }
                with mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap):
                    res1 = self.driver.query(req_unbound)
                self.assertEqual(
                    (res1.state, res1.task_id, res1.code, res1.not_submitted, res1.flow_video_stage),
                    ("submitted", expected, None, False, "generating_bound"),
                )
                saved = self.driver._load_attempt_meta(attempt_id)
                self.assertEqual((saved["task_id"], saved["is_grid_tile"]), (expected, True))

                req_bound = UiQueryRequest(
                    attempt_id=attempt_id,
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=expected,
                    output_dir=self.driver._media_root / attempt_id / "raw",
                    meta={},
                    prompt=prompt,
                )
                snap_78 = {**snap, "cards": [{**gen_card, "texts": ["78%"]}, old_card]}
                with mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap_78):
                    res2 = self.driver.query(req_bound)
                self.assertEqual((res2.state, res2.task_id, res2.flow_video_stage), ("submitted", expected, "generating_bound"))

        # 2b) submit() 命中唯一完整 prompt + 独立百分比/生成中 -> submitted + bound task_id + generating_bound；无独立状态则不标 generating_bound
        gen_btn = {"index": 0, "role": "button", "name": "Generate 60 credits", "states": ["enabled", "sensitive"]}
        prompt_entry = {"index": 1, "role": "entry", "name": "请描述视频内容", "text": prompt, "states": ["enabled", "editable", "sensitive"]}
        pre_grid = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Model: Omni 1.2 Flash", "15s", "Balance: 24195"],
            "controls": [gen_btn, prompt_entry],
            "cards": [old_card],
        }
        for sub_tag, card_texts, expect_stage in (
            ("sub_pct", [prompt, "12%"], "generating_bound"),
            ("sub_zh", [prompt, "生成中"], "generating_bound"),
            ("sub_no_status", [prompt], None),
            ("sub_empty_status", [], None),
        ):
            with self.subTest(submit_case=sub_tag):
                post_grid = {
                    **pre_grid,
                    "cards": [
                        {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": card_texts, "control_indices": []},
                        old_card,
                    ],
                }
                sub_req = UiSubmitRequest(
                    attempt_id=f"gen-{sub_tag}",
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt=prompt,
                    parameters={"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
                    output_count=1,
                    quote_id=f"q-{sub_tag}",
                    max_credits=60,
                    unit="flow_video_credits",
                    image_paths=(),
                    output_dir=self.driver._media_root / f"gen-{sub_tag}" / "raw",
                )
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", return_value=pre_grid),
                    mock.patch.object(self.driver, "_ensure_settings_and_apply_parameters", return_value=(pre_grid, "Omni 1.2 Flash", False)),
                    mock.patch.object(self.driver, "_enter_prompt", return_value=pre_grid),
                    mock.patch.object(self.driver, "_click_control"),
                    mock.patch.object(self.driver, "_snapshot", return_value=post_grid),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    r_sub = self.driver.submit(sub_req)
                self.assertEqual((r_sub.state, r_sub.task_id, r_sub.flow_video_stage), ("submitted", expected, expect_stage))

        # 3) 严格反例：不以无失败/无缩略图代替在生成；禁止 prompt 自带字触发；非纯文本/非 x1/空名/收费/故障/pending 均不给 generating_bound
        req_bound = UiQueryRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "outputCount": 1},
            task_id=expected,
            output_dir=self.driver._media_root / attempt_id / "raw",
            meta={},
            prompt=prompt,
        )
        base_snap = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "has_document": True,
            "doc_busy": False,
            "texts": [],
            "controls": [],
        }

        # 3a) 无独立状态文案（仅 prompt 或空列表）与非法百分比（999%）-> 如实回 unknown，绝不给 generating_bound
        for no_stat_texts in ([prompt], [], ["999%"], [prompt, "视频"]):
            with self.subTest(no_status=no_stat_texts):
                self.driver._save_attempt_meta(attempt_id, {**meta_unbound, "task_id": expected, "is_grid_tile": True})
                snap = {
                    **base_snap,
                    "cards": [{"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": no_stat_texts, "control_indices": []}, old_card],
                }
                with mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap):
                    r_ns = self.driver.query(req_bound)
                self.assertEqual((r_ns.state, r_ns.task_id, r_ns.flow_video_stage), ("unknown", expected, None))

        # 3b) prompt 自身含“generating / 生成中 / 37%”或 prompt 恰好就是“生成中”，页面无独立状态节点 -> 绝不能自触发 submitted 或 generating_bound
        for tricky_prompt in ("A turbine generating 37% power 生成中", "生成中"):
            with self.subTest(tricky_prompt=tricky_prompt):
                tricky_exp = "tile-" + hashlib.sha256(tricky_prompt.encode()).hexdigest()[:16] + "-1"
                tricky_aid = "gen-tricky-" + hashlib.sha256(tricky_prompt.encode()).hexdigest()[:6]
                self.driver._save_attempt_meta(
                    tricky_aid,
                    {**meta_unbound, "attempt_id": tricky_aid, "expected_tile_id": tricky_exp, "task_id": tricky_exp, "is_grid_tile": True},
                )
                tricky_snap = {
                    **base_snap,
                    "cards": [{"card_id": tricky_exp, "name": tricky_prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [tricky_prompt], "control_indices": []}, old_card],
                }
                tricky_req = UiQueryRequest(
                    attempt_id=tricky_aid,
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=tricky_exp,
                    output_dir=self.driver._media_root / tricky_aid / "raw",
                    meta={},
                    prompt=tricky_prompt,
                )
                with mock.patch.object(self.driver, "_navigate_to_channel", return_value=tricky_snap):
                    r_tricky = self.driver.query(tricky_req)
                self.assertEqual((r_tricky.state, r_tricky.task_id, r_tricky.flow_video_stage), ("unknown", tricky_exp, None))

        # 3c) 空名/非完全匹配名、未明收费、瞬态加载失败、非纯文本、非 x1 -> 绝不标 generating_bound
        neg_cases = [
            ("empty_name", {**meta_unbound, "task_id": expected, "is_grid_tile": True}, {"card_id": expected, "name": "", "is_grid_tile": True, "video_thumbnail": False, "texts": ["生成中"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 1}, "submitted"),
            ("short_name", {**meta_unbound, "task_id": expected, "is_grid_tile": True}, {"card_id": expected, "name": "Short title", "is_grid_tile": True, "video_thumbnail": False, "texts": ["37%"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 1}, "unknown"),
            ("unassigned_fee", {**meta_unbound, "task_id": expected, "is_grid_tile": True}, {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [prompt, "生成中", "生成将消耗 60 点"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 1}, "unknown"),
            ("transient_load_err", {**meta_unbound, "task_id": expected, "is_grid_tile": True}, {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [prompt, "生成中", "视频加载失败。"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 1}, "submitted"),
            ("transient_load_only", {**meta_unbound, "task_id": expected, "is_grid_tile": True}, {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [prompt, "视频加载失败。"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 1}, "unknown"),
            ("with_attached_image", {**meta_unbound, "task_id": expected, "is_grid_tile": True, "attached_images": [{"role": "reference", "sha256": "a" * 64, "filename": "r.png"}]}, {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [prompt, "Generating"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 1}, "submitted"),
            ("video_mode_edit", {**meta_unbound, "task_id": expected, "is_grid_tile": True, "video_mode": "edit"}, {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [prompt, "37%"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 1}, "unknown"),
            ("output_count_2", {**meta_unbound, "task_id": expected, "is_grid_tile": True, "output_count": 2}, {"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [prompt, "生成中"], "control_indices": []}, {"durationSeconds": 15, "outputCount": 2}, "submitted"),
        ]
        for label, m_neg, card_neg, p_neg, exp_state in neg_cases:
            with self.subTest(neg_stage_case=label):
                self.driver._save_attempt_meta(attempt_id, dict(m_neg))
                req_neg = UiQueryRequest(
                    attempt_id=attempt_id,
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters=p_neg,
                    task_id=expected,
                    output_dir=self.driver._media_root / attempt_id / "raw",
                    meta={},
                    prompt=prompt,
                )
                with mock.patch.object(self.driver, "_navigate_to_channel", return_value={**base_snap, "cards": [card_neg, old_card]}):
                    r_neg = self.driver.query(req_neg)
                self.assertEqual((r_neg.state, r_neg.task_id, r_neg.flow_video_stage), (exp_state, expected, None))

        # 3d) 存在 pending_video_download.json 时禁止标 generating_bound（即使卡片本身带 37%）
        self.driver._save_attempt_meta(attempt_id, {**meta_unbound, "task_id": expected, "is_grid_tile": True})
        self.driver._save_private_json(
            self.driver._pending_video_path,
            {"attempt_id": attempt_id, "editor": f"flow.google.com/project/{project_id}/edit/other", "name": "1080p 已高清重塑", "before": {}},
        )
        try:
            snap_with_pend = {
                **base_snap,
                "cards": [{"card_id": expected, "name": prompt, "is_grid_tile": True, "video_thumbnail": False, "texts": [prompt, "37%"], "control_indices": []}, old_card],
            }
            with mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap_with_pend):
                r_pend_block = self.driver.query(req_bound)
            self.assertEqual((r_pend_block.state, r_pend_block.flow_video_stage), ("unknown", None))
        finally:
            self.driver._pending_video_path.unlink(missing_ok=True)

        # 3e) 显式政策失败卡必须如实返回 failed + flow_video_stage=None
        fail_snap = {
            **base_snap,
            "cards": [
                {
                    "card_id": expected,
                    "name": prompt,
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "texts": ["失败", "违反政策"],
                    "control_indices": [],
                },
                old_card,
            ],
        }
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=fail_snap):
            r_fail = self.driver.query(req_bound)
        self.assertEqual((r_fail.state, r_fail.task_id, r_fail.code, r_fail.flow_video_stage), ("failed", expected, "POLICY_BLOCKED", None))

    def test_interleaved_two_bound_shots_both_renamed_bounded_readonly_probe_and_strict_negatives(self) -> None:
        """Two strictly anchored bound pure-text x1 shots both renamed: bounded read-only detail probe resolves both keeping old task_id; unproven multi-candidates stay 0-click."""
        def make_env(tag: str) -> dict:
            drv = ui.OfficialFlowUiDriver(
                state_dir=self.root / f"pair-{tag}-state",
                media_root=self.root / f"pair-{tag}-media",
                home_override=str(self.root / f"pair-{tag}-home"),
                download_timeout_s=0.35,
            )
            proj = f"proj_pair_{tag}"
            old_id = "tile-0000111122223333-1"
            old_card = {
                "card_id": old_id,
                "name": "Existing finished shot",
                "is_grid_tile": True,
                "video_thumbnail": True,
                "bbox": [40, 420, 300, 180],
                "texts": ["Existing finished shot"],
                "control_indices": [],
            }
            p_a = f"Shot A moonlight ocean pier wide dolly {tag}"
            p_b = f"Shot B warm cedar cabin rain window {tag}"
            e_a = "tile-" + hashlib.sha256(p_a.encode()).hexdigest()[:16] + "-1"
            e_b = "tile-" + hashlib.sha256(p_b.encode()).hexdigest()[:16] + "-1"
            t_a = f"Moonlight pier {tag}"
            t_b = f"Cedar rain {tag}"
            r_a = "tile-" + hashlib.sha256(t_a.encode()).hexdigest()[:16] + "-1"
            r_b = "tile-" + hashlib.sha256(t_b.encode()).hexdigest()[:16] + "-1"
            card_a = {"card_id": r_a, "name": t_a, "is_grid_tile": True, "video_thumbnail": True, "bbox": [40, 220, 300, 180], "texts": [t_a], "control_indices": []}
            card_b = {"card_id": r_b, "name": t_b, "is_grid_tile": True, "video_thumbnail": True, "bbox": [40, 20, 300, 180], "texts": [t_b], "control_indices": []}
            meta_a = {
                "attempt_id": f"att-a-{tag}",
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "output_count": 1,
                "submitted": True,
                "clicked_at_ns": 1_700_000_001_000_000_000,
                "project_id": proj,
                "duration_seconds": 15,
                "hd_max_credits": 5,
                "task_id": e_a,
                "expected_tile_id": e_a,
                "is_grid_tile": True,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [old_id],
                "credits_quoted": 60,
                "observed_balance_before": 24200,
                "staged_media_path": None,
            }
            meta_b = {
                "attempt_id": f"att-b-{tag}",
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "output_count": 1,
                "submitted": True,
                "clicked_at_ns": 1_700_000_002_000_000_000,
                "project_id": proj,
                "duration_seconds": 15,
                "hd_max_credits": 5,
                "task_id": e_b,
                "expected_tile_id": e_b,
                "is_grid_tile": True,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [e_a, old_id],
                "credits_quoted": 60,
                "observed_balance_before": 24140,
                "staged_media_path": None,
            }
            drv._save_attempt_meta(meta_a["attempt_id"], dict(meta_a))
            drv._save_attempt_meta(meta_b["attempt_id"], dict(meta_b))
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
            dl_btn = {
                "index": 2,
                "role": "button",
                "name": "下载媒体内容",
                "text": "",
                "description": "",
                "in_grid": False,
                "in_menu": False,
                "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
            }
            orig_item = _menu_item("720p 原始尺寸", index=10)
            hd_item = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11)
            four_k = _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12)
            def make_detail(asset: str, title: str, prompt_text: str, *, with_menu: bool) -> dict:
                ctrls = [
                    back_btn,
                    {"index": 0, "role": "entry", "name": "可编辑文本", "text": title, "in_grid": False, "in_menu": False, "states": ["enabled", "editable"]},
                ]
                if with_menu:
                    ctrls.extend([orig_item, hd_item, four_k])
                else:
                    ctrls.append(dl_btn)
                return {
                    "address_url": f"https://flow.google.com/project/{proj}/edit/{asset}",
                    "has_document": True,
                    "doc_busy": False,
                    "window_bbox": [0, 0, 1280, 900],
                    "doc_bbox": [0, 80, 1280, 820],
                    "texts": ["24,080 个 Google Flow 点数"],
                    "history_texts": [prompt_text],
                    "video_duration_seconds": 15,
                    "controls": ctrls,
                    "cards": [],
                }
            grid_ba = {
                "address_url": f"https://flow.google.com/project/{proj}",
                "has_document": True,
                "doc_busy": False,
                "window_bbox": [0, 0, 1280, 900],
                "doc_bbox": [0, 80, 1280, 820],
                "texts": ["24,080 个 Google Flow 点数"],
                "controls": [],
                "cards": [card_b, card_a, old_card],
            }
            req_a = UiQueryRequest(
                attempt_id=meta_a["attempt_id"],
                channel="flow_video",
                unit="flow_video_credits",
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                task_id=e_a,
                output_dir=drv._media_root / meta_a["attempt_id"] / "raw",
                meta={},
                prompt=p_a,
            )
            req_b = UiQueryRequest(
                attempt_id=meta_b["attempt_id"],
                channel="flow_video",
                unit="flow_video_credits",
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                task_id=e_b,
                output_dir=drv._media_root / meta_b["attempt_id"] / "raw",
                meta={},
                prompt=p_b,
            )
            return {
                "drv": drv,
                "proj": proj,
                "old_id": old_id,
                "old_card": old_card,
                "p_a": p_a,
                "p_b": p_b,
                "e_a": e_a,
                "e_b": e_b,
                "r_a": r_a,
                "r_b": r_b,
                "card_a": card_a,
                "card_b": card_b,
                "meta_a": meta_a,
                "meta_b": meta_b,
                "grid_ba": grid_ba,
                "detail_a_closed": make_detail("asset_a", t_a, p_a, with_menu=False),
                "detail_a_menu": make_detail("asset_a", t_a, p_a, with_menu=True),
                "detail_b_closed": make_detail("asset_b", t_b, p_b, with_menu=False),
                "detail_b_menu": make_detail("asset_b", t_b, p_b, with_menu=True),
                "req_a": req_a,
                "req_b": req_b,
            }

        # 1) 正例：两镜均改短标题 [R2, R1, old1]。A 先查：先探 R2（历史是 B -> 零下载，点返回）再探 R1（历史匹配 A -> 保留旧 task_id E1，走原 HD 预算/平衡校验并下载）
        env = make_env("ab")
        drv = env["drv"]
        state = {"page": env["grid_ba"]}
        clicked_boxes: list[list[int]] = []
        clicked_ctrls: list[dict] = []

        def fake_click_bbox(bbox: list[int], *, not_submitted: bool) -> None:
            clicked_boxes.append(list(bbox))
            if bbox == env["card_b"]["bbox"]:
                state["page"] = env["detail_b_closed"]
            elif bbox == env["card_a"]["bbox"]:
                state["page"] = env["detail_a_closed"]

        def fake_click_ctrl(ctrl: dict, *, not_submitted: bool) -> None:
            clicked_ctrls.append(dict(ctrl))
            name = ctrl.get("name", "")
            if name == "返回按钮，用于前往上一页":
                state["page"] = env["grid_ba"]
            elif name == "下载媒体内容":
                state["page"] = env["detail_a_menu"] if "asset_a" in str(ctrl.get("verified_editor")) else env["detail_b_menu"]
            elif "1080p" in name:
                fname = "pair_a_1080.mp4" if "asset_a" in str(ctrl.get("verified_editor")) else "pair_b_1080.mp4"
                _write_mp4(drv._browser_downloads_dir / fname, 15, height=1080)

        with (
            mock.patch.object(drv, "_navigate_to_channel", side_effect=lambda *a, **kw: state["page"]),
            mock.patch.object(drv, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: state["page"]),
            mock.patch.object(drv, "_move_mouse"),
            mock.patch.object(drv, "_click_bbox", side_effect=fake_click_bbox),
            mock.patch.object(drv, "_click_control", side_effect=fake_click_ctrl),
            mock.patch.object(drv, "_return_from_asset_detail_to_project_grid", return_value=env["grid_ba"]),
            mock.patch.object(drv, "_read_balance_from_account_panel", return_value=(24075, env["grid_ba"])),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_a = drv.query(env["req_a"])
        self.assertEqual((res_a.state, res_a.task_id, res_a.download_option), ("succeeded", env["e_a"], "1080p_credits"))
        self.assertEqual(clicked_boxes, [env["card_b"]["bbox"], env["card_a"]["bbox"]])
        self.assertEqual([c["name"] for c in clicked_ctrls], ["返回按钮，用于前往上一页", "下载媒体内容", "1080p 已高清重塑 · 消耗 5 个点数"])
        self.assertEqual(clicked_ctrls[2]["hd_download_policy"]["hd_max_credits"], 5)
        self.assertEqual(drv._load_attempt_meta(env["meta_a"]["attempt_id"])["task_id"], env["e_a"])
        self.assertEqual(drv._load_attempt_meta(env["meta_a"]["attempt_id"])["verified_tile_id"], env["r_a"])
        self.assertIsNone(drv._load_attempt_meta(env["meta_b"]["attempt_id"]).get("verified_tile_id"))

        # 2) 接着 B 在同一网格 [R2, R1, old1] 查询：识别 A 已核验 R1，单次直开 R2 并核验完整历史与资产防重，保留旧 task_id E2
        state["page"] = env["grid_ba"]
        clicked_boxes.clear()
        clicked_ctrls.clear()
        with (
            mock.patch.object(drv, "_navigate_to_channel", side_effect=lambda *a, **kw: state["page"]),
            mock.patch.object(drv, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: state["page"]),
            mock.patch.object(drv, "_move_mouse"),
            mock.patch.object(drv, "_click_bbox", side_effect=fake_click_bbox),
            mock.patch.object(drv, "_click_control", side_effect=fake_click_ctrl),
            mock.patch.object(drv, "_return_from_asset_detail_to_project_grid", return_value=env["grid_ba"]),
            mock.patch.object(drv, "_read_balance_from_account_panel", return_value=(24070, env["grid_ba"])),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_b = drv.query(env["req_b"])
        self.assertEqual((res_b.state, res_b.task_id, res_b.download_option), ("succeeded", env["e_b"], "1080p_credits"))
        self.assertEqual(clicked_boxes, [env["card_b"]["bbox"]])
        self.assertEqual([c["name"] for c in clicked_ctrls], ["下载媒体内容", "1080p 已高清重塑 · 消耗 5 个点数"])
        self.assertEqual(drv._load_attempt_meta(env["meta_b"]["attempt_id"])["task_id"], env["e_b"])

        # 3) 正例（反序验证不依赖网格顺序）：网格为 [R1, R2, old1]，B 先查（探 R1 不匹配 -> 返回 -> 探 R2 匹配），A 后查直开 R1
        env_rev = make_env("rev")
        drv_r = env_rev["drv"]
        grid_ab = {**env_rev["grid_ba"], "cards": [env_rev["card_a"], env_rev["card_b"], env_rev["old_card"]]}
        st_r = {"page": grid_ab}
        boxes_r: list[list[int]] = []

        def click_bbox_r(bbox: list[int], *, not_submitted: bool) -> None:
            boxes_r.append(list(bbox))
            st_r["page"] = env_rev["detail_a_closed"] if bbox == env_rev["card_a"]["bbox"] else env_rev["detail_b_closed"]

        def click_ctrl_r(ctrl: dict, *, not_submitted: bool) -> None:
            name = ctrl.get("name", "")
            if name == "返回按钮，用于前往上一页":
                st_r["page"] = grid_ab
            elif name == "下载媒体内容":
                st_r["page"] = env_rev["detail_a_menu"] if "asset_a" in str(ctrl.get("verified_editor")) else env_rev["detail_b_menu"]
            elif "1080p" in name:
                fname = "rev_a_1080.mp4" if "asset_a" in str(ctrl.get("verified_editor")) else "rev_b_1080.mp4"
                _write_mp4(drv_r._browser_downloads_dir / fname, 15, height=1080)

        with (
            mock.patch.object(drv_r, "_navigate_to_channel", side_effect=lambda *a, **kw: st_r["page"]),
            mock.patch.object(drv_r, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: st_r["page"]),
            mock.patch.object(drv_r, "_move_mouse"),
            mock.patch.object(drv_r, "_click_bbox", side_effect=click_bbox_r),
            mock.patch.object(drv_r, "_click_control", side_effect=click_ctrl_r),
            mock.patch.object(drv_r, "_return_from_asset_detail_to_project_grid", return_value=grid_ab),
            mock.patch.object(drv_r, "_read_balance_from_account_panel", return_value=(24070, grid_ab)),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_b1 = drv_r.query(env_rev["req_b"])
            self.assertEqual((r_b1.state, r_b1.task_id), ("succeeded", env_rev["e_b"]))
            self.assertEqual(boxes_r, [env_rev["card_a"]["bbox"], env_rev["card_b"]["bbox"]])
            st_r["page"] = grid_ab
            boxes_r.clear()
            r_a2 = drv_r.query(env_rev["req_a"])
            self.assertEqual((r_a2.state, r_a2.task_id), ("succeeded", env_rev["e_a"]))
            self.assertEqual(boxes_r, [env_rev["card_a"]["bbox"]])

        # 4) 严格反例矩阵：无归属/未绑定/锚点断裂/陌生卡插入/第三单并发/三张新卡/非纯文本/非 x1/伙伴已失败/历史残缺 -> 全部 0 点击返回 unknown
        neg_scenarios = (
            "cur_unbound",
            "partner_unbound",
            "missing_e1_anchor",
            "foreign_between_clicks",
            "third_unresolved",
            "third_newer_resolved",
            "three_new_cards",
            "partner_has_image",
            "partner_output_2",
            "partner_failed",
            "corrupt_history_file",
        )
        for neg_case in neg_scenarios:
            with self.subTest(pair_negative=neg_case):
                e = make_env(f"neg_{neg_case}")
                d = e["drv"]
                grid = dict(e["grid_ba"])
                req = e["req_a"]
                ma = dict(e["meta_a"])
                mb = dict(e["meta_b"])
                if neg_case == "cur_unbound":
                    ma["task_id"] = None
                    d._save_attempt_meta(ma["attempt_id"], ma)
                    req = UiQueryRequest(
                        attempt_id=req.attempt_id, channel=req.channel, unit=req.unit, model_id=req.model_id,
                        parameters=req.parameters, task_id=None, output_dir=req.output_dir, meta={}, prompt=req.prompt,
                    )
                elif neg_case == "partner_unbound":
                    mb["task_id"] = None
                    d._save_attempt_meta(mb["attempt_id"], mb)
                elif neg_case == "missing_e1_anchor":
                    mb["pre_click_card_ids"] = [e["old_id"]]
                    d._save_attempt_meta(mb["attempt_id"], mb)
                elif neg_case == "foreign_between_clicks":
                    mb["pre_click_card_ids"] = [e["e_a"], "tile-9999888877776666-1", e["old_id"]]
                    d._save_attempt_meta(mb["attempt_id"], mb)
                elif neg_case == "third_unresolved":
                    d._save_attempt_meta("att-third-unres", {
                        **mb, "attempt_id": "att-third-unres", "clicked_at_ns": 1_700_000_000_500_000_000,
                        "expected_tile_id": "tile-aaaaaaaaaaaaaaaa-1", "task_id": "tile-aaaaaaaaaaaaaaaa-1",
                        "pre_click_card_ids": [], "staged_media_path": None,
                    })
                elif neg_case == "third_newer_resolved":
                    d._save_attempt_meta("att-third-newer", {
                        **mb, "attempt_id": "att-third-newer", "clicked_at_ns": 1_700_000_003_000_000_000,
                        "expected_tile_id": "tile-bbbbbbbbbbbbbbbb-1", "task_id": "tile-bbbbbbbbbbbbbbbb-1",
                        "pre_click_card_ids": [e["e_a"], e["old_id"]], "staged_media_path": "/tmp/fake.mp4",
                    })
                elif neg_case == "three_new_cards":
                    c3 = {"card_id": "tile-cccccccccccccccc-1", "name": "Third card", "is_grid_tile": True, "video_thumbnail": True, "bbox": [360, 20, 300, 180], "texts": ["Third card"], "control_indices": []}
                    grid = {**grid, "cards": [c3, e["card_b"], e["card_a"], e["old_card"]]}
                elif neg_case == "partner_has_image":
                    mb["attached_images"] = [{"role": "reference", "sha256": "a" * 64, "filename": "r.png"}]
                    d._save_attempt_meta(mb["attempt_id"], mb)
                elif neg_case == "partner_output_2":
                    mb["output_count"] = 2
                    d._save_attempt_meta(mb["attempt_id"], mb)
                elif neg_case == "partner_failed":
                    mb["verified_failure"] = {
                        "attempt_id": mb["attempt_id"], "project_id": e["proj"], "card_id": e["e_b"],
                        "code": "POLICY_BLOCKED", "expected_tile_id": e["e_b"],
                        "prompt_sha256": hashlib.sha256(e["p_b"].encode()).hexdigest(),
                        "verified_via": "reuse_prompt", "verified_at_ns": 1_700_000_005_000_000_000,
                    }
                    d._save_attempt_meta(mb["attempt_id"], mb)
                elif neg_case == "corrupt_history_file":
                    (d._attempts_dir / ("f" * 28 + ".json")).write_text("{corrupt", encoding="utf-8")

                with (
                    mock.patch.object(d, "_navigate_to_channel", return_value=grid),
                    mock.patch.object(d, "_click_bbox") as no_box,
                    mock.patch.object(d, "_click_control") as no_ctrl,
                ):
                    r_neg = d.query(req)
                self.assertEqual(r_neg.state, "unknown")
                no_box.assert_not_called()
                no_ctrl.assert_not_called()

        # 5) 详情历史两张都不匹配 / 无返回按钮 -> 零下载，绝不写入错误 verified_asset_id
        env_mm = make_env("mismatch")
        drv_mm = env_mm["drv"]
        wrong_a = {**env_mm["detail_a_closed"], "history_texts": ["Unrelated third prompt"]}
        st_mm = {"page": env_mm["grid_ba"]}

        def click_bbox_mm(bbox: list[int], *, not_submitted: bool) -> None:
            st_mm["page"] = env_mm["detail_b_closed"] if bbox == env_mm["card_b"]["bbox"] else wrong_a

        def click_ctrl_mm(ctrl: dict, *, not_submitted: bool) -> None:
            if ctrl.get("name") == "返回按钮，用于前往上一页":
                st_mm["page"] = env_mm["grid_ba"]
            else:
                raise AssertionError(f"unexpected download click: {ctrl}")

        with (
            mock.patch.object(drv_mm, "_navigate_to_channel", side_effect=lambda *a, **kw: st_mm["page"]),
            mock.patch.object(drv_mm, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: st_mm["page"]),
            mock.patch.object(drv_mm, "_move_mouse"),
            mock.patch.object(drv_mm, "_click_bbox", side_effect=click_bbox_mm),
            mock.patch.object(drv_mm, "_click_control", side_effect=click_ctrl_mm),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_mm = drv_mm.query(env_mm["req_a"])
        self.assertEqual(r_mm.state, "unknown")
        self.assertIsNone(drv_mm._load_attempt_meta(env_mm["meta_a"]["attempt_id"]).get("verified_asset_id"))

    def test_navigate_guard_blocks_foreign_quote_submit_query_cancel_without_permanent_lock(self) -> None:
        """Unified _navigate_to_channel guard blocks foreign quote/new-submit/query/cancel during active confirmed HD pending, preserves self & not_submitted=True, and never permanently locks on stale/expired/corrupt pending."""
        from scripts.flow_browser_contract import UiCancelRequest

        drv = ui.OfficialFlowUiDriver(
            state_dir=self.root / "navguard-state",
            media_root=self.root / "navguard-media",
            home_override=str(self.root / "navguard-home"),
        )
        fx_a = self._seed_verified_hd_attempt("navA", driver=drv)
        base_wall = 1_700_000_000.0
        clock = {"wall": base_wall + 40.0}

        def seed_pending(extra: dict | None = None) -> None:
            payload = {
                "attempt_id": fx_a["attempt_id"],
                "editor": fx_a["editor"],
                "name": "1080p 已高清重塑 · 消耗 5 个点数",
                "download_option": {
                    "name": "1080p 已高清重塑 · 消耗 5 个点数",
                    "tier": "1080p",
                    "pricing": "explicit_credits",
                    "code": "1080p_credits",
                },
                "download_balance_before": 24135,
                "started_at": base_wall,
                "before": {},
                "capture_sha256": None,
                "click_confirmed": True,
            }
            if extra:
                payload.update(extra)
            drv._save_private_json(drv._pending_video_path, payload)

        seed_pending()
        quote_vid = UiQuoteRequest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="New run quote prompt",
            parameters={"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none"},
            output_count=1,
        )
        quote_mus = UiQuoteRequest(
            channel="flow_music",
            model_id="flow-lyria",
            prompt="New run music prompt",
            parameters={"format": "wav"},
            output_count=1,
        )
        new_submit = UiSubmitRequest(
            attempt_id="new-run-shot-1",
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Brand new run shot should never be falsely charged",
            parameters={"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
            output_count=1,
            quote_id="q-new-run",
            max_credits=60,
            unit="flow_video_credits",
            image_paths=(),
            output_dir=drv._media_root / "new-run-shot-1" / "raw",
        )
        other_query = UiQueryRequest(
            attempt_id="other-run-q",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15},
            task_id="tile-1111222233334444-1",
            output_dir=drv._media_root / "other-run-q" / "raw",
            meta={},
            prompt="Other run query",
        )
        drv._save_attempt_meta(
            "other-run-q",
            {
                "attempt_id": "other-run-q",
                "channel": "flow_video",
                "project_id": "other_proj",
                "submitted": True,
                "task_id": "tile-1111222233334444-1",
                "staged_media_path": None,
            },
        )

        # 1) 确认有效且未过期（40s < 180s）的 HD pending 在途：其他 run 核价/新提交/查询/取消均在 _navigate_to_channel 入口被拦截，0 浏览器操作、不切离详情
        with (
            mock.patch.object(drv, "_snapshot", side_effect=AssertionError("must not snapshot or exit HD detail")),
            mock.patch.object(drv, "_run_atspi", side_effect=AssertionError("must not call AT-SPI")),
            mock.patch.object(drv, "_return_from_asset_detail_to_project_grid", side_effect=AssertionError("must not exit detail")),
            mock.patch.object(drv, "_click_control", side_effect=AssertionError("must not click")),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
        ):
            for q_req in (quote_vid, quote_mus):
                with self.assertRaises(UiDriverError) as e_q:
                    drv.quote(q_req)
                self.assertEqual((e_q.exception.code, e_q.exception.not_submitted), ("BROWSER_UNAVAILABLE", True))

            with self.assertRaises(UiDriverError) as e_sub:
                drv.submit(new_submit)
            self.assertEqual((e_sub.exception.code, e_sub.exception.not_submitted), ("BROWSER_UNAVAILABLE", True))
            # 新提交绝不落盘为已提交
            self.assertIsNone(drv._load_attempt_meta("new-run-shot-1"))

            with self.assertRaises(UiDriverError) as e_oq:
                drv.query(other_query)
            self.assertEqual((e_oq.exception.code, e_oq.exception.state, e_oq.exception.not_submitted), ("MEDIA_UNAVAILABLE", "unknown", False))

            c_res = drv.cancel(
                UiCancelRequest(
                    attempt_id="other-run-q",
                    channel="flow_video",
                    unit="flow_video_credits",
                    task_id="tile-1111222233334444-1",
                    meta={},
                )
            )
            self.assertEqual((c_res.state, c_res.code, c_res.not_submitted), ("unknown", "CANCEL_UNSAFE", False))

        # 1b) 经 FlowBrowserApiService 验证新提交被拒时返回 HTTP 503 + notSubmitted=True（绝不误标为已扣/unknown）
        ledger = TaskLedger(self.root / "navguard-api.db")
        svc = api.FlowBrowserApiService(ledger=ledger, media_root=drv._media_root, driver=drv)
        quote_params = {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1}
        with mock.patch.object(drv, "quote", return_value=UiQuoteResult(channel="flow_video", credits=60, unit="flow_video_credits", output_count=1, parameters=quote_params, observed_balance=24000)):
            _, q_resp = svc.handle_quote(
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": new_submit.prompt,
                    "parameters": quote_params,
                    "outputCount": 1,
                }
            )
        digest = api.compute_input_digest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt=new_submit.prompt,
            parameters={**quote_params, "modelId": "omni-flash-1.2", "outputCount": 1},
        )
        with (
            mock.patch.object(drv, "_snapshot", side_effect=AssertionError("must not touch browser")),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
        ):
            with self.assertRaises(api.ApiHttpError) as api_err:
                svc.handle_create_task(
                    {
                        "attemptId": new_submit.attempt_id,
                        "channel": "flow_video",
                        "unit": "flow_video_credits",
                        "modelId": "omni-flash-1.2",
                        "prompt": new_submit.prompt,
                        "parameters": quote_params,
                        "outputCount": 1,
                        "quoteId": q_resp["quoteId"],
                        "maxCredits": 60,
                        "inputDigest": digest,
                    }
                )
        self.assertEqual((api_err.exception.status, api_err.exception.code, api_err.exception.not_submitted), (503, "BROWSER_UNAVAILABLE", True))
        saved_row = ledger.get(new_submit.attempt_id)
        self.assertEqual(saved_row["status"], "failed")
        self.assertTrue(saved_row["external_meta"]["notSubmitted"])

        # 2) 本单原任务自身调用 _navigate_to_channel(attempt_id=fx_a["attempt_id"]) 不被拦截（保留原任务自恢复）
        with (
            mock.patch.object(drv, "_snapshot", return_value=fx_a["detail_closed"]) as self_snap,
            mock.patch.object(drv, "_dismiss_whats_new_modal", side_effect=lambda s, **kw: s),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
        ):
            nav_self = drv._navigate_to_channel(
                "flow_video",
                preserve_if_same_origin=True,
                not_submitted=False,
                expected_project_id=fx_a["project_id"],
                attempt_id=fx_a["attempt_id"],
            )
        self.assertIs(nav_self, fx_a["detail_closed"])
        self_snap.assert_called_once()

        # 2b) P2 回归：180s..300s 窗口（含 180s 单次刷新 download_reloaded=True 前后，无 .crdownload 时）
        # 仍须阻止外来视频/音乐核价、新提交、查询与取消，同时原任务自身可放行且退出 180s 盲等自查。
        for mid_label, mid_wall, reloaded in (
            ("195s_before_reload", base_wall + 195.0, False),
            ("240s_after_reload", base_wall + 240.0, True),
        ):
            with self.subTest(hd_nav_guard_mid_window=mid_label):
                seed_pending()
                owner_mid = drv._load_attempt_meta(fx_a["attempt_id"])
                owner_mid["download_stalled"] = reloaded
                owner_mid["download_reloaded"] = reloaded
                drv._save_attempt_meta(fx_a["attempt_id"], owner_mid)
                clock["wall"] = mid_wall
                with (
                    mock.patch.object(drv, "_snapshot", side_effect=AssertionError("must not switch away in 180..300s")),
                    mock.patch.object(drv, "_run_atspi", side_effect=AssertionError("must not call AT-SPI in 180..300s")),
                    mock.patch.object(drv, "_click_control", side_effect=AssertionError("must not click in 180..300s")),
                    mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
                ):
                    for q_req in (quote_vid, quote_mus):
                        with self.assertRaises(UiDriverError) as e_mid_q:
                            drv.quote(q_req)
                        self.assertEqual((e_mid_q.exception.code, e_mid_q.exception.not_submitted), ("BROWSER_UNAVAILABLE", True))
                    with self.assertRaises(UiDriverError) as e_mid_sub:
                        drv.submit(new_submit)
                    self.assertEqual((e_mid_sub.exception.code, e_mid_sub.exception.not_submitted), ("BROWSER_UNAVAILABLE", True))
                    self.assertIsNone(drv._load_attempt_meta("new-run-shot-1"))
                    with self.assertRaises(UiDriverError) as e_mid_oq:
                        drv.query(other_query)
                    self.assertEqual((e_mid_oq.exception.code, e_mid_oq.exception.state, e_mid_oq.exception.not_submitted), ("MEDIA_UNAVAILABLE", "unknown", False))
                    c_mid = drv.cancel(
                        UiCancelRequest(
                            attempt_id="other-run-q",
                            channel="flow_video",
                            unit="flow_video_credits",
                            task_id="tile-1111222233334444-1",
                            meta={},
                        )
                    )
                    self.assertEqual((c_mid.state, c_mid.code, c_mid.not_submitted), ("unknown", "CANCEL_UNSAFE", False))

                # 原任务自身在 180..300s 不被拦截，且经真实 drv.query 入口主动退出 180s 短查询盲等进入详情自查（绝不锁死原任务）
                with (
                    mock.patch.object(drv, "_snapshot", return_value=fx_a["detail_closed"]) as self_mid_snap,
                    mock.patch.object(drv, "_dismiss_whats_new_modal", side_effect=lambda s, **kw: s),
                    mock.patch.object(drv, "_wait_for_browser_download", return_value=None),
                    mock.patch.object(drv, "_press_key") as mid_reload_key,
                    mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
                ):
                    nav_self_mid = drv._navigate_to_channel(
                        "flow_video",
                        preserve_if_same_origin=True,
                        not_submitted=False,
                        expected_project_id=fx_a["project_id"],
                        attempt_id=fx_a["attempt_id"],
                    )
                    fast_res = drv._short_query_confirmed_hd_pending(
                        fx_a["req"],
                        drv._read_pending_video_download(),
                        drv._load_attempt_meta(fx_a["attempt_id"]),
                    )
                    with self.assertRaises(UiDriverError) as self_q_err:
                        drv.query(fx_a["req"])
                self.assertIs(nav_self_mid, fx_a["detail_closed"])
                self.assertGreaterEqual(self_mid_snap.call_count, 2)
                self.assertIsNone(fast_res)
                self.assertEqual((self_q_err.exception.code, self_q_err.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
                if reloaded:
                    mid_reload_key.assert_not_called()

        # 恢复 owner 初始状态供后续用例验证
        owner_reset = drv._load_attempt_meta(fx_a["attempt_id"])
        owner_reset.pop("download_stalled", None)
        owner_reset.pop("download_reloaded", None)
        drv._save_attempt_meta(fx_a["attempt_id"], owner_reset)

        # 3) 确有部分下载（.crdownload）在 220s/290s 受保护；超过 300s 兜底窗或点击前已残留的临时文件不永久锁死
        part_file = drv._browser_downloads_dir / "nav_a.mp4.crdownload"
        drv._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
        part_file.write_bytes(b"active")
        try:
            seed_pending()
            for part_wall in (base_wall + 220.0, base_wall + 290.0):
                clock["wall"] = part_wall
                with (
                    mock.patch.object(drv, "_snapshot", side_effect=AssertionError("must not switch during active crdownload")),
                    mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
                ):
                    with self.assertRaises(UiDriverError) as e_part:
                        drv.quote(quote_vid)
                    self.assertEqual((e_part.exception.code, e_part.exception.not_submitted), ("BROWSER_UNAVAILABLE", True))
                    with self.assertRaises(UiDriverError) as e_part_mus:
                        drv.quote(quote_mus)
                    self.assertEqual((e_part_mus.exception.code, e_part_mus.exception.not_submitted), ("BROWSER_UNAVAILABLE", True))

            clock["wall"] = base_wall + 310.0
            with (
                mock.patch.object(drv, "_snapshot", return_value={"has_document": True, "doc_busy": False, "address_url": "https://flow.google.com/project/p", "texts": [], "controls": []}) as snap_exp_part,
                mock.patch.object(drv, "_dismiss_whats_new_modal", side_effect=lambda s, **kw: s),
                mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
            ):
                drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
            snap_exp_part.assert_called_once()

            # 点击前 before 清单中已存在的陈旧 .crdownload 不得冒充本次活动传输锁死切页
            st_part = part_file.stat()
            seed_pending({"before": {part_file.name: [st_part.st_size, st_part.st_mtime_ns, st_part.st_ino]}})
            clock["wall"] = base_wall + 40.0
            with (
                mock.patch.object(drv, "_snapshot", return_value={"has_document": True, "doc_busy": False, "address_url": "https://flow.google.com/project/p", "texts": [], "controls": []}) as snap_pre_temp,
                mock.patch.object(drv, "_dismiss_whats_new_modal", side_effect=lambda s, **kw: s),
                mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
            ):
                drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
            snap_pre_temp.assert_called_once()
        finally:
            part_file.unlink(missing_ok=True)

        # 4) 释放后绝不永久锁死：超过 300s 兜底窗（含已刷新）、已切 720p 兜底、pending 释放、未确认或损坏 JSON 均放行新单
        probe_page = {"has_document": True, "doc_busy": False, "address_url": "https://flow.google.com/project/p", "texts": [], "controls": []}
        for stale_case in ("expired_300s", "fallback_attempted", "pending_unlinked", "unconfirmed", "corrupt_json"):
            with self.subTest(stale_nav_case=stale_case):
                if stale_case == "expired_300s":
                    seed_pending()
                    owner_exp = drv._load_attempt_meta(fx_a["attempt_id"])
                    owner_exp["download_reloaded"] = True
                    drv._save_attempt_meta(fx_a["attempt_id"], owner_exp)
                    clock["wall"] = base_wall + 305.0
                elif stale_case == "fallback_attempted":
                    seed_pending({"fallback_attempted": True})
                    clock["wall"] = base_wall + 240.0
                elif stale_case == "pending_unlinked":
                    drv._pending_video_path.unlink(missing_ok=True)
                    clock["wall"] = base_wall + 240.0
                elif stale_case == "unconfirmed":
                    seed_pending({"click_confirmed": False})
                    clock["wall"] = base_wall + 10.0
                elif stale_case == "corrupt_json":
                    drv._pending_video_path.write_text("{corrupt", encoding="utf-8")
                    clock["wall"] = base_wall + 10.0
                with (
                    mock.patch.object(drv, "_snapshot", return_value=probe_page) as snap_ok,
                    mock.patch.object(drv, "_dismiss_whats_new_modal", side_effect=lambda s, **kw: s),
                    mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
                ):
                    out = drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
                self.assertIs(out, probe_page)
                snap_ok.assert_called_once()
                if stale_case == "expired_300s":
                    owner_exp = drv._load_attempt_meta(fx_a["attempt_id"])
                    owner_exp.pop("download_reloaded", None)
                    drv._save_attempt_meta(fx_a["attempt_id"], owner_exp)

        # 5) 原任务已移入 raw/ 的文件：他单导航前可替原单静默补齐回执并释放 pending，不锁新单
        seed_pending({"capture_sha256": None})
        staged_a = fx_a["raw_dir"] / f"receipt_{fx_a['attempt_id']}.mp4"
        _write_mp4(staged_a, 15, height=1080)
        seed_pending({"capture_sha256": ui.sha256_file(staged_a)})
        clock["wall"] = base_wall + 30.0
        with (
            mock.patch.object(drv, "_snapshot", return_value=probe_page) as snap_reconciled,
            mock.patch.object(drv, "_dismiss_whats_new_modal", side_effect=lambda s, **kw: s),
            mock.patch.object(ui.time, "time", side_effect=lambda: clock["wall"]),
        ):
            out_rec = drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
        self.assertIs(out_rec, probe_page)
        snap_reconciled.assert_called_once()
        self.assertFalse(drv._pending_video_path.exists())
        self.assertEqual(drv._load_attempt_meta(fx_a["attempt_id"])["staged_media_path"], str(staged_a))

    def test_sliding_window_interleaved_abc_landed_witness_old_history_and_strict_negatives(self) -> None:
        """P1 组合回归：滑窗 A->B->C（A 先收或 B 先收、两镜分别/同时改名、先收 B/C 或 A/C、A+B 都先收再发 C）、旧项目失败/取消/无关记录不拦截、第三方卡/伪证/碰撞严格拒收。"""

        def build_sw_env(tag: str) -> dict:
            drv = ui.OfficialFlowUiDriver(
                state_dir=self.root / f"sw-{tag}-state",
                media_root=self.root / f"sw-{tag}-media",
                home_override=str(self.root / f"sw-{tag}-home"),
                download_timeout_s=0.35,
                hd_reload_wait_s=180.0,
                hd_fallback_wait_s=300.0,
            )
            drv._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
            proj = f"proj-sw-{tag}"
            old_title = "Existing prologue clip"
            old_id = ui._video_tile_id(old_title)
            old_card = {
                "card_id": old_id, "name": old_title, "is_grid_tile": True, "video_thumbnail": True,
                "bbox": [40, 480, 300, 180], "texts": [old_title], "control_indices": [],
            }
            prompts = {
                "a": f"Shot A full prompt {tag}: midnight alarm ticks quietly beside frosted glass.",
                "b": f"Shot B full prompt {tag}: blue streetlight glides across empty hallway floor.",
                "c": f"Shot C full prompt {tag}: morning kettle steams softly on wooden kitchen counter.",
            }
            short_titles = {
                "a": f"Midnight alarm {tag}",
                "b": f"Blue hallway {tag}",
                "c": f"Morning kettle {tag}",
            }
            exp = {k: ui._video_tile_id(v) for k, v in prompts.items()}
            ren = {k: ui._video_tile_id(v) for k, v in short_titles.items()}
            assets = {"a": f"asset-a-{tag}", "b": f"asset-b-{tag}", "c": f"asset-c-{tag}"}
            aids = {"a": f"att-sw-{tag}-a", "b": f"att-sw-{tag}-b", "c": f"att-sw-{tag}-c"}
            bboxes = {
                "c": [40, 20, 300, 180],
                "b": [40, 200, 300, 180],
                "a": [40, 340, 300, 180],
            }
            gen_cards = {
                k: {
                    "card_id": exp[k], "name": prompts[k], "is_grid_tile": True, "video_thumbnail": False,
                    "bbox": bboxes[k], "texts": [prompts[k], "45%"], "control_indices": [],
                }
                for k in ("a", "b", "c")
            }
            ren_cards = {
                k: {
                    "card_id": ren[k], "name": short_titles[k], "is_grid_tile": True, "video_thumbnail": True,
                    "bbox": bboxes[k], "texts": [short_titles[k]], "control_indices": [],
                }
                for k in ("a", "b", "c")
            }

            back_btn = {
                "index": 1, "role": "button", "name": "返回按钮，用于前往上一页",
                "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive"],
            }
            dl_btn = {
                "index": 2, "role": "button", "name": "下载媒体内容",
                "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive"],
            }
            orig_item = _menu_item("720p 原始尺寸", index=10)
            hd_item = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11)
            four_k = _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12)

            def make_detail(asset: str, title: str, prompt_text: str, *, with_menu: bool) -> dict:
                ctrls = [
                    back_btn,
                    {"index": 0, "role": "entry", "name": "可编辑文本", "text": title, "in_grid": False, "in_menu": False, "states": ["enabled", "editable"]},
                ]
                if with_menu:
                    ctrls.extend([orig_item, hd_item, four_k])
                else:
                    ctrls.append(dl_btn)
                return {
                    "address_url": f"https://flow.google.com/project/{proj}/edit/{asset}",
                    "has_document": True,
                    "doc_busy": False,
                    "window_bbox": [0, 0, 1280, 900],
                    "doc_bbox": [0, 80, 1280, 820],
                    "texts": ["24,080 个 Google Flow 点数"],
                    "history_texts": [prompt_text],
                    "video_duration_seconds": 15,
                    "controls": ctrls,
                    "cards": [],
                }

            def make_grid(card_list: list[dict]) -> dict:
                return {
                    "address_url": f"https://flow.google.com/project/{proj}",
                    "has_document": True,
                    "doc_busy": False,
                    "window_bbox": [0, 0, 1280, 900],
                    "doc_bbox": [0, 80, 1280, 820],
                    "texts": ["24,080 个 Google Flow 点数"],
                    "controls": [],
                    "cards": list(card_list),
                }

            def save_shot(k: str, *, before_ids: list[str], clicked_at_ns: int, landed: bool = False) -> dict:
                meta = {
                    "attempt_id": aids[k],
                    "channel": "flow_video",
                    "project_id": proj,
                    "submitted": True,
                    "task_id": exp[k],
                    "expected_tile_id": exp[k],
                    "is_grid_tile": True,
                    "output_count": 1,
                    "duration_seconds": 15,
                    "prompt_sha256": hashlib.sha256(prompts[k].encode()).hexdigest(),
                    "pre_click_card_ids": list(before_ids),
                    "pre_click_cards_observed": True,
                    "clicked_at_ns": clicked_at_ns,
                    "observed_balance_before": 24100,
                    "credits_quoted": 60,
                    "staged_media_path": None,
                }
                if landed:
                    raw_dir = drv._media_root / aids[k] / "raw"
                    raw_dir.mkdir(parents=True, exist_ok=True)
                    staged = raw_dir / f"receipt_{aids[k]}.mp4"
                    _write_mp4(staged, 15, height=1080)
                    meta.update(
                        verified_tile_id=ren[k],
                        verified_asset_id=assets[k],
                        downloaded_tile_ids=[ren[k]],
                        staged_media_path=str(staged),
                        content_type="video/mp4",
                        download_sha256=ui.sha256_file(staged),
                        download_facts={"width": 1920, "height": 1080, "duration_ms": 15000},
                        download_option_code="1080p_credits",
                    )
                drv._save_attempt_meta(aids[k], meta)
                return meta

            def make_req(k: str) -> UiQueryRequest:
                return UiQueryRequest(
                    attempt_id=aids[k],
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                    task_id=exp[k],
                    output_dir=drv._media_root / aids[k] / "raw",
                    meta={},
                    prompt=prompts[k],
                )

            details_closed = {k: make_detail(assets[k], short_titles[k], prompts[k], with_menu=False) for k in ("a", "b", "c")}
            details_menu = {k: make_detail(assets[k], short_titles[k], prompts[k], with_menu=True) for k in ("a", "b", "c")}

            def run_query(k: str, grid_snap: dict, *, custom_details: dict | None = None) -> tuple[UiTaskResult, list[list[int]], list[dict]]:
                state = {"page": grid_snap}
                clicked_boxes: list[list[int]] = []
                clicked_ctrls: list[dict] = []
                closed_map = custom_details if custom_details is not None else details_closed
                bbox_to_k = {tuple(ren_cards[key]["bbox"]): key for key in ("a", "b", "c")}

                def fake_click_bbox(bbox: list[int], *, not_submitted: bool) -> None:
                    clicked_boxes.append(list(bbox))
                    hit = bbox_to_k.get(tuple(bbox))
                    if hit is not None:
                        state["page"] = closed_map[hit]
                    elif "__extra__" in closed_map:
                        state["page"] = closed_map["__extra__"]

                def fake_click_ctrl(ctrl: dict, *, not_submitted: bool) -> None:
                    clicked_ctrls.append(dict(ctrl))
                    name = ctrl.get("name", "")
                    if name == "返回按钮，用于前往上一页":
                        state["page"] = grid_snap
                    elif name == "下载媒体内容":
                        ed = str(ctrl.get("verified_editor", ""))
                        for key in ("a", "b", "c"):
                            if assets[key] in ed:
                                state["page"] = details_menu[key]
                                break
                    elif "1080p" in name:
                        ed = str(ctrl.get("verified_editor", ""))
                        for key in ("a", "b", "c"):
                            if assets[key] in ed:
                                _write_mp4(drv._browser_downloads_dir / f"sw_{tag}_{key}.mp4", 15, height=1080)
                                break

                with (
                    mock.patch.object(drv, "_navigate_to_channel", side_effect=lambda *a, **kw: state["page"]),
                    mock.patch.object(drv, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: state["page"]),
                    mock.patch.object(drv, "_move_mouse"),
                    mock.patch.object(drv, "_click_bbox", side_effect=fake_click_bbox),
                    mock.patch.object(drv, "_click_control", side_effect=fake_click_ctrl),
                    mock.patch.object(drv, "_return_from_asset_detail_to_project_grid", return_value=grid_snap),
                    mock.patch.object(drv, "_read_balance_from_account_panel", return_value=(24075, grid_snap)),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = drv.query(make_req(k))
                return res, clicked_boxes, clicked_ctrls

            def seed_old_project_noise() -> None:
                # 1) 旧项目已验证失败（POLICY_BLOCKED）
                fail_exp = ui._video_tile_id(f"Old failed shot {tag}")
                drv._save_attempt_meta(
                    f"att-old-fail-{tag}",
                    {
                        "attempt_id": f"att-old-fail-{tag}",
                        "channel": "flow_video",
                        "project_id": proj,
                        "submitted": True,
                        "task_id": fail_exp,
                        "expected_tile_id": fail_exp,
                        "is_grid_tile": True,
                        "output_count": 1,
                        "clicked_at_ns": 1_700_000_000_100_000_000,
                        "pre_click_card_ids": [],
                        "pre_click_cards_observed": True,
                        "staged_media_path": None,
                        "verified_failure": {
                            "attempt_id": f"att-old-fail-{tag}",
                            "project_id": proj,
                            "card_id": fail_exp,
                            "code": "POLICY_BLOCKED",
                            "expected_tile_id": fail_exp,
                            "prompt_sha256": hashlib.sha256(f"Old failed shot {tag}".encode()).hexdigest(),
                            "verified_via": "reuse_prompt",
                            "verified_at_ns": 1_700_000_000_200_000_000,
                        },
                    },
                )
                # 2) 旧项目提交页报错（submit_page_failure_code）
                drv._save_attempt_meta(
                    f"att-old-pagefail-{tag}",
                    {
                        "attempt_id": f"att-old-pagefail-{tag}",
                        "channel": "flow_video",
                        "project_id": proj,
                        "submitted": True,
                        "task_id": None,
                        "is_grid_tile": True,
                        "output_count": 1,
                        "clicked_at_ns": 1_700_000_000_300_000_000,
                        "staged_media_path": None,
                        "submit_page_failure_code": "PROVIDER_REJECTED",
                    },
                )
                # 3) 旧项目已取消记录
                drv._save_attempt_meta(
                    f"att-old-cancel-{tag}",
                    {
                        "attempt_id": f"att-old-cancel-{tag}",
                        "channel": "flow_video",
                        "project_id": proj,
                        "submitted": True,
                        "task_id": None,
                        "clicked_at_ns": 1_700_000_000_400_000_000,
                        "staged_media_path": None,
                        "cancelled": True,
                    },
                )
                # 4) 老无 project_id 已完成历史记录 + 同项目缺少 clicked_at_ns 的旧完成记录 + 音乐记录 + 他项目未结案记录
                drv._save_attempt_meta(
                    f"att-legacy-noproj-{tag}",
                    {
                        "attempt_id": f"att-legacy-noproj-{tag}",
                        "channel": "flow_video",
                        "project_id": None,
                        "submitted": True,
                        "staged_media_path": "/legacy/old_done.mp4",
                        "verified_asset_id": f"legacy-asset-{tag}",
                    },
                )
                drv._save_attempt_meta(
                    f"att-old-notime-{tag}",
                    {
                        "attempt_id": f"att-old-notime-{tag}",
                        "channel": "flow_video",
                        "project_id": proj,
                        "submitted": True,
                        "staged_media_path": "/legacy/old_proj_done.mp4",
                        "verified_asset_id": f"old-proj-asset-{tag}",
                    },
                )
                drv._save_attempt_meta(
                    f"att-music-{tag}",
                    {
                        "attempt_id": f"att-music-{tag}",
                        "channel": "flow_music",
                        "submitted": True,
                        "staged_media_path": None,
                    },
                )
                drv._save_attempt_meta(
                    f"att-other-proj-{tag}",
                    {
                        "attempt_id": f"att-other-proj-{tag}",
                        "channel": "flow_video",
                        "project_id": f"other-proj-{tag}",
                        "submitted": True,
                        "staged_media_path": None,
                    },
                )

            return {
                "drv": drv, "proj": proj, "old_id": old_id, "old_card": old_card,
                "prompts": prompts, "short_titles": short_titles, "exp": exp, "ren": ren,
                "assets": assets, "aids": aids, "gen_cards": gen_cards, "ren_cards": ren_cards,
                "details_closed": details_closed, "make_detail": make_detail, "make_grid": make_grid,
                "save_shot": save_shot, "run_query": run_query, "seed_old_project_noise": seed_old_project_noise,
            }

        T1, T2, T3 = 1_700_000_001_000_000_000, 1_700_000_002_000_000_000, 1_700_000_003_000_000_000

        # 1) A 已收，B 改名而 C 尚未入库/未落盘 meta 或正在生成 EC：B 消去 RA 直接 1 次点击收 RB；随后 C 改名 RC 亦 1 次点击收 RC
        for c_state in ("c_not_persisted_yet", "c_generating_ec"):
            with self.subTest(case=f"a_landed_b_first_{c_state}"):
                e = build_sw_env(f"a1_{c_state}")
                e["seed_old_project_noise"]()
                e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=True)
                e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=False)
                if c_state == "c_generating_ec":
                    e["save_shot"]("c", before_ids=[e["exp"]["b"], e["ren"]["a"], e["old_id"]], clicked_at_ns=T3, landed=False)
                    grid_b = e["make_grid"]([e["gen_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]])
                else:
                    grid_b = e["make_grid"]([e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]])
                rb, boxes_b, _ = e["run_query"]("b", grid_b)
                self.assertEqual((rb.state, rb.task_id, rb.download_option), ("succeeded", e["exp"]["b"], "1080p_credits"))
                self.assertEqual(boxes_b, [e["ren_cards"]["b"]["bbox"]])
                if c_state == "c_generating_ec":
                    grid_c = e["make_grid"]([e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]])
                    rc, boxes_c, _ = e["run_query"]("c", grid_c)
                    self.assertEqual((rc.state, rc.task_id, rc.download_option), ("succeeded", e["exp"]["c"], "1080p_credits"))
                    self.assertEqual(boxes_c, [e["ren_cards"]["c"]["bbox"]])

        # 2) A 已收，C 先改名 RC（B 仍在生成 EB）-> C 先收完 -> B 再改名 RB -> B 消去 RA+RC 收 RB
        with self.subTest(case="a_landed_c_renames_before_b"):
            e = build_sw_env("a2_c_first")
            e["seed_old_project_noise"]()
            e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=True)
            e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=False)
            e["save_shot"]("c", before_ids=[e["exp"]["b"], e["ren"]["a"], e["old_id"]], clicked_at_ns=T3, landed=False)
            rc, boxes_c, _ = e["run_query"]("c", e["make_grid"]([e["ren_cards"]["c"], e["gen_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]))
            self.assertEqual((rc.state, rc.task_id), ("succeeded", e["exp"]["c"]))
            self.assertEqual(boxes_c, [e["ren_cards"]["c"]["bbox"]])
            rb, boxes_b, _ = e["run_query"]("b", e["make_grid"]([e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]))
            self.assertEqual((rb.state, rb.task_id), ("succeeded", e["exp"]["b"]))
            self.assertEqual(boxes_b, [e["ren_cards"]["b"]["bbox"]])

        # 3) A 已收，B 和 C 同时改名 [RC, RB, RA, old]：先收 B 后收 C 与先收 C 后收 B 均成功（含旧项目噪声）
        for order in (("b", "c"), ("c", "b")):
            with self.subTest(case=f"a_landed_bc_both_renamed_order_{''.join(order)}"):
                e = build_sw_env(f"a3_{''.join(order)}")
                e["seed_old_project_noise"]()
                e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=True)
                e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=False)
                e["save_shot"]("c", before_ids=[e["exp"]["b"], e["ren"]["a"], e["old_id"]], clicked_at_ns=T3, landed=False)
                grid_all = e["make_grid"]([e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]])
                r1, boxes1, _ = e["run_query"](order[0], grid_all)
                self.assertEqual((r1.state, r1.task_id, r1.download_option), ("succeeded", e["exp"][order[0]], "1080p_credits"))
                if order[0] == "c":
                    self.assertEqual(boxes1, [e["ren_cards"]["c"]["bbox"]])
                else:
                    self.assertEqual(boxes1, [e["ren_cards"]["c"]["bbox"], e["ren_cards"]["b"]["bbox"]])
                r2, boxes2, _ = e["run_query"](order[1], grid_all)
                self.assertEqual((r2.state, r2.task_id, r2.download_option), ("succeeded", e["exp"][order[1]], "1080p_credits"))
                self.assertEqual(boxes2, [e["ren_cards"][order[1]]["bbox"]])

        # 4) B 先入库再发 C（C.before=[RB, EA, old]）：分别改名与 A/C 同时改名（先收 A 或先收 C）均成功
        with self.subTest(case="b_landed_a_renames_while_c_generating"):
            e = build_sw_env("b1_sep")
            e["seed_old_project_noise"]()
            e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=False)
            e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=True)
            e["save_shot"]("c", before_ids=[e["ren"]["b"], e["exp"]["a"], e["old_id"]], clicked_at_ns=T3, landed=False)
            ra, boxes_a, _ = e["run_query"]("a", e["make_grid"]([e["gen_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]))
            self.assertEqual((ra.state, ra.task_id), ("succeeded", e["exp"]["a"]))
            self.assertEqual(boxes_a, [e["ren_cards"]["a"]["bbox"]])
            rc, boxes_c, _ = e["run_query"]("c", e["make_grid"]([e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]))
            self.assertEqual((rc.state, rc.task_id), ("succeeded", e["exp"]["c"]))
            self.assertEqual(boxes_c, [e["ren_cards"]["c"]["bbox"]])

        for order in (("a", "c"), ("c", "a")):
            with self.subTest(case=f"b_landed_ac_both_renamed_order_{''.join(order)}"):
                e = build_sw_env(f"b2_{''.join(order)}")
                e["seed_old_project_noise"]()
                e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=False)
                e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=True)
                e["save_shot"]("c", before_ids=[e["ren"]["b"], e["exp"]["a"], e["old_id"]], clicked_at_ns=T3, landed=False)
                grid_all = e["make_grid"]([e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]])
                r1, boxes1, _ = e["run_query"](order[0], grid_all)
                self.assertEqual((r1.state, r1.task_id, r1.download_option), ("succeeded", e["exp"][order[0]], "1080p_credits"))
                if order[0] == "c":
                    self.assertEqual(boxes1, [e["ren_cards"]["c"]["bbox"]])
                else:
                    self.assertEqual(boxes1, [e["ren_cards"]["c"]["bbox"], e["ren_cards"]["a"]["bbox"]])
                r2, boxes2, _ = e["run_query"](order[1], grid_all)
                self.assertEqual((r2.state, r2.task_id, r2.download_option), ("succeeded", e["exp"][order[1]], "1080p_credits"))
                self.assertEqual(boxes2, [e["ren_cards"][order[1]]["bbox"]])

        # 5) A+B 同时改名且两者都先收完再发 C（C.before=[RB, RA, old]）维持成功
        with self.subTest(case="ab_both_landed_before_c"):
            e = build_sw_env("ab_done_c")
            e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=True)
            e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=True)
            e["save_shot"]("c", before_ids=[e["ren"]["b"], e["ren"]["a"], e["old_id"]], clicked_at_ns=T3, landed=False)
            rc, boxes_c, _ = e["run_query"]("c", e["make_grid"]([e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]))
            self.assertEqual((rc.state, rc.task_id), ("succeeded", e["exp"]["c"]))
            self.assertEqual(boxes_c, [e["ren_cards"]["c"]["bbox"]])

        # 6) 严格保守反例：证据不足/伪造落盘/多产出/跨项目/夹入陌生第4张/并发未绑定/未结案无 project_id -> 全部 0 点击返回 unknown
        zero_click_negatives = (
            "a_missing_staged_file",
            "a_tampered_sha256",
            "a_bad_duration_facts",
            "a_output_count_2",
            "a_wrong_project",
            "fourth_foreign_card_after_a_landed",
            "third_foreign_card_with_single_b",
            "unresolved_legacy_no_project",
            "suspicious_concurrent_unbound",
        )
        for neg in zero_click_negatives:
            with self.subTest(sw_zero_click_negative=neg):
                e = build_sw_env(f"neg_{neg}")
                d = e["drv"]
                meta_a = e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=True)
                e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=False)
                grid_cards = [e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]
                target_k = "b"
                if neg == "a_missing_staged_file":
                    pathlib.Path(meta_a["staged_media_path"]).unlink()
                elif neg == "a_tampered_sha256":
                    pathlib.Path(meta_a["staged_media_path"]).write_bytes(b"tampered-mp4-bytes")
                elif neg == "a_bad_duration_facts":
                    meta_a["download_facts"] = {"width": 1920, "height": 1080, "duration_ms": 8000}
                    d._save_attempt_meta(meta_a["attempt_id"], meta_a)
                elif neg == "a_output_count_2":
                    meta_a["output_count"] = 2
                    d._save_attempt_meta(meta_a["attempt_id"], meta_a)
                elif neg == "a_wrong_project":
                    meta_a["project_id"] = "completely-other-proj"
                    d._save_attempt_meta(meta_a["attempt_id"], meta_a)
                elif neg == "fourth_foreign_card_after_a_landed":
                    e["save_shot"]("c", before_ids=[e["exp"]["b"], e["ren"]["a"], e["old_id"]], clicked_at_ns=T3, landed=False)
                    foreign_card = {
                        "card_id": ui._video_tile_id(f"Stranger clip {neg}"),
                        "name": f"Stranger clip {neg}", "is_grid_tile": True, "video_thumbnail": True,
                        "bbox": [360, 20, 300, 180], "texts": [f"Stranger clip {neg}"], "control_indices": [],
                    }
                    grid_cards = [foreign_card, e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]
                elif neg == "third_foreign_card_with_single_b":
                    foreign_card = {
                        "card_id": ui._video_tile_id(f"Stranger clip {neg}"),
                        "name": f"Stranger clip {neg}", "is_grid_tile": True, "video_thumbnail": True,
                        "bbox": [360, 20, 300, 180], "texts": [f"Stranger clip {neg}"], "control_indices": [],
                    }
                    grid_cards = [foreign_card, e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]]
                elif neg == "unresolved_legacy_no_project":
                    d._save_attempt_meta(
                        f"att-unres-noproj-{neg}",
                        {
                            "attempt_id": f"att-unres-noproj-{neg}",
                            "channel": "flow_video",
                            "project_id": None,
                            "submitted": True,
                            "staged_media_path": None,
                        },
                    )
                elif neg == "suspicious_concurrent_unbound":
                    d._save_attempt_meta(
                        f"att-unbound-{neg}",
                        {
                            "attempt_id": f"att-unbound-{neg}",
                            "channel": "flow_video",
                            "project_id": e["proj"],
                            "submitted": True,
                            "task_id": None,
                            "expected_tile_id": ui._video_tile_id("Unbound concurrent shot"),
                            "is_grid_tile": True,
                            "output_count": 1,
                            "clicked_at_ns": T3,
                            "pre_click_card_ids": [e["ren"]["a"], e["old_id"]],
                            "pre_click_cards_observed": True,
                            "staged_media_path": None,
                        },
                    )
                res_neg, boxes_neg, ctrls_neg = e["run_query"](target_k, e["make_grid"](grid_cards))
                self.assertEqual(res_neg.state, "unknown")
                self.assertEqual(boxes_neg, [])
                self.assertEqual(ctrls_neg, [])

        # 7) A 入库后 B 落入错片详情（错误 prompt 或资产 ID 与 A 冲突）：0 下载，绝不误认他片或写入 verified_asset_id
        for detail_neg in ("wrong_prompt", "claimed_asset_collision"):
            with self.subTest(sw_detail_negative=detail_neg):
                e = build_sw_env(f"dneg_{detail_neg}")
                e["save_shot"]("a", before_ids=[e["old_id"]], clicked_at_ns=T1, landed=True)
                e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"]], clicked_at_ns=T2, landed=False)
                grid_ba = e["make_grid"]([e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]])
                if detail_neg == "wrong_prompt":
                    bad_detail = e["make_detail"](e["assets"]["b"], e["short_titles"]["b"], "Completely unrelated prompt", with_menu=False)
                else:
                    bad_detail = e["make_detail"](e["assets"]["a"], e["short_titles"]["b"], e["prompts"]["b"], with_menu=False)
                res_dn, _, ctrls_dn = e["run_query"]("b", grid_ba, custom_details={**e["details_closed"], "b": bad_detail})
                self.assertEqual(res_dn.state, "unknown")
                self.assertEqual(ctrls_dn, [])
                self.assertIsNone(e["drv"]._load_attempt_meta(e["aids"]["b"]).get("verified_asset_id"))

        # 8) 性能回归：同项目存在真实已入库旧视频（verified_tile_id == expected_tile_id，位于每次 pre_click_card_ids 中）
        # 及已滚出可见网格的旧改名视频时，B/C 查询不得对无关旧 MP4 执行 sha256_file，同时仍对真正参与消元的见证 MP4 验摘要。
        with self.subTest(case="skip_hashing_unrelated_old_landed_mp4"):
            e = build_sw_env("perf_hash")
            d = e["drv"]
            # 真实旧视频 1：verified_tile_id == expected_tile_id == old_id，存在于每次 pre_click_card_ids 中
            old_aid = "att-old-unrenamed-perf"
            old_raw = d._media_root / old_aid / "raw"
            old_raw.mkdir(parents=True, exist_ok=True)
            old_mp4 = old_raw / f"receipt_{old_aid}.mp4"
            _write_mp4(old_mp4, 15, height=1080)
            d._save_attempt_meta(
                old_aid,
                {
                    "attempt_id": old_aid,
                    "channel": "flow_video",
                    "project_id": e["proj"],
                    "submitted": True,
                    "task_id": e["old_id"],
                    "expected_tile_id": e["old_id"],
                    "verified_tile_id": e["old_id"],
                    "verified_asset_id": "asset-old-unrenamed-perf",
                    "downloaded_tile_ids": [e["old_id"]],
                    "is_grid_tile": True,
                    "output_count": 1,
                    "duration_seconds": 15,
                    "pre_click_card_ids": [],
                    "pre_click_cards_observed": True,
                    "clicked_at_ns": T1 - 2_000_000_000,
                    "staged_media_path": str(old_mp4),
                    "content_type": "video/mp4",
                    "download_sha256": ui.sha256_file(old_mp4),
                    "download_facts": {"width": 1920, "height": 1080, "duration_ms": 15000},
                },
            )
            # 真实旧视频 2：更早改名且已滚出当前可见网格（不在 b2 也不在 live_grid）
            off_aid = "att-old-offgrid-perf"
            off_exp = ui._video_tile_id("Very old prologue prompt offgrid")
            off_ren = ui._video_tile_id("Very old prologue short")
            off_raw = d._media_root / off_aid / "raw"
            off_raw.mkdir(parents=True, exist_ok=True)
            off_mp4 = off_raw / f"receipt_{off_aid}.mp4"
            _write_mp4(off_mp4, 15, height=1080)
            d._save_attempt_meta(
                off_aid,
                {
                    "attempt_id": off_aid,
                    "channel": "flow_video",
                    "project_id": e["proj"],
                    "submitted": True,
                    "task_id": off_exp,
                    "expected_tile_id": off_exp,
                    "verified_tile_id": off_ren,
                    "verified_asset_id": "asset-old-offgrid-perf",
                    "downloaded_tile_ids": [off_ren],
                    "is_grid_tile": True,
                    "output_count": 1,
                    "duration_seconds": 15,
                    "pre_click_card_ids": [],
                    "pre_click_cards_observed": True,
                    "clicked_at_ns": T1 - 1_000_000_000,
                    "staged_media_path": str(off_mp4),
                    "content_type": "video/mp4",
                    "download_sha256": ui.sha256_file(off_mp4),
                    "download_facts": {"width": 1920, "height": 1080, "duration_ms": 15000},
                },
            )
            meta_a = e["save_shot"]("a", before_ids=[e["old_id"], off_exp], clicked_at_ns=T1, landed=True)
            e["save_shot"]("b", before_ids=[e["exp"]["a"], e["old_id"], off_exp], clicked_at_ns=T2, landed=False)
            e["save_shot"]("c", before_ids=[e["exp"]["b"], e["ren"]["a"], e["old_id"], off_exp], clicked_at_ns=T3, landed=False)
            grid_all = e["make_grid"]([e["ren_cards"]["c"], e["ren_cards"]["b"], e["ren_cards"]["a"], e["old_card"]])

            hashed_paths: list[str] = []
            orig_sha256_file = ui.sha256_file

            def spy_sha256_file(path: pathlib.Path) -> str:
                hashed_paths.append(str(path))
                return orig_sha256_file(path)

            with mock.patch.object(ui, "sha256_file", side_effect=spy_sha256_file):
                rb, _, _ = e["run_query"]("b", grid_all)
                rc, _, _ = e["run_query"]("c", grid_all)
            self.assertEqual((rb.state, rb.task_id), ("succeeded", e["exp"]["b"]))
            self.assertEqual((rc.state, rc.task_id), ("succeeded", e["exp"]["c"]))
            # 无关旧视频（old_mp4 与已滚出网格的 off_mp4）绝不得触发 sha256_file
            self.assertNotIn(str(old_mp4), hashed_paths)
            self.assertNotIn(str(off_mp4), hashed_paths)
            # 真正参与消元的 A 与 B 见证文件均必须经过真实 sha256_file 校验
            self.assertIn(meta_a["staged_media_path"], hashed_paths)
            self.assertIn(d._load_attempt_meta(e["aids"]["b"])["staged_media_path"], hashed_paths)

    def test_bound_card_failure_persistence_three_entries_title_progress_guard_and_sliding_window(self) -> None:
        """实测 P1 返修回归：submit/query/cancel 三入口持久化确证失败（含无余额读数）、标题/进度反例不误判不落盘、真实 query(X) 落盘后 X 滑出网格不阻断新三镜改名收片。"""
        from scripts.flow_browser_contract import UiCancelRequest

        drv = ui.OfficialFlowUiDriver(
            state_dir=self.root / "bcf-state",
            media_root=self.root / "bcf-media",
            home_override=str(self.root / "bcf-home"),
            download_timeout_s=0.35,
            hd_reload_wait_s=180.0,
            hd_fallback_wait_s=300.0,
        )
        drv._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
        proj = "proj-bcf-live"
        proj_url = f"https://flow.google.com/project/{proj}"

        # 1) 三入口真实调用（submit / query / cancel）在读不到余额（obs_after=None）时均持久化确证失败码 POLICY_BLOCKED
        # 1a) submit 入口（无余额读数亦持久化确证失败码 POLICY_BLOCKED）
        p_sub = "Submit blocked video prompt for persistence check"
        e_sub = ui._video_tile_id(p_sub)
        gen_btn_sub = {
            "index": 0, "role": "button", "name": "Generate 60 credits",
            "states": ["enabled", "sensitive"],
        }
        prompt_entry_sub = {
            "index": 1, "role": "entry", "name": "请描述视频内容", "text": p_sub,
            "states": ["enabled", "editable", "sensitive"],
        }
        pre_snap = {
            "address_url": proj_url,
            "has_document": True,
            "doc_busy": False,
            "texts": ["Model: Omni 1.2 Flash", "15s", "Balance: 24195"],
            "controls": [gen_btn_sub, prompt_entry_sub],
            "cards": [],
        }
        post_fail_snap = {
            "address_url": proj_url,
            "has_document": True,
            "doc_busy": False,
            "texts": [],
            "controls": [gen_btn_sub, prompt_entry_sub],
            "cards": [
                {
                    "card_id": e_sub,
                    "name": p_sub,
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "bbox": [40, 20, 300, 180],
                    "texts": ["失败", "违反政策"],
                    "control_indices": [],
                }
            ],
        }
        sub_req = UiSubmitRequest(
            attempt_id="att-bcf-submit",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            prompt=p_sub,
            parameters={"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
            output_count=1,
            max_credits=60,
            quote_id="q-bcf-submit",
            image_paths=(),
            output_dir=drv._media_root / "att-bcf-submit" / "raw",
        )
        with (
            mock.patch.object(drv, "_navigate_to_channel", return_value=pre_snap),
            mock.patch.object(drv, "_ensure_settings_and_apply_parameters", return_value=(pre_snap, "Omni 1.2 Flash", False)),
            mock.patch.object(drv, "_enter_prompt", return_value=pre_snap),
            mock.patch.object(drv, "_read_balance_from_account_panel", return_value=(None, post_fail_snap)),
            mock.patch.object(drv, "_click_control"),
            mock.patch.object(drv, "_snapshot", return_value=post_fail_snap),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_sub = drv.submit(sub_req)
        self.assertEqual((r_sub.state, r_sub.code, r_sub.task_id, r_sub.observed_balance_after), ("failed", "POLICY_BLOCKED", e_sub, None))
        saved_sub = drv._load_attempt_meta("att-bcf-submit")
        self.assertEqual(saved_sub["bound_card_failure"]["code"], "POLICY_BLOCKED")
        self.assertEqual(saved_sub["bound_card_failure"]["source"], "submit")
        self.assertTrue(drv._is_confirmed_terminal_non_delivery(saved_sub))

        # 1b) query 入口（真实 drv.query(X)，无余额，显式 ['失败','违反政策'] 无标题）
        p_x = "Shot X bound policy blocked prompt"
        e_x = ui._video_tile_id(p_x)
        T0 = 1_700_000_000_500_000_000
        drv._save_attempt_meta(
            "att-bcf-query-x",
            {
                "attempt_id": "att-bcf-query-x",
                "channel": "flow_video",
                "project_id": proj,
                "submitted": True,
                "task_id": e_x,
                "expected_tile_id": e_x,
                "is_grid_tile": True,
                "output_count": 1,
                "duration_seconds": 15,
                "pre_click_card_ids": [],
                "pre_click_cards_observed": True,
                "clicked_at_ns": T0,
                "staged_media_path": None,
            },
        )
        snap_q_fail = {
            "address_url": proj_url,
            "has_document": True,
            "doc_busy": False,
            "texts": [],
            "controls": [],
            "cards": [
                {
                    "card_id": e_x,
                    "name": p_x,
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "bbox": [40, 20, 300, 180],
                    "texts": ["失败", "违反政策"],
                    "control_indices": [],
                }
            ],
        }
        req_x = UiQueryRequest(
            attempt_id="att-bcf-query-x",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "outputCount": 1},
            task_id=e_x,
            output_dir=drv._media_root / "att-bcf-query-x" / "raw",
            meta={},
            prompt=p_x,
        )
        with (
            mock.patch.object(drv, "_navigate_to_channel", return_value=snap_q_fail),
            mock.patch.object(drv, "_read_balance_from_account_panel", return_value=(None, snap_q_fail)),
        ):
            r_x = drv.query(req_x)
        self.assertEqual((r_x.state, r_x.code, r_x.task_id, r_x.observed_balance_after), ("failed", "POLICY_BLOCKED", e_x, None))
        saved_x = drv._load_attempt_meta("att-bcf-query-x")
        self.assertEqual(saved_x["bound_card_failure"]["code"], "POLICY_BLOCKED")
        self.assertEqual(saved_x["bound_card_failure"]["source"], "query")
        self.assertTrue(drv._is_confirmed_terminal_non_delivery(saved_x))

        # 1c) cancel 入口（读不到余额亦持久化确证失败码；他项目页面绝不误写）
        p_can = "Shot cancel bound policy blocked prompt"
        e_can = ui._video_tile_id(p_can)
        drv._save_attempt_meta(
            "att-bcf-cancel",
            {
                "attempt_id": "att-bcf-cancel",
                "channel": "flow_video",
                "project_id": proj,
                "submitted": True,
                "task_id": e_can,
                "expected_tile_id": e_can,
                "is_grid_tile": True,
                "output_count": 1,
                "duration_seconds": 15,
                "pre_click_card_ids": [],
                "pre_click_cards_observed": True,
                "clicked_at_ns": T0 + 100,
                "staged_media_path": None,
            },
        )
        snap_c_wrong_proj = {
            "address_url": "https://flow.google.com/project/other-unrelated-proj",
            "has_document": True,
            "doc_busy": False,
            "texts": [],
            "controls": [],
            "cards": [
                {
                    "card_id": e_can,
                    "name": p_can,
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "bbox": [40, 20, 300, 180],
                    "texts": ["失败", "违反政策"],
                    "control_indices": [],
                }
            ],
        }
        req_can = UiCancelRequest(
            attempt_id="att-bcf-cancel",
            channel="flow_video",
            unit="flow_video_credits",
            task_id=e_can,
            meta={},
        )
        with (
            mock.patch.object(drv, "_navigate_to_channel", return_value=snap_c_wrong_proj),
            mock.patch.object(drv, "_read_balance_from_account_panel", return_value=(None, snap_c_wrong_proj)),
        ):
            drv.cancel(req_can)
        self.assertNotIn("bound_card_failure", drv._load_attempt_meta("att-bcf-cancel"))

        snap_c_fail = {**snap_c_wrong_proj, "address_url": proj_url}
        with (
            mock.patch.object(drv, "_navigate_to_channel", return_value=snap_c_fail),
            mock.patch.object(drv, "_read_balance_from_account_panel", return_value=(None, snap_c_fail)),
        ):
            r_can = drv.cancel(req_can)
        self.assertEqual((r_can.state, r_can.code, r_can.task_id, r_can.observed_balance_after), ("failed", "POLICY_BLOCKED", e_can, None))
        saved_can = drv._load_attempt_meta("att-bcf-cancel")
        self.assertEqual(saved_can["bound_card_failure"]["code"], "POLICY_BLOCKED")
        self.assertEqual(saved_can["bound_card_failure"]["source"], "cancel")
        self.assertTrue(drv._is_confirmed_terminal_non_delivery(saved_can))

        # 2) 标题与进度反例：卡名/prompt 为“违反政策”时，生成中/百分比/空白/预览加载失败/冲突信号均不得误判为确证失败且不写终态
        p_tricky = "违反政策"
        e_tricky = ui._video_tile_id(p_tricky)
        tricky_cases = (
            ("title_policy_generating", ["违反政策", "生成中"], "submitted", "generating_bound"),
            ("title_policy_percent", ["违反政策", "42%"], "submitted", "generating_bound"),
            ("title_policy_blank", ["违反政策"], "unknown", None),
            ("title_policy_preview_load_err", ["违反政策", "视频加载失败。"], "unknown", None),
            ("title_policy_conflict_progress_and_fail", ["违反政策", "生成中", "失败"], "unknown", None),
        )
        for cname, texts_list, want_state, want_stage in tricky_cases:
            with self.subTest(title_progress_guard=cname):
                tdrv = ui.OfficialFlowUiDriver(
                    state_dir=self.root / f"tricky-{cname}-s",
                    media_root=self.root / f"tricky-{cname}-m",
                    home_override=str(self.root / f"tricky-{cname}-h"),
                )
                aid_t = f"att-tricky-{cname}"
                tdrv._save_attempt_meta(
                    aid_t,
                    {
                        "attempt_id": aid_t,
                        "channel": "flow_video",
                        "project_id": proj,
                        "submitted": True,
                        "task_id": e_tricky,
                        "expected_tile_id": e_tricky,
                        "is_grid_tile": True,
                        "output_count": 1,
                        "duration_seconds": 15,
                        "pre_click_card_ids": [],
                        "pre_click_cards_observed": True,
                        "clicked_at_ns": T0,
                        "staged_media_path": None,
                    },
                )
                snap_t = {
                    "address_url": proj_url,
                    "has_document": True,
                    "doc_busy": False,
                    "texts": [],
                    "controls": [],
                    "cards": [
                        {
                            "card_id": e_tricky,
                            "name": p_tricky,
                            "is_grid_tile": True,
                            "video_thumbnail": False,
                            "bbox": [40, 20, 300, 180],
                            "texts": texts_list,
                            "control_indices": [],
                        }
                    ],
                }
                req_t = UiQueryRequest(
                    attempt_id=aid_t,
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=e_tricky,
                    output_dir=tdrv._media_root / aid_t / "raw",
                    meta={},
                    prompt=p_tricky,
                )
                with (
                    mock.patch.object(tdrv, "_navigate_to_channel", return_value=snap_t),
                    mock.patch.object(tdrv, "_read_balance_from_account_panel", return_value=(None, snap_t)),
                ):
                    rt = tdrv.query(req_t)
                self.assertEqual((rt.state, rt.code, rt.flow_video_stage), (want_state, None, want_stage))
                saved_t = tdrv._load_attempt_meta(aid_t)
                self.assertNotIn("bound_card_failure", saved_t)
                self.assertFalse(tdrv._is_confirmed_terminal_non_delivery(saved_t))

        # 3) 读取规则严格边界：已有 staged_media_path/verified_asset_id、弱失败码/unknown/timeout、身份不符一律拒收
        valid_rec = dict(saved_x)
        self.assertIsNotNone(ui.OfficialFlowUiDriver._load_confirmed_bound_card_failure(valid_rec))
        bad_read_variants = (
            ("has_staged_media", {**valid_rec, "staged_media_path": "/tmp/some.mp4"}),
            ("has_verified_asset", {**valid_rec, "verified_asset_id": "asset-already-claimed"}),
            ("not_submitted", {**valid_rec, "submitted": False}),
            ("code_unknown", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "code": "UNKNOWN"}}),
            ("code_timeout", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "code": "TIMEOUT"}}),
            ("code_media_unavailable", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "code": "MEDIA_UNAVAILABLE"}}),
            ("code_cancel_unsafe", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "code": "CANCEL_UNSAFE"}}),
            ("bad_verified_via", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "verified_via": "manual"}}),
            ("bad_source", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "source": "manual"}}),
            ("mismatch_attempt", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "attempt_id": "other-att"}}),
            ("mismatch_task", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "task_id": "tile-0000000000000000-1", "card_id": "tile-0000000000000000-1"}}),
            ("mismatch_project", {**valid_rec, "bound_card_failure": {**valid_rec["bound_card_failure"], "project_id": "other-proj"}}),
        )
        for vname, rec_v in bad_read_variants:
            with self.subTest(bcf_read_reject=vname):
                self.assertIsNone(ui.OfficialFlowUiDriver._load_confirmed_bound_card_failure(rec_v))
                self.assertFalse(ui.OfficialFlowUiDriver._is_confirmed_terminal_non_delivery(rec_v))

        # 4) 端到端链路：真实 drv.query(X) 落盘失败（不手填任何失败标记）-> X 滑出可见网格 ->
        #    新三镜 A/B/C（A 先收 + B/C 同时改名，以及独立环境中 A/B 同时改名）均顺利收片；
        #    若 X 仅标题含“违反政策”且仍在生成（未落盘失败），则仍保守阻断（0 点击）。
        def run_x_then_three_shots(*, x_is_truly_failed: bool, tag: str) -> tuple[UiTaskResult, UiTaskResult, list[list[int]]]:
            d = ui.OfficialFlowUiDriver(
                state_dir=self.root / f"e2e-{tag}-s",
                media_root=self.root / f"e2e-{tag}-m",
                home_override=str(self.root / f"e2e-{tag}-h"),
                download_timeout_s=0.35,
                hd_reload_wait_s=180.0,
                hd_fallback_wait_s=300.0,
            )
            d._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
            p_local = f"proj-e2e-{tag}"
            url_local = f"https://flow.google.com/project/{p_local}"
            old_title = "Existing opening clip"
            old_id = ui._video_tile_id(old_title)
            old_card = {
                "card_id": old_id, "name": old_title, "is_grid_tile": True, "video_thumbnail": True,
                "bbox": [40, 480, 300, 180], "texts": [old_title], "control_indices": [],
            }
            px = "Shot X blocked real query" if x_is_truly_failed else "违反政策"
            ex = ui._video_tile_id(px)
            d._save_attempt_meta(
                f"att-x-{tag}",
                {
                    "attempt_id": f"att-x-{tag}",
                    "channel": "flow_video",
                    "project_id": p_local,
                    "submitted": True,
                    "task_id": ex,
                    "expected_tile_id": ex,
                    "is_grid_tile": True,
                    "output_count": 1,
                    "duration_seconds": 15,
                    "pre_click_card_ids": [old_id],
                    "pre_click_cards_observed": True,
                    "clicked_at_ns": 1_700_000_000_500_000_000,
                    "staged_media_path": None,
                },
            )
            snap_x_live = {
                "address_url": url_local,
                "has_document": True,
                "doc_busy": False,
                "texts": [],
                "controls": [],
                "cards": [
                    {
                        "card_id": ex,
                        "name": px,
                        "is_grid_tile": True,
                        "video_thumbnail": False,
                        "bbox": [40, 20, 300, 180],
                        "texts": ["失败", "违反政策"] if x_is_truly_failed else ["违反政策", "生成中"],
                        "control_indices": [],
                    },
                    old_card,
                ],
            }
            req_x_live = UiQueryRequest(
                attempt_id=f"att-x-{tag}",
                channel="flow_video",
                unit="flow_video_credits",
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1},
                task_id=ex,
                output_dir=d._media_root / f"att-x-{tag}" / "raw",
                meta={},
                prompt=px,
            )
            with (
                mock.patch.object(d, "_navigate_to_channel", return_value=snap_x_live),
                mock.patch.object(d, "_read_balance_from_account_panel", return_value=(None, snap_x_live)),
            ):
                rx = d.query(req_x_live)
            if x_is_truly_failed:
                self.assertEqual((rx.state, rx.code), ("failed", "POLICY_BLOCKED"))
            else:
                self.assertEqual((rx.state, rx.flow_video_stage), ("submitted", "generating_bound"))

            # X 随后滑出可见网格；新三镜 A（先收）、B、C（同时改名 [RC, RB, RA, old]）
            prompts = {
                "a": f"New shot A after X {tag}: rain taps balcony railing",
                "b": f"New shot B after X {tag}: train glides past lantern",
                "c": f"New shot C after X {tag}: dawn mist rises over river",
            }
            titles = {"a": f"Balcony rain {tag}", "b": f"Lantern train {tag}", "c": f"Dawn river {tag}"}
            exp = {k: ui._video_tile_id(v) for k, v in prompts.items()}
            ren = {k: ui._video_tile_id(v) for k, v in titles.items()}
            assets = {"a": f"asset-e2e-a-{tag}", "b": f"asset-e2e-b-{tag}", "c": f"asset-e2e-c-{tag}"}
            bboxes = {"c": [40, 20, 300, 180], "b": [40, 180, 300, 180], "a": [40, 340, 300, 180]}
            ren_cards = {
                k: {"card_id": ren[k], "name": titles[k], "is_grid_tile": True, "video_thumbnail": True, "bbox": bboxes[k], "texts": [titles[k]], "control_indices": []}
                for k in ("a", "b", "c")
            }
            # A 已落盘
            a_raw = d._media_root / f"att-a-{tag}" / "raw"
            a_raw.mkdir(parents=True, exist_ok=True)
            a_mp4 = a_raw / f"receipt_att-a-{tag}.mp4"
            _write_mp4(a_mp4, 15, height=1080)
            d._save_attempt_meta(
                f"att-a-{tag}",
                {
                    "attempt_id": f"att-a-{tag}", "channel": "flow_video", "project_id": p_local, "submitted": True,
                    "task_id": exp["a"], "expected_tile_id": exp["a"], "verified_tile_id": ren["a"], "verified_asset_id": assets["a"],
                    "downloaded_tile_ids": [ren["a"]], "is_grid_tile": True, "output_count": 1, "duration_seconds": 15,
                    "pre_click_card_ids": [old_id], "pre_click_cards_observed": True, "clicked_at_ns": 1_700_000_001_000_000_000,
                    "staged_media_path": str(a_mp4), "content_type": "video/mp4",
                    "download_sha256": ui.sha256_file(a_mp4), "download_facts": {"width": 1920, "height": 1080, "duration_ms": 15000},
                },
            )
            d._save_attempt_meta(
                f"att-b-{tag}",
                {
                    "attempt_id": f"att-b-{tag}", "channel": "flow_video", "project_id": p_local, "submitted": True,
                    "task_id": exp["b"], "expected_tile_id": exp["b"], "is_grid_tile": True, "output_count": 1, "duration_seconds": 15,
                    "pre_click_card_ids": [exp["a"], old_id], "pre_click_cards_observed": True, "clicked_at_ns": 1_700_000_002_000_000_000,
                    "staged_media_path": None, "observed_balance_before": 24100, "credits_quoted": 60,
                },
            )
            d._save_attempt_meta(
                f"att-c-{tag}",
                {
                    "attempt_id": f"att-c-{tag}", "channel": "flow_video", "project_id": p_local, "submitted": True,
                    "task_id": exp["c"], "expected_tile_id": exp["c"], "is_grid_tile": True, "output_count": 1, "duration_seconds": 15,
                    "pre_click_card_ids": [exp["b"], ren["a"], old_id], "pre_click_cards_observed": True, "clicked_at_ns": 1_700_000_003_000_000_000,
                    "staged_media_path": None, "observed_balance_before": 24040, "credits_quoted": 60,
                },
            )

            back_btn = {"index": 1, "role": "button", "name": "返回按钮，用于前往上一页", "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive"]}
            dl_btn = {"index": 2, "role": "button", "name": "下载媒体内容", "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive"]}
            orig_item = _menu_item("720p 原始尺寸", index=10)
            hd_item = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11)

            def mk_detail(k: str, *, with_menu: bool) -> dict:
                ctrls = [back_btn, {"index": 0, "role": "entry", "name": "可编辑文本", "text": titles[k], "in_grid": False, "in_menu": False, "states": ["enabled", "editable"]}]
                ctrls.extend([orig_item, hd_item] if with_menu else [dl_btn])
                return {
                    "address_url": f"{url_local}/edit/{assets[k]}", "has_document": True, "doc_busy": False,
                    "window_bbox": [0, 0, 1280, 900], "doc_bbox": [0, 80, 1280, 820],
                    "texts": ["24,080 个 Google Flow 点数"], "history_texts": [prompts[k]], "video_duration_seconds": 15,
                    "controls": ctrls, "cards": [],
                }

            grid_abc = {
                "address_url": url_local, "has_document": True, "doc_busy": False,
                "window_bbox": [0, 0, 1280, 900], "doc_bbox": [0, 80, 1280, 820],
                "texts": ["24,080 个 Google Flow 点数"], "controls": [],
                "cards": [ren_cards["c"], ren_cards["b"], ren_cards["a"], old_card],
            }
            details_c = {k: mk_detail(k, with_menu=False) for k in ("b", "c")}
            details_m = {k: mk_detail(k, with_menu=True) for k in ("b", "c")}
            state = {"page": grid_abc}
            clicked_boxes: list[list[int]] = []

            def on_bbox(bbox: list[int], *, not_submitted: bool) -> None:
                clicked_boxes.append(list(bbox))
                state["page"] = details_c["c"] if bbox == bboxes["c"] else details_c["b"]

            def on_ctrl(ctrl: dict, *, not_submitted: bool) -> None:
                nm = ctrl.get("name", "")
                if nm == "返回按钮，用于前往上一页":
                    state["page"] = grid_abc
                elif nm == "下载媒体内容":
                    state["page"] = details_m["c"] if assets["c"] in str(ctrl.get("verified_editor")) else details_m["b"]
                elif "1080p" in nm:
                    key = "c" if assets["c"] in str(ctrl.get("verified_editor")) else "b"
                    _write_mp4(d._browser_downloads_dir / f"e2e_{tag}_{key}.mp4", 15, height=1080)

            with (
                mock.patch.object(d, "_navigate_to_channel", side_effect=lambda *a, **kw: state["page"]),
                mock.patch.object(d, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: state["page"]),
                mock.patch.object(d, "_move_mouse"),
                mock.patch.object(d, "_click_bbox", side_effect=on_bbox),
                mock.patch.object(d, "_click_control", side_effect=on_ctrl),
                mock.patch.object(d, "_return_from_asset_detail_to_project_grid", return_value=grid_abc),
                mock.patch.object(d, "_read_balance_from_account_panel", return_value=(24075, grid_abc)),
                mock.patch.object(ui.time, "sleep"),
            ):
                rb = d.query(
                    UiQueryRequest(
                        attempt_id=f"att-b-{tag}", channel="flow_video", unit="flow_video_credits",
                        model_id="omni-flash-1.2", parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                        task_id=exp["b"], output_dir=d._media_root / f"att-b-{tag}" / "raw", meta={}, prompt=prompts["b"],
                    )
                )
                rc = d.query(
                    UiQueryRequest(
                        attempt_id=f"att-c-{tag}", channel="flow_video", unit="flow_video_credits",
                        model_id="omni-flash-1.2", parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                        task_id=exp["c"], output_dir=d._media_root / f"att-c-{tag}" / "raw", meta={}, prompt=prompts["c"],
                    )
                )
            return rb, rc, clicked_boxes

        rb_ok, rc_ok, boxes_ok = run_x_then_three_shots(x_is_truly_failed=True, tag="real_fail_x")
        self.assertEqual((rb_ok.state, rb_ok.download_option), ("succeeded", "1080p_credits"))
        self.assertEqual((rc_ok.state, rc_ok.download_option), ("succeeded", "1080p_credits"))
        self.assertEqual(len(boxes_ok), 3)  # B 探 C+B (2 clicks)，C 直接点 C (1 click)

        rb_blk, rc_blk, boxes_blk = run_x_then_three_shots(x_is_truly_failed=False, tag="title_only_x")
        self.assertEqual((rb_blk.state, rc_blk.state), ("unknown", "unknown"))
        self.assertEqual(boxes_blk, [])

        # 5) 真实 drv.query(X) 落盘失败 -> X 滑出可见网格 -> 新两镜 A/B 同时改名 [RB, RA, old] 亦顺利收片
        d_ab = ui.OfficialFlowUiDriver(
            state_dir=self.root / "e2e-x-ab-s",
            media_root=self.root / "e2e-x-ab-m",
            home_override=str(self.root / "e2e-x-ab-h"),
            download_timeout_s=0.35,
            hd_reload_wait_s=180.0,
            hd_fallback_wait_s=300.0,
        )
        d_ab._browser_downloads_dir.mkdir(parents=True, exist_ok=True)
        p_ab = "proj-e2e-x-ab"
        url_ab = f"https://flow.google.com/project/{p_ab}"
        old_ab_id = ui._video_tile_id("Prologue before X AB")
        old_ab_card = {
            "card_id": old_ab_id, "name": "Prologue before X AB", "is_grid_tile": True, "video_thumbnail": True,
            "bbox": [40, 420, 300, 180], "texts": ["Prologue before X AB"], "control_indices": [],
        }
        px_ab = "Shot X blocked before AB pair"
        ex_ab = ui._video_tile_id(px_ab)
        d_ab._save_attempt_meta(
            "att-x-ab",
            {
                "attempt_id": "att-x-ab", "channel": "flow_video", "project_id": p_ab, "submitted": True,
                "task_id": ex_ab, "expected_tile_id": ex_ab, "is_grid_tile": True, "output_count": 1,
                "duration_seconds": 15, "pre_click_card_ids": [old_ab_id], "pre_click_cards_observed": True,
                "clicked_at_ns": 1_700_000_000_500_000_000, "staged_media_path": None,
            },
        )
        snap_x_ab = {
            "address_url": url_ab, "has_document": True, "doc_busy": False, "texts": [], "controls": [],
            "cards": [
                {"card_id": ex_ab, "name": px_ab, "is_grid_tile": True, "video_thumbnail": False, "bbox": [40, 20, 300, 180], "texts": ["失败", "违反政策"], "control_indices": []},
                old_ab_card,
            ],
        }
        with (
            mock.patch.object(d_ab, "_navigate_to_channel", return_value=snap_x_ab),
            mock.patch.object(d_ab, "_read_balance_from_account_panel", return_value=(None, snap_x_ab)),
        ):
            rx_ab = d_ab.query(
                UiQueryRequest(
                    attempt_id="att-x-ab", channel="flow_video", unit="flow_video_credits",
                    model_id="omni-flash-1.2", parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=ex_ab, output_dir=d_ab._media_root / "att-x-ab" / "raw", meta={}, prompt=px_ab,
                )
            )
        self.assertEqual((rx_ab.state, rx_ab.code), ("failed", "POLICY_BLOCKED"))
        pa_ab, pb_ab = "Pair shot A after X", "Pair shot B after X"
        ta_ab, tb_ab = "Pair short A", "Pair short B"
        ea_ab, eb_ab = ui._video_tile_id(pa_ab), ui._video_tile_id(pb_ab)
        ra_ab, rb_ab = ui._video_tile_id(ta_ab), ui._video_tile_id(tb_ab)
        ca_ab = {"card_id": ra_ab, "name": ta_ab, "is_grid_tile": True, "video_thumbnail": True, "bbox": [40, 220, 300, 180], "texts": [ta_ab], "control_indices": []}
        cb_ab = {"card_id": rb_ab, "name": tb_ab, "is_grid_tile": True, "video_thumbnail": True, "bbox": [40, 20, 300, 180], "texts": [tb_ab], "control_indices": []}
        d_ab._save_attempt_meta(
            "att-pair-a",
            {
                "attempt_id": "att-pair-a", "channel": "flow_video", "project_id": p_ab, "submitted": True,
                "task_id": ea_ab, "expected_tile_id": ea_ab, "is_grid_tile": True, "output_count": 1, "duration_seconds": 15,
                "pre_click_card_ids": [old_ab_id], "pre_click_cards_observed": True, "clicked_at_ns": 1_700_000_001_000_000_000,
                "staged_media_path": None, "observed_balance_before": 24100, "credits_quoted": 60,
            },
        )
        d_ab._save_attempt_meta(
            "att-pair-b",
            {
                "attempt_id": "att-pair-b", "channel": "flow_video", "project_id": p_ab, "submitted": True,
                "task_id": eb_ab, "expected_tile_id": eb_ab, "is_grid_tile": True, "output_count": 1, "duration_seconds": 15,
                "pre_click_card_ids": [ea_ab, old_ab_id], "pre_click_cards_observed": True, "clicked_at_ns": 1_700_000_002_000_000_000,
                "staged_media_path": None, "observed_balance_before": 24040, "credits_quoted": 60,
            },
        )
        back_ab = {"index": 1, "role": "button", "name": "返回按钮，用于前往上一页", "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive"]}
        dl_ab = {"index": 2, "role": "button", "name": "下载媒体内容", "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive"]}
        orig_ab = _menu_item("720p 原始尺寸", index=10)
        hd_ab = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11)

        def mk_ab_det(asset: str, ttl: str, prm: str, *, menu: bool) -> dict:
            ctrls = [back_ab, {"index": 0, "role": "entry", "name": "可编辑文本", "text": ttl, "in_grid": False, "in_menu": False, "states": ["enabled", "editable"]}]
            ctrls.extend([orig_ab, hd_ab] if menu else [dl_ab])
            return {
                "address_url": f"{url_ab}/edit/{asset}", "has_document": True, "doc_busy": False,
                "window_bbox": [0, 0, 1280, 900], "doc_bbox": [0, 80, 1280, 820],
                "texts": ["24,080 个 Google Flow 点数"], "history_texts": [prm], "video_duration_seconds": 15,
                "controls": ctrls, "cards": [],
            }

        grid_ab_only = {
            "address_url": url_ab, "has_document": True, "doc_busy": False,
            "window_bbox": [0, 0, 1280, 900], "doc_bbox": [0, 80, 1280, 820],
            "texts": ["24,080 个 Google Flow 点数"], "controls": [],
            "cards": [cb_ab, ca_ab, old_ab_card],
        }
        da_c, da_m = mk_ab_det("asset-xab-a", ta_ab, pa_ab, menu=False), mk_ab_det("asset-xab-a", ta_ab, pa_ab, menu=True)
        db_c, db_m = mk_ab_det("asset-xab-b", tb_ab, pb_ab, menu=False), mk_ab_det("asset-xab-b", tb_ab, pb_ab, menu=True)
        st_ab = {"page": grid_ab_only}

        def ab_bbox(bbox: list[int], *, not_submitted: bool) -> None:
            st_ab["page"] = db_c if bbox == cb_ab["bbox"] else da_c

        def ab_ctrl(ctrl: dict, *, not_submitted: bool) -> None:
            nm = ctrl.get("name", "")
            if nm == "返回按钮，用于前往上一页":
                st_ab["page"] = grid_ab_only
            elif nm == "下载媒体内容":
                st_ab["page"] = db_m if "asset-xab-b" in str(ctrl.get("verified_editor")) else da_m
            elif "1080p" in nm:
                k = "b" if "asset-xab-b" in str(ctrl.get("verified_editor")) else "a"
                _write_mp4(d_ab._browser_downloads_dir / f"xab_{k}.mp4", 15, height=1080)

        with (
            mock.patch.object(d_ab, "_navigate_to_channel", side_effect=lambda *a, **kw: st_ab["page"]),
            mock.patch.object(d_ab, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: st_ab["page"]),
            mock.patch.object(d_ab, "_move_mouse"),
            mock.patch.object(d_ab, "_click_bbox", side_effect=ab_bbox),
            mock.patch.object(d_ab, "_click_control", side_effect=ab_ctrl),
            mock.patch.object(d_ab, "_return_from_asset_detail_to_project_grid", return_value=grid_ab_only),
            mock.patch.object(d_ab, "_read_balance_from_account_panel", return_value=(24075, grid_ab_only)),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_pa = d_ab.query(
                UiQueryRequest(
                    attempt_id="att-pair-a", channel="flow_video", unit="flow_video_credits",
                    model_id="omni-flash-1.2", parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                    task_id=ea_ab, output_dir=d_ab._media_root / "att-pair-a" / "raw", meta={}, prompt=pa_ab,
                )
            )
            r_pb = d_ab.query(
                UiQueryRequest(
                    attempt_id="att-pair-b", channel="flow_video", unit="flow_video_credits",
                    model_id="omni-flash-1.2", parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                    task_id=eb_ab, output_dir=d_ab._media_root / "att-pair-b" / "raw", meta={}, prompt=pb_ab,
                )
            )
        self.assertEqual((r_pa.state, r_pa.task_id, r_pa.download_option), ("succeeded", ea_ab, "1080p_credits"))
        self.assertEqual((r_pb.state, r_pb.task_id, r_pb.download_option), ("succeeded", eb_ab, "1080p_credits"))


if __name__ == "__main__":
    unittest.main()
