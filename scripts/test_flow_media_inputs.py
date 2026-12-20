#!/usr/bin/env python3
"""Offline tests for Flow visible-UI media inputs (reference/frames/source-video edit & extend),
native GTK file-chooser AT-SPI helpers, Phase 2 historical task recovery, 1080p priority & anti-spoofing,
and the x1 fixed-x2+ quote guard.

Zero network calls, zero real Chromium, zero credit spend.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from collections.abc import Sequence
from contextlib import redirect_stdout
from typing import Any
from unittest import mock

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import flow_browser_ui as ui  # noqa: E402
from scripts.flow_browser_contract import (  # noqa: E402
    VIDEO_CREDIT_UNIT,
    UiCancelRequest,
    UiDriverError,
    UiQueryRequest,
    UiQuoteRequest,
    UiSubmitRequest,
)
from scripts.ultra_media_common import sha256_file, verify_media_file  # noqa: E402


def _make_png(dest: pathlib.Path, color: str = "navy") -> pathlib.Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        subprocess.run(
            [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", f"color=c={color}:s=64x64:d=1",
                "-frames:v", "1", str(dest),
            ],
            check=True,
        )
    else:
        dest.write_bytes(b"\x89PNG\r\n\x1a\n" + color.encode("utf-8").ljust(48, b"\x00"))
    return dest


def _make_mp4(
    dest: pathlib.Path, duration_s: int | float, height: int = 720, color: str = "navy", *, fps: int | None = None
) -> pathlib.Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    width = (height * 16) // 9
    rate = fps if fps is not None else (2 if isinstance(duration_s, int) else 25)
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        subprocess.run(
            [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", f"color=c={color}:s={width}x{height}:r={rate}:d={duration_s}",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                str(dest),
            ],
            check=True,
        )
    else:
        dest.write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64)
    return dest


def _menu_item(
    name: str,
    *,
    index: int,
    description: str = "",
    states: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "index": index,
        "role": "menu item",
        "name": name,
        "text": name,
        "description": description,
        "in_menu": True,
        "in_grid": False,
        "bbox": [40, 40, 140, 32],
        "states": ["enabled", "focusable", "sensitive", "showing", "visible"] if states is None else states,
        "menu_texts": [],
        "menu_extra_texts": [],
    }


class _FakeAtspiDesktop:
    """In-process fake pyatspi tree executing the real compiled `_ATSPI_HELPER_SCRIPT`."""

    def __init__(
        self,
        *,
        address_url: str,
        duration_str: str = "00:12:00",
        with_file_dialog: bool = True,
        history_prompt: str | None = None,
        balance_text: str | None = None,
        doc_title: str = "Flow",
        frame_title: str = "Flow - Chromium",
        doc_bbox: tuple[int, int, int, int] | None = None,
        frame_bbox: tuple[int, int, int, int] | None = None,
        include_timeline: bool = True,
        tabs: list[Any] | None = None,
    ) -> None:
        self.action_log: list[tuple[str, str]] = []
        self.dialog_path = ""
        self.dialog_open = with_file_dialog
        self.dialog_error = ""
        self._address_url = address_url
        self._duration_str = duration_str
        self._history_prompt = history_prompt
        self._balance_text = balance_text
        self._doc_title = doc_title
        self._frame_title = frame_title
        self._doc_bbox = doc_bbox
        self._frame_bbox = frame_bbox
        self._include_timeline = include_timeline
        self._tabs = list(tabs or [])
        self._menu_items: list[Any] = []
        self._extra_doc_children: list[Any] = []
        self._rebuild()

    def _node(
        self,
        role: str,
        name: str = "",
        *,
        text: str = "",
        description: str = "",
        states: list[str] | None = None,
        attrs: dict[str, str] | None = None,
        children: list[Any] | None = None,
        editable_text: bool = False,
        on_action: Any = None,
        on_named_action: Any = None,
        actions: tuple[str, ...] = ("click",),
        bbox: tuple[int, int, int, int] = (20, 30, 180, 36),
    ) -> Any:
        action_log = self.action_log
        node_actions = tuple(actions)

        class _StateSet:
            def __init__(self, vals: list[str]) -> None:
                self._vals = vals

            def getStates(self) -> list[str]:
                return list(self._vals)

        class _TextIface:
            def __init__(self, node_ref: Any) -> None:
                self._node_ref = node_ref

            @property
            def characterCount(self) -> int:
                return len(self._node_ref.text)

            def getText(self, start: int, end: int) -> str:
                return self._node_ref.text[start:end]

        class _EditableTextIface:
            def __init__(self, node_ref: Any) -> None:
                self._node_ref = node_ref

            def setTextContents(self, value: str) -> bool:
                self._node_ref.text = value
                action_log.append(("setTextContents", value))
                return True

        class _ActionIface:
            def __init__(self, node_ref: Any) -> None:
                self._node_ref = node_ref
                self.nActions = len(node_actions)

            def getName(self, idx: int) -> str:
                return node_actions[idx]

            def doAction(self, idx: int) -> bool:
                act_name = node_actions[idx]
                action_log.append((act_name, self._node_ref.name))
                if on_action is not None:
                    on_action()
                if on_named_action is not None:
                    on_named_action(act_name)
                return True

        class _CompIface:
            def getExtents(self, _coord: int) -> Any:
                return types.SimpleNamespace(x=bbox[0], y=bbox[1], width=bbox[2], height=bbox[3])

            def grabFocus(self) -> bool:
                action_log.append(("focus", name))
                return True

        class _Node:
            def __init__(self) -> None:
                self._role = role
                self.name = name
                self.text = text
                self.description = description
                self._states = list(states or ["enabled", "sensitive", "showing", "visible"])
                self._attrs = dict(attrs or {})
                self._children = list(children or [])
                self.parent: Any = None
                for ch in self._children:
                    if ch is not None:
                        ch.parent = self

            @property
            def childCount(self) -> int:
                return len(self._children)

            def getChildAtIndex(self, idx: int) -> Any:
                return self._children[idx]

            def getRoleName(self) -> str:
                return self._role

            def getState(self) -> Any:
                return _StateSet(self._states)

            def getAttributes(self) -> list[str]:
                return [f"{k}:{v}" for k, v in self._attrs.items()]

            def queryText(self) -> Any:
                if not self.text and not editable_text:
                    raise NotImplementedError
                return _TextIface(self)

            def queryEditableText(self) -> Any:
                if not editable_text:
                    raise NotImplementedError
                return _EditableTextIface(self)

            def queryAction(self) -> Any:
                return _ActionIface(self)

            def queryComponent(self) -> Any:
                return _CompIface()

        return _Node()

    def _rebuild(self) -> None:
        addr = self._node("entry", "Address and search bar", text=self._address_url)
        timeline = self._node(
            "section",
            attrs={"class": "editor-area"},
            children=[
                self._node("video", "生成的视频", attrs={"tag": "video"}),
                self._node("static", "当前时间："),
                self._node("static", "00:00:00"),
                self._node("static", "总时长："),
                self._node("static", self._duration_str),
            ],
        )
        doc_children: list[Any] = [timeline] if self._include_timeline else []
        if self._balance_text:
            doc_children.append(self._node("static", self._balance_text, text=self._balance_text))
        if self._history_prompt:
            hist_panel = self._node(
                "panel",
                attrs={"tag": "flow-editor-history-panel"},
                children=[
                    self._node(
                        "landmark",
                        "历史记录",
                        children=[self._node("text", text=self._history_prompt)],
                    )
                ],
            )
            doc_children.append(hist_panel)
        doc_children.extend(self._extra_doc_children)
        if self._menu_items:
            doc_children.append(self._node("popup menu", children=self._menu_items))
        doc_kwargs: dict[str, Any] = {"bbox": self._doc_bbox} if self._doc_bbox is not None else {}
        frame_kwargs: dict[str, Any] = {"bbox": self._frame_bbox} if self._frame_bbox is not None else {}
        doc = self._node("document web", self._doc_title, children=doc_children, **doc_kwargs)
        frame_children: list[Any] = []
        if self._tabs:
            frame_children.append(self._node("page tab list", children=self._tabs))
        frame_children.extend([addr, doc])
        chrome_frame = self._node(
            "frame",
            self._frame_title,
            states=["showing", "visible"],
            children=frame_children,
            **frame_kwargs,
        )

        top_windows = [chrome_frame]
        if self.dialog_open:
            loc_entry = self._node(
                "entry",
                "Location",
                text=self.dialog_path,
                states=["enabled", "sensitive", "editable", "showing", "visible"],
                editable_text=True,
            )

            def _confirm() -> None:
                self.dialog_path = loc_entry.text
                self.dialog_open = False
                self._rebuild()

            def _cancel() -> None:
                self.dialog_open = False
                self._rebuild()

            dlg_children = [
                loc_entry,
                self._node("push button", "Open", on_action=_confirm),
                self._node("push button", "Cancel", on_action=_cancel),
            ]
            if self.dialog_error:
                dlg_children.append(self._node("label", self.dialog_error, text=self.dialog_error))
            file_dlg = self._node(
                "file chooser",
                "Open File",
                states=["active", "showing", "visible"],
                children=dlg_children,
            )
            top_windows.append(file_dlg)

        app = self._node("application", "chromium", children=top_windows)
        self.desktop = self._node("desktop", "desktop", children=[app])

    def run(self, *args: str) -> tuple[int, dict[str, Any]]:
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

        ns: dict[str, Any] = {"__name__": "__main__"}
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


class AtspiFileDialogAndEditorHelperTests(unittest.TestCase):
    def test_file_dialog_never_hijacks_target_frame_and_supports_set_confirm_cancel(self) -> None:
        editor_path = "flow.google.com/project/ed1/edit/clip2"
        desktop = _FakeAtspiDesktop(address_url=f"https://{editor_path}", duration_str="00:12:00", with_file_dialog=True)

        # 1) 即使 GTK 文件选择器是 active 窗口，snapshot 仍选中 Chromium document web 并上报 file_dialogs
        rc, snap = desktop.run("snapshot")
        self.assertEqual(rc, 0)
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["address_url"], f"https://{editor_path}")
        self.assertEqual(snap["file_dialogs"], ["Open File"])
        self.assertEqual(snap["video_duration_seconds"], 12)

        # 2) inspect_file_dialog 提取位置栏与 Open / Cancel 按钮，set_path 写并回读精确路径，confirm 关闭窗口
        rc_i, info = desktop.run("inspect_file_dialog")
        self.assertEqual(rc_i, 0)
        self.assertTrue(info["found"])
        self.assertEqual(len(info["location_entries"]), 1)
        self.assertEqual(len(info["open_buttons"]), 1)
        self.assertEqual(len(info["cancel_buttons"]), 1)

        want = "/var/lib/frame-flow/state/media/att1/inputs/00_reference_a1b2c3d4.png"
        rc_s, set_res = desktop.run("file_dialog_act", "set_path", want)
        self.assertEqual(rc_s, 0)
        self.assertTrue(set_res["set_text"])
        self.assertEqual(set_res["text"], want)

        rc_c, conf_res = desktop.run("file_dialog_act", "confirm")
        self.assertEqual(rc_c, 0)
        self.assertTrue(conf_res["do_action"])
        self.assertFalse(desktop.dialog_open)

        rc_after, info_after = desktop.run("inspect_file_dialog")
        self.assertEqual(rc_after, 0)
        self.assertFalse(info_after["found"])

        # 3) extend 超过 15 秒（如 23 秒）的时间轴解析与 12 秒 edit 的 allow_edit_duration 1080p 预算上限 (12-10=2)
        desktop_ext = _FakeAtspiDesktop(address_url=f"https://{editor_path}", duration_str="00:23:00", with_file_dialog=False)
        rc_e, snap_e = desktop_ext.run("snapshot")
        self.assertEqual(rc_e, 0)
        self.assertEqual(snap_e["video_duration_seconds"], 23)

        desktop_hd = _FakeAtspiDesktop(address_url=f"https://{editor_path}", duration_str="00:12:00", with_file_dialog=False)
        hd_2 = desktop_hd._node("menu item", "1080p 已高清重塑 · 消耗 2 个点数", text="1080p 已高清重塑 · 消耗 2 个点数")
        orig = desktop_hd._node("menu item", "720p 原始尺寸", text="720p 原始尺寸")
        desktop_hd._menu_items = [orig, hd_2]
        desktop_hd._rebuild()
        _, snap_hd = desktop_hd.run("snapshot")
        idx_hd = next(c["index"] for c in snap_hd["controls"] if "1080p" in c.get("name", ""))

        # 12s edit 上限为 2 点：hd_max_credits=2 放行，hd_max_credits=3 拒点
        ok_pol = json.dumps(
            {"hd_max_credits": 2, "model_id": "omni-flash-1.2", "duration_seconds": 12, "allow_edit_duration": True},
            separators=(",", ":"),
        )
        _, r_ok = desktop_hd.run("act", str(idx_hd), "click", "menu item", "1080p 已高清重塑 · 消耗 2 个点数", editor_path, "12", ok_pol)
        self.assertTrue(r_ok["do_action"])

        over_pol = json.dumps(
            {"hd_max_credits": 3, "model_id": "omni-flash-1.2", "duration_seconds": 12, "allow_edit_duration": True},
            separators=(",", ":"),
        )
        _, r_over = desktop_hd.run("act", str(idx_hd), "click", "menu item", "1080p 已高清重塑 · 消耗 2 个点数", editor_path, "12", over_pol)
        self.assertFalse(r_over["do_action"])
        self.assertIs(r_over["action_attempted"], False)


class ComposerSlotEvidenceAndVerificationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.35,
        )

    @staticmethod
    def _slot_btn(index: int, name: str, *, in_grid: bool = False, in_menu: bool = False, role: str = "button") -> dict[str, Any]:
        return {
            "index": index,
            "role": role,
            "name": name,
            "text": "",
            "description": "",
            "in_grid": in_grid,
            "in_menu": in_menu,
            "states": ["enabled", "sensitive", "showing", "visible"],
        }

    def test_grid_texts_and_upload_lists_never_count_as_composer_slots(self) -> None:
        # 主控精确复现例：in_grid 图片 + 全局 texts 文件名绝不能误记为 reference_items
        repro = ui._inspect_composer_media_slots(
            {
                "controls": [{"in_grid": True, "name": "00_reference_7890abcd.png", "role": "image"}],
                "texts": ["00_reference_7890abcd.png"],
            }
        )
        self.assertEqual(repro["reference_items"], [])
        self.assertEqual(repro["reference_slots"], [])
        self.assertFalse(repro["first_frame_attached"])
        self.assertFalse(repro["last_frame_attached"])
        self.assertEqual(repro["attached_filenames"], [])

        # 上传列表 / 媒体库项（非提示框移除槽位控件，或 in_menu=True）同样绝不计为已挂提示框槽位
        upload_list = ui._inspect_composer_media_slots(
            {
                "controls": [
                    {"in_grid": False, "in_menu": False, "name": "00_first_frame_11112222.png", "role": "image", "states": ["enabled"]},
                    {"in_grid": False, "in_menu": False, "name": "00_reference_7890abcd.png", "role": "list item", "states": ["enabled"]},
                    self._slot_btn(3, "移除参考图 00_reference_7890abcd.png", in_menu=True),
                    self._slot_btn(4, "移除参考图 00_reference_7890abcd.png", in_grid=True),
                ],
                "texts": ["00_first_frame_11112222.png", "00_reference_7890abcd.png"],
            }
        )
        self.assertEqual(upload_list["reference_items"], [])
        self.assertFalse(upload_list["first_frame_attached"])
        self.assertEqual(upload_list["attached_filenames"], [])

    def test_verify_attached_images_ready_rejects_swapped_file_wrong_first_frame_mixed_roles_and_bare_slots(self) -> None:
        sha1 = "a1b2c3d4" + "0" * 56
        sha2 = "e5f60718" + "0" * 56
        sha_wrong = "deadbeef" + "0" * 56
        ref_inputs = [{"role": "reference", "sha256": sha1}, {"role": "reference", "sha256": sha2}]
        frame_inputs = [{"role": "first_frame", "sha256": sha1}]
        pair_inputs = [{"role": "first_frame", "sha256": sha1}, {"role": "last_frame", "sha256": sha2}]

        ref_ev = [
            {
                "role": "reference",
                "sha256": sha1,
                "filename": f"00_reference_{sha1[:8]}.png",
                "stem": f"00_reference_{sha1[:8]}",
                "slot_signature": ("button", f"移除参考图 00_reference_{sha1[:8]}.png", "", ""),
            },
            {
                "role": "reference",
                "sha256": sha2,
                "filename": f"01_reference_{sha2[:8]}.png",
                "stem": f"01_reference_{sha2[:8]}",
                "slot_signature": ("button", f"移除参考图 01_reference_{sha2[:8]}.png", "", ""),
            },
        ]

        # 正例：精确匹配（带 expected_evidence 与直调不带 expected_evidence 均通过）
        good_ref_snap = {
            "controls": [
                self._slot_btn(10, f"移除参考图 00_reference_{sha1[:8]}.png"),
                self._slot_btn(11, f"移除参考图 01_reference_{sha2[:8]}.png"),
            ],
            "texts": [],
        }
        self.driver._verify_attached_images_ready(good_ref_snap, ref_inputs, expected_evidence=ref_ev)
        self.driver._verify_attached_images_ready(good_ref_snap, ref_inputs)

        good_pair_snap = {
            "controls": [
                self._slot_btn(10, f"移除首帧 00_first_frame_{sha1[:8]}.png"),
                self._slot_btn(11, f"移除尾帧 01_last_frame_{sha2[:8]}.png"),
            ],
            "texts": [],
        }
        self.driver._verify_attached_images_ready(good_pair_snap, pair_inputs)

        # 负例矩阵：末次文件换掉、错首帧、混入 reference、混入 frame、重复槽位、无文件标识裸按钮
        neg_cases: list[tuple[str, dict[str, Any], list[dict[str, str]], list[dict[str, Any]] | None]] = [
            (
                "swapped_last_ref_with_ev",
                {
                    "controls": [
                        self._slot_btn(10, f"移除参考图 00_reference_{sha1[:8]}.png"),
                        self._slot_btn(11, f"移除参考图 01_reference_{sha_wrong[:8]}.png"),
                    ],
                    "texts": [],
                },
                ref_inputs,
                ref_ev,
            ),
            (
                "swapped_last_ref_direct",
                {
                    "controls": [
                        self._slot_btn(10, f"移除参考图 00_reference_{sha1[:8]}.png"),
                        self._slot_btn(11, "移除参考图 rogue_photo.png"),
                    ],
                    "texts": [],
                },
                ref_inputs,
                None,
            ),
            (
                "duplicate_first_ref_instead_of_two_distinct",
                {
                    "controls": [
                        self._slot_btn(10, f"移除参考图 00_reference_{sha1[:8]}.png"),
                        self._slot_btn(11, f"移除参考图 00_reference_{sha1[:8]}.png"),
                    ],
                    "texts": [],
                },
                ref_inputs,
                None,
            ),
            (
                "wrong_first_frame",
                {
                    "controls": [self._slot_btn(10, f"移除首帧 00_first_frame_{sha_wrong[:8]}.png")],
                    "texts": [],
                },
                frame_inputs,
                None,
            ),
            (
                "bare_first_frame_without_file_identity",
                {
                    "controls": [self._slot_btn(10, "移除首帧")],
                    "texts": [f"00_first_frame_{sha1[:8]}.png"],
                },
                frame_inputs,
                None,
            ),
            (
                "first_frame_mixed_with_reference",
                {
                    "controls": [
                        self._slot_btn(10, f"移除首帧 00_first_frame_{sha1[:8]}.png"),
                        self._slot_btn(11, f"移除参考图 00_reference_{sha2[:8]}.png"),
                    ],
                    "texts": [],
                },
                frame_inputs,
                None,
            ),
            (
                "first_last_mixed_with_reference",
                {
                    "controls": [
                        self._slot_btn(10, f"移除首帧 00_first_frame_{sha1[:8]}.png"),
                        self._slot_btn(11, f"移除尾帧 01_last_frame_{sha2[:8]}.png"),
                        self._slot_btn(12, f"移除参考图 00_reference_{sha_wrong[:8]}.png"),
                    ],
                    "texts": [],
                },
                pair_inputs,
                None,
            ),
            (
                "reference_mixed_with_first_frame",
                {
                    "controls": [
                        self._slot_btn(10, f"移除参考图 00_reference_{sha1[:8]}.png"),
                        self._slot_btn(11, f"移除参考图 01_reference_{sha2[:8]}.png"),
                        self._slot_btn(12, f"移除首帧 00_first_frame_{sha_wrong[:8]}.png"),
                    ],
                    "texts": [],
                },
                ref_inputs,
                None,
            ),
        ]
        for label, bad_snap, inputs, ev in neg_cases:
            with self.subTest(neg=label):
                with self.assertRaises(UiDriverError) as err:
                    self.driver._verify_attached_images_ready(bad_snap, inputs, expected_evidence=ev)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))


class FlowMediaInputsStatefulDriverTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.5,
        )

    def _run_image_flow_scenario(
        self,
        *,
        attempt_id: str,
        roles: list[str],
        swap_last_before_click: bool = False,
        dirty_initial: bool = False,
        dialog_error: str = "",
        editable_text_fails_on_idx: int | None = None,
    ) -> dict[str, Any]:
        input_dir = self.driver._media_root / attempt_id / "inputs"
        colors = ["navy", "crimson", "olive"]
        image_paths: list[tuple[str, pathlib.Path]] = []
        image_inputs: list[dict[str, str]] = []
        for idx, role in enumerate(roles):
            tmp_png = _make_png(self.root / f"src_{attempt_id}_{idx}.png", color=colors[idx % len(colors)])
            digest = sha256_file(tmp_png)
            staged = input_dir / f"{idx:02d}_{role}_{digest[:8]}.png"
            staged.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(tmp_png, staged)
            image_paths.append((role, staged))
            image_inputs.append({"role": role, "sha256": digest})

        state: dict[str, Any] = {
            "mode": "reference" if all(r == "reference" for r in roles) else "frames",
            "popover_open": False,
            "settings_open": False,
            "model_menu_open": False,
            "dialog_open": False,
            "dialog_location_visible": False,
            "dialog_path": "",
            "pending_slot_role": None,
            "attached_refs": [f"00_reference_old00000.png"] if dirty_initial else [],
            "attached_first": None,
            "attached_last": None,
            "prompt": "",
            "generate_clicks": 0,
            "dialog_cancels": 0,
            "upload_count": 0,
            "cards": [],
        }

        def build_snap() -> dict[str, Any]:
            ctrls: list[dict[str, Any]] = []

            def add(role: str, name: str, *, text: str = "", states: list[str] | None = None, in_menu: bool = False) -> int:
                idx = len(ctrls)
                ctrls.append(
                    {
                        "index": idx,
                        "role": role,
                        "name": name,
                        "text": text,
                        "description": "",
                        "in_grid": False,
                        "in_menu": in_menu,
                        "bbox": [40, 40 + idx * 10, 120, 32],
                        "states": ["enabled", "sensitive", "showing", "visible"] if states is None else states,
                    }
                )
                return idx

            add("entry", "您希望创作什么？", text=state["prompt"], states=["enabled", "sensitive", "editable", "multi line", "showing", "visible"])
            if state["mode"] == "reference":
                add("button", "在提示框中添加素材")
            else:
                add("button", "添加首帧")
                add("button", "添加尾帧")
            for ref_name in state["attached_refs"]:
                add("button", f"移除参考图 {ref_name}")
            if state["attached_first"]:
                add("button", f"移除首帧 {state['attached_first']}")
            if state["attached_last"]:
                add("button", f"移除尾帧 {state['attached_last']}")
            if state["popover_open"]:
                add("menu item", "上传图片", in_menu=True)
            add("button", "设置触发器", text="Omni 1.2 Flash 8 秒 x1")
            gen_states = ["enabled", "sensitive", "showing", "visible"] if state["prompt"] else ["showing", "visible"]
            add("button", "开始生成", states=gen_states)

            texts = ["1,000 个 Google Flow 点数", "Omni 1.2 Flash"]
            if state["settings_open"]:
                add("radio button", "视频", states=["enabled", "sensitive", "checked", "showing", "visible"])
                add("radio button", "16:9", states=["enabled", "sensitive", "checked", "showing", "visible"])
                add("radio button", "720p", states=["enabled", "sensitive", "checked", "showing", "visible"])
                add("radio button", "x1", states=["enabled", "sensitive", "checked", "showing", "visible"])
                add("button", "选择模型系列")
                texts.extend(["时长", "8 秒", "时长 8 秒 生成将消耗", "24 个点数"])
            if state["model_menu_open"]:
                add("menu item", "Omni 1.2 Flash", in_menu=True)

            return {
                "ok": True,
                "address_url": "https://flow.google.com/project/proj-media-1",
                "has_document": True,
                "doc_busy": False,
                "file_dialogs": ["Open File"] if state["dialog_open"] else [],
                "texts": texts,
                "controls": ctrls,
                "cards": list(state["cards"]),
                "history_texts": [],
            }

        def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            cmd = args[0]
            if cmd == "snapshot":
                return build_snap()
            if cmd == "inspect_file_dialog":
                if not state["dialog_open"]:
                    return {"ok": True, "found": False}
                return {
                    "ok": True,
                    "found": True,
                    "location_entries": (
                        [{"text": state["dialog_path"], "bbox": [100, 100, 300, 30]}]
                        if state["dialog_location_visible"]
                        else []
                    ),
                    "open_buttons": [{"name": "Open", "bbox": [420, 100, 80, 30]}],
                    "cancel_buttons": [{"name": "Cancel", "bbox": [330, 100, 80, 30]}],
                    "error_texts": [dialog_error] if dialog_error else [],
                }
            if cmd == "file_dialog_act":
                action = args[1]
                if not state["dialog_open"]:
                    return {"ok": True, "found": False}
                if action == "set_path":
                    want_path = args[2]
                    if editable_text_fails_on_idx is not None and state["upload_count"] == editable_text_fails_on_idx:
                        # 模拟 EditableText 失败 -> 驱动必须降级走 ctrl+a + paste 并二次核实路径
                        return {"ok": True, "found": True, "has_entry": True, "set_ok": False, "text": "", "bbox": [100, 100, 300, 30]}
                    state["dialog_path"] = want_path
                    return {"ok": True, "found": True, "has_entry": True, "set_ok": True, "text": want_path, "bbox": [100, 100, 300, 30]}
                if action == "confirm":
                    if dialog_error:
                        return {"ok": True, "found": True, "do_action": True}
                    picked_name = pathlib.Path(state["dialog_path"]).name
                    if state["pending_slot_role"] == "reference":
                        state["attached_refs"].append(picked_name)
                    elif state["pending_slot_role"] == "first_frame":
                        state["attached_first"] = picked_name
                    elif state["pending_slot_role"] == "last_frame":
                        state["attached_last"] = picked_name
                    state["upload_count"] += 1
                    state["dialog_open"] = False
                    state["dialog_location_visible"] = False
                    state["dialog_path"] = ""
                    return {"ok": True, "found": True, "do_action": True}
                if action == "cancel":
                    state["dialog_cancels"] += 1
                    state["dialog_open"] = False
                    state["dialog_location_visible"] = False
                    return {"ok": True, "found": True, "do_action": True}
            if cmd == "act":
                idx = int(args[1])
                mode = args[2]
                snap = build_snap()
                ctrl = snap["controls"][idx]
                cname = ctrl["name"]
                if mode == "focus":
                    return {"ok": True, "focused": True, "has_draft": bool(state["prompt"]), "name": cname, "bbox": ctrl["bbox"]}
                if mode == "click":
                    if cname == "在提示框中添加素材":
                        state["pending_slot_role"] = "reference"
                        state["popover_open"] = True
                    elif cname == "上传图片":
                        state["popover_open"] = False
                        state["dialog_open"] = True
                        state["dialog_location_visible"] = False  # 必须按 ctrl+l 呼出位置栏
                    elif cname == "添加首帧":
                        state["pending_slot_role"] = "first_frame"
                        state["dialog_open"] = True
                        state["dialog_location_visible"] = True
                    elif cname == "添加尾帧":
                        state["pending_slot_role"] = "last_frame"
                        state["dialog_open"] = True
                        state["dialog_location_visible"] = True
                    elif cname == "设置触发器":
                        state["settings_open"] = True
                    elif cname == "选择模型系列":
                        state["model_menu_open"] = True
                    elif cname == "Omni 1.2 Flash":
                        state["model_menu_open"] = False
                    elif cname == "开始生成":
                        state["generate_clicks"] += 1
                        state["cards"].append(
                            {
                                "card_id": ui._video_tile_id(state["prompt"]),
                                "name": state["prompt"],
                                "is_grid_tile": True,
                                "video_thumbnail": False,
                                "texts": [state["prompt"], "Generating"],
                                "control_indices": [],
                                "bbox": [100, 100, 240, 140],
                            }
                        )
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
            raise AssertionError(f"Unexpected atspi args: {args!r}")

        def fake_press_key(key: str, *, not_submitted: bool) -> None:
            if key == "ctrl+l" and state["dialog_open"]:
                state["dialog_location_visible"] = True
            elif key == "Escape":
                state["model_menu_open"] = False
                state["settings_open"] = False
                state["popover_open"] = False

        def fake_paste(text: str, *, not_submitted: bool = True) -> None:
            if state["dialog_open"]:
                state["dialog_path"] = text
            else:
                state["prompt"] = text
                if swap_last_before_click:
                    if state["attached_refs"]:
                        state["attached_refs"][-1] = "01_reference_deadbeef.png"
                    elif state["attached_last"]:
                        state["attached_last"] = "01_last_frame_deadbeef.png"
                    elif state["attached_first"]:
                        state["attached_first"] = "00_first_frame_deadbeef.png"

        req = UiSubmitRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt=f"带图创作 {attempt_id}",
            parameters={
                "durationSeconds": 8,
                "aspectRatio": "16:9",
                "resolution": "720p",
                "audioMode": "native",
                "imageInputs": image_inputs,
            },
            output_count=1,
            quote_id=f"qt-{attempt_id}",
            max_credits=24,
            unit=VIDEO_CREDIT_UNIT,
            image_paths=tuple(image_paths),
            output_dir=self.driver._media_root / attempt_id / "raw",
        )
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(self.driver, "_click_bbox", return_value=None),
            mock.patch.object(self.driver, "_press_key", side_effect=fake_press_key),
            mock.patch.object(self.driver, "_paste_text", side_effect=fake_paste),
            mock.patch.object(ui.time, "sleep"),
        ):
            try:
                res = self.driver.submit(req)
                return {"ok": True, "result": res, "state": state, "input_dir": input_dir, "req": req}
            except UiDriverError as exc:
                return {"ok": False, "error": exc, "state": state, "input_dir": input_dir, "req": req}

    def test_reference_images_and_first_last_frames_submit_cleanup_and_failure_gates(self) -> None:
        # 1) 2 张参考图（第 1 张 ctrl+l + EditableText，第 2 张 EditableText 失败后降级粘贴回读）-> 单次点击并清理 inputs/
        r_refs = self._run_image_flow_scenario(
            attempt_id="att-ui-2refs",
            roles=["reference", "reference"],
            editable_text_fails_on_idx=1,
        )
        self.assertTrue(r_refs["ok"])
        self.assertEqual(r_refs["result"].state, "submitted")
        self.assertEqual(r_refs["state"]["generate_clicks"], 1)
        self.assertFalse(r_refs["input_dir"].exists())
        saved = self.driver._load_attempt_meta("att-ui-2refs")
        self.assertEqual(len(saved["attached_images"]), 2)
        self.assertEqual(saved["output_count"], 1)

        # 2) 首尾帧提交成功并清理 inputs/
        r_pair = self._run_image_flow_scenario(
            attempt_id="att-ui-pair",
            roles=["first_frame", "last_frame"],
        )
        self.assertTrue(r_pair["ok"])
        self.assertEqual(r_pair["state"]["generate_clicks"], 1)
        self.assertFalse(r_pair["input_dir"].exists())

        # 3) 点击前末次文件被静默换掉 -> 最终复核拦截，0 次生成点击，not_submitted=True，清理 inputs/
        r_swap = self._run_image_flow_scenario(
            attempt_id="att-ui-swap-last",
            roles=["reference", "reference"],
            swap_last_before_click=True,
        )
        self.assertFalse(r_swap["ok"])
        self.assertEqual((r_swap["error"].code, r_swap["error"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(r_swap["state"]["generate_clicks"], 0)
        self.assertFalse(r_swap["input_dir"].exists())

        # 4) 脏草稿（提示框已有遗留参考图）-> 拒绝挂载，0 次生成点击，清理 inputs/
        r_dirty = self._run_image_flow_scenario(
            attempt_id="att-ui-dirty",
            roles=["reference"],
            dirty_initial=True,
        )
        self.assertFalse(r_dirty["ok"])
        self.assertEqual((r_dirty["error"].code, r_dirty["error"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(r_dirty["state"]["generate_clicks"], 0)
        self.assertFalse(r_dirty["input_dir"].exists())

        # 5) GTK 文件选择器报错 -> 自动取消关闭对话框，返回 INVALID_INPUT + not_submitted=True，清理 inputs/
        r_dlg_err = self._run_image_flow_scenario(
            attempt_id="att-ui-dlg-err",
            roles=["first_frame"],
            dialog_error="Unsupported file format",
        )
        self.assertFalse(r_dlg_err["ok"])
        self.assertEqual((r_dlg_err["error"].code, r_dlg_err["error"].not_submitted), ("INVALID_INPUT", True))
        self.assertEqual(r_dlg_err["state"]["dialog_cancels"], 1)
        self.assertEqual(r_dlg_err["state"]["generate_clicks"], 0)
        self.assertFalse(r_dlg_err["input_dir"].exists())

    def test_source_video_edit_and_extend_visible_editor_recovery_and_failure_cleanup(self) -> None:
        """Drive real Mac-verified Flow editor controls for source MP4 edit & extend, plus failure exit & source-exclusion."""
        for vmode, out_dur, price_jump, expect_ok in (
            ("edit", 5, False, True),
            ("extend", 13, False, True),
            ("edit", 5, True, False),
        ):
            with self.subTest(video_mode=vmode, price_jump=price_jump):
                attempt_id = f"att-vid-{vmode}-{'jump' if price_jump else 'ok'}"
                input_dir = self.driver._media_root / attempt_id / "inputs"
                src_mp4 = _make_mp4(self.root / f"src_{attempt_id}.mp4", duration_s=5, height=720)
                src_sha = sha256_file(src_mp4)
                staged_src = input_dir / f"source_{vmode}_{src_sha[:8]}.mp4"
                staged_src.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_mp4, staged_src)

                prompt = f"去除人物耳机并换为浅灰外套 {attempt_id}"
                uploaded_tile_id = "tile-" + hashlib.sha256(staged_src.stem.encode()).hexdigest()[:16] + "-1"
                new_tile_title = f"Edited Result {attempt_id}"
                new_tile_id = "tile-" + hashlib.sha256(new_tile_title.encode()).hexdigest()[:16] + "-1"

                state: dict[str, Any] = {
                    "route": "grid",  # grid | edit_source | edit_new
                    "dialog_open": False,
                    "dialog_path": "",
                    "popover_open": False,
                    "extend_active": False,
                    "prompt": "",
                    "download_menu_open": False,
                    "generate_clicks": 0,
                    "finish_edit_clicks": 0,
                    "cards": [
                        {
                            "card_id": "tile-existing00000001-1",
                            "name": "Existing Historical Shot",
                            "is_grid_tile": True,
                            "video_thumbnail": True,
                            "texts": ["Existing Historical Shot"],
                            "control_indices": [],
                            "bbox": [50, 50, 200, 120],
                        }
                    ],
                }

                def build_snap() -> dict[str, Any]:
                    ctrls: list[dict[str, Any]] = []

                    def add(role: str, name: str, *, text: str = "", states: list[str] | None = None, in_menu: bool = False) -> int:
                        idx = len(ctrls)
                        ctrls.append(
                            {
                                "index": idx,
                                "role": role,
                                "name": name,
                                "text": text,
                                "description": "",
                                "in_grid": False,
                                "in_menu": in_menu,
                                "bbox": [40, 40 + idx * 10, 140, 32],
                                "states": ["enabled", "sensitive", "showing", "visible"] if states is None else states,
                            }
                        )
                        return idx

                    if state["route"] == "grid":
                        add("button", "在提示框中添加素材")
                        if state["popover_open"]:
                            add("menu item", "上传视频", in_menu=True)
                        return {
                            "ok": True,
                            "address_url": "https://flow.google.com/project/proj-ed-1",
                            "has_document": True,
                            "doc_busy": False,
                            "file_dialogs": ["Open File"] if state["dialog_open"] else [],
                            "texts": ["24,000 个 Google Flow 点数"],
                            "controls": ctrls,
                            "cards": list(state["cards"]),
                            "history_texts": [],
                        }

                    asset_id = "src-asset-1" if state["route"] == "edit_source" else "new-asset-2"
                    title_val = staged_src.stem if state["route"] == "edit_source" else new_tile_title
                    add("entry", "可编辑文本", text=title_val, states=["enabled", "sensitive", "editable", "single line", "showing", "visible"])
                    add("button", "完成场景编辑")
                    add("button", "保存快照")
                    add("button", "隐藏历史记录")
                    add("button", "添加片段")
                    entry_label = "描述下一片段" if state["extend_active"] else "描述如何编辑此视频…"
                    add("entry", entry_label, text=state["prompt"], states=["enabled", "sensitive", "editable", "multi line", "showing", "visible"])
                    gen_states = ["enabled", "sensitive", "showing", "visible"] if state["prompt"] else ["showing", "visible"]
                    add("button", "开始生成", states=gen_states)
                    add("button", "下载媒体内容")
                    if state["download_menu_open"]:
                        ctrls.append(_menu_item("720p 原始尺寸", index=len(ctrls)))
                        ctrls.append(_menu_item("1080p 已高清重塑 · 0 点", index=len(ctrls)))

                    quoted = 99 if price_jump else 24
                    return {
                        "ok": True,
                        "address_url": f"https://flow.google.com/project/proj-ed-1/edit/{asset_id}",
                        "has_document": True,
                        "doc_busy": False,
                        "file_dialogs": [],
                        "texts": [
                            "24,000 个 Google Flow 点数",
                            "Model: Omni 1.2 Flash",
                            "生成将消耗",
                            f"{quoted} 个点数",
                        ],
                        "controls": ctrls,
                        "cards": [],
                        "history_texts": [prompt] if state["route"] == "edit_new" else ["source uploaded clip"],
                        "video_duration_seconds": out_dur if state["route"] == "edit_new" else 5,
                    }

                def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
                    cmd = args[0]
                    if cmd == "snapshot":
                        return build_snap()
                    if cmd == "inspect_file_dialog":
                        if not state["dialog_open"]:
                            return {"ok": True, "found": False}
                        return {
                            "ok": True,
                            "found": True,
                            "location_entries": [{"text": state["dialog_path"], "bbox": [100, 100, 300, 30]}],
                            "open_buttons": [{"name": "Open", "bbox": [420, 100, 80, 30]}],
                            "cancel_buttons": [{"name": "Cancel", "bbox": [330, 100, 80, 30]}],
                            "error_texts": [],
                        }
                    if cmd == "file_dialog_act":
                        act = args[1]
                        if act == "set_path":
                            state["dialog_path"] = args[2]
                            return {"ok": True, "found": True, "has_entry": True, "set_ok": True, "text": args[2], "bbox": [100, 100, 300, 30]}
                        if act == "confirm":
                            state["dialog_open"] = False
                            state["cards"].insert(
                                0,
                                {
                                    "card_id": uploaded_tile_id,
                                    "name": staged_src.stem,
                                    "is_grid_tile": True,
                                    "video_thumbnail": True,
                                    "texts": [staged_src.stem],
                                    "control_indices": [],
                                    "bbox": [300, 50, 200, 120],
                                },
                            )
                            return {"ok": True, "found": True, "do_action": True}
                        if act == "cancel":
                            state["dialog_open"] = False
                            return {"ok": True, "found": True, "do_action": True}
                    if cmd == "act":
                        idx = int(args[1])
                        mode = args[2]
                        snap = build_snap()
                        ctrl = snap["controls"][idx]
                        cname = ctrl["name"]
                        if mode == "focus":
                            return {"ok": True, "focused": True, "has_draft": bool(state["prompt"]), "name": cname, "bbox": ctrl["bbox"]}
                        if mode == "click":
                            if cname == "在提示框中添加素材":
                                state["popover_open"] = True
                            elif cname == "上传视频":
                                state["popover_open"] = False
                                state["dialog_open"] = True
                            elif cname == "添加片段":
                                state["extend_active"] = True
                            elif cname == "完成场景编辑":
                                state["finish_edit_clicks"] += 1
                                state["route"] = "grid"
                                state["download_menu_open"] = False
                            elif cname == "开始生成":
                                state["generate_clicks"] += 1
                            elif cname == "下载媒体内容":
                                state["download_menu_open"] = True
                            elif cname.startswith("1080p"):
                                _make_mp4(self.driver._browser_downloads_dir / f"out_{attempt_id}.mp4", out_dur, height=1080)
                            return {"ok": True, "do_action": True, "action_attempted": True, "bbox": ctrl["bbox"]}
                    raise AssertionError(f"Unexpected atspi args: {args!r}")

                def fake_click_bbox(bbox: list[int], *, not_submitted: bool) -> None:
                    if bbox == [300, 50, 200, 120]:
                        state["route"] = "edit_source"
                    elif bbox == [560, 50, 200, 120]:
                        state["route"] = "edit_new"

                def fake_paste(text: str, *, not_submitted: bool = True) -> None:
                    state["prompt"] = text

                req = UiSubmitRequest(
                    attempt_id=attempt_id,
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt=prompt,
                    parameters={
                        "durationSeconds": 5,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "videoMode": vmode,
                        "sourceVideoSha256": src_sha,
                    },
                    output_count=1,
                    quote_id=f"qt-{attempt_id}",
                    max_credits=24,
                    unit=VIDEO_CREDIT_UNIT,
                    image_paths=(),
                    output_dir=self.driver._media_root / attempt_id / "raw",
                    source_video_path=staged_src,
                )
                with (
                    mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
                    mock.patch.object(self.driver, "_click_bbox", side_effect=fake_click_bbox),
                    mock.patch.object(self.driver, "_move_mouse", return_value=None),
                    mock.patch.object(self.driver, "_paste_text", side_effect=fake_paste),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    if not expect_ok:
                        with self.assertRaises(UiDriverError) as err:
                            self.driver.submit(req)
                        self.assertEqual((err.exception.code, err.exception.not_submitted), ("PRICE_EXCEEDED", True))
                        self.assertEqual(state["generate_clicks"], 0)
                        # 提交前失败后自动通过「完成场景编辑」退出回网格并清理临时源视频
                        self.assertEqual(state["finish_edit_clicks"], 1)
                        self.assertEqual(state["route"], "grid")
                        self.assertFalse(input_dir.exists())
                        continue

                    sub_res = self.driver.submit(req)
                    self.assertEqual(sub_res.state, "submitted")
                    self.assertEqual(state["generate_clicks"], 1)
                    self.assertFalse(input_dir.exists())

                    saved_meta = self.driver._load_attempt_meta(attempt_id)
                    # 必须同时排除旧卡和刚上传的源视频网格卡，绝不把原片当新成品下载
                    self.assertIn("tile-existing00000001-1", saved_meta["pre_click_card_ids"])
                    self.assertIn(uploaded_tile_id, saved_meta["pre_click_card_ids"])
                    self.assertEqual(saved_meta["source_asset_id"], "src-asset-1")

                    # 仍在原视频详情页时 query 严禁下载原视频，且重复 submit 只能转只读 query（0 次重复点击）
                    q_req = UiQueryRequest(
                        attempt_id=attempt_id,
                        channel="flow_video",
                        unit=VIDEO_CREDIT_UNIT,
                        model_id="omni-flash-1.2",
                        parameters=req.parameters,
                        task_id=sub_res.task_id,
                        output_dir=req.output_dir,
                        meta={},
                        prompt=prompt,
                    )
                    still_src = self.driver.submit(req)
                    self.assertEqual(still_src.state, "unknown")
                    self.assertEqual(state["generate_clicks"], 1)

                    # 新成品卡出现在网格 -> 退出源片段，进入新成品页，优先下载 1080p
                    state["cards"].insert(
                        0,
                        {
                            "card_id": new_tile_id,
                            "name": new_tile_title,
                            "is_grid_tile": True,
                            "video_thumbnail": True,
                            "texts": [new_tile_title],
                            "control_indices": [],
                            "bbox": [560, 50, 200, 120],
                        },
                    )
                    done = self.driver.query(q_req)
                    self.assertEqual(done.state, "succeeded")
                    self.assertEqual(done.download_option, "1080p_zero_credits")
                    self.assertIsNotNone(done.media_path)
                    self.assertTrue(done.media_path.is_file())

    def test_uploaded_video_clip_target_and_editor_binding_exact_filename_gates(self) -> None:
        """Exact filename/binding evidence required: reject unrelated thumbnail, generic clip button, duplicate match, or spoofed editor."""
        hist_id = "tile-history000000001-1"
        other_card = {
            "card_id": "tile-other00000000002-1",
            "name": "Other project video",
            "is_grid_tile": True,
            "video_thumbnail": True,
            "texts": ["Other project video"],
            "control_indices": [],
            "bbox": [120, 80, 200, 120],
        }
        hist_card = {
            "card_id": hist_id,
            "name": "src-116-d08",
            "is_grid_tile": True,
            "video_thumbnail": True,
            "texts": ["src-116-d08"],
            "control_indices": [],
            "bbox": [20, 80, 200, 120],
        }
        exact_card = {
            "card_id": "tile-match00000000003-1",
            "name": "src-116-d08",
            "is_grid_tile": True,
            "video_thumbnail": True,
            "texts": ["src-116-d08"],
            "control_indices": [],
            "bbox": [360, 80, 200, 120],
        }
        exact_card_dup = {
            "card_id": "tile-match00000000004-1",
            "name": "src-116-d08.mp4",
            "is_grid_tile": True,
            "video_thumbnail": True,
            "texts": ["src-116-d08.mp4"],
            "control_indices": [],
            "bbox": [600, 80, 200, 120],
        }
        near_miss_card = {
            "card_id": "tile-near000000000005-1",
            "name": "src-116-d080",
            "is_grid_tile": True,
            "video_thumbnail": True,
            "texts": ["src-116-d080"],
            "control_indices": [],
            "bbox": [360, 80, 200, 120],
        }

        # 1) 唯一新增无关视频缩略图（即使全局 texts 含文件名 toast）绝不可误选
        snap_unrelated = {
            "cards": [hist_card, other_card],
            "controls": [],
            "texts": ["已上传 src-116-d08.mp4"],
        }
        self.assertIsNone(
            ui._find_uploaded_video_clip_target(
                snap_unrelated,
                pre_upload_card_ids={hist_id},
                source_filename_stem="src-116-d08",
            )
        )

        # 2) 同时出现两张新卡，其中仅一张精确匹配本次源文件名 -> 必须精准选中该卡
        snap_two_one_match = {
            "cards": [hist_card, other_card, exact_card],
            "controls": [],
            "texts": [],
        }
        picked = ui._find_uploaded_video_clip_target(
            snap_two_one_match,
            pre_upload_card_ids={hist_id},
            source_filename_stem="src-116-d08",
        )
        self.assertIsNotNone(picked)
        assert picked is not None
        self.assertEqual(picked["kind"], "card_bbox")
        self.assertEqual(picked["card_id"], exact_card["card_id"])
        self.assertEqual(picked["bbox"], exact_card["bbox"])

        # 3) 两张新增卡均精确匹配同一源文件名 -> 拒绝（返回 None 且标记 ambiguous=True）
        snap_two_exact = {
            "cards": [hist_card, exact_card, exact_card_dup],
            "controls": [],
            "texts": [],
        }
        self.assertIsNone(
            ui._find_uploaded_video_clip_target(
                snap_two_exact,
                pre_upload_card_ids={hist_id},
                source_filename_stem="src-116-d08",
            )
        )
        t_amb, is_amb = ui._inspect_uploaded_video_clip_targets(
            snap_two_exact,
            pre_upload_card_ids={hist_id},
            source_filename_stem="src-116-d08",
        )
        self.assertIsNone(t_amb)
        self.assertTrue(is_amb)

        # 4) 前缀近邻文件名（src-116-d080）与通用「选择片段 / Select clip / Select video」控件均拒选
        snap_generic = {
            "cards": [hist_card, near_miss_card],
            "controls": [
                {
                    "index": 0,
                    "role": "button",
                    "name": "选择片段",
                    "text": "选择片段",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "bbox": [40, 40, 120, 32],
                    "states": ["enabled", "sensitive", "showing", "visible"],
                },
                {
                    "index": 1,
                    "role": "button",
                    "name": "Select clip",
                    "text": "Select clip",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "bbox": [40, 80, 120, 32],
                    "states": ["enabled", "sensitive", "showing", "visible"],
                },
            ],
            "texts": [],
        }
        self.assertIsNone(
            ui._find_uploaded_video_clip_target(
                snap_generic,
                pre_upload_card_ids={hist_id},
                source_filename_stem="src-116-d08",
            )
        )

        # 5) 编辑器源片绑定校验：任意自动跳转（无匹配标题/无关标题/缺编辑器控件/已排除 asset）一律拒认
        base_controls = [
            {"index": 0, "role": "button", "name": "完成场景编辑", "text": "", "description": "", "in_grid": False, "in_menu": False, "states": ["enabled"]},
            {"index": 1, "role": "entry", "name": "可编辑文本", "text": "src-116-d08", "description": "", "in_grid": False, "in_menu": False, "states": ["enabled", "editable"]},
        ]
        ok_bound, aid, reason = ui._verify_editor_bound_to_source_video(
            {"address_url": "https://flow.google.com/project/p1/edit/a-new", "controls": base_controls, "texts": []},
            project_id="p1",
            source_filename_stem="src-116-d08",
        )
        self.assertEqual((ok_bound, aid, reason), (True, "a-new", "bound"))

        wrong_title_controls = [
            base_controls[0],
            {**base_controls[1], "text": "Other project video"},
        ]
        self.assertEqual(
            ui._verify_editor_bound_to_source_video(
                {"address_url": "https://flow.google.com/project/p1/edit/a-other", "controls": wrong_title_controls, "texts": ["src-116-d08"]},
                project_id="p1",
                source_filename_stem="src-116-d08",
            ),
            (False, "a-other", "wrong_title"),
        )
        self.assertEqual(
            ui._verify_editor_bound_to_source_video(
                {"address_url": "https://flow.google.com/project/p1/edit/a-blank", "controls": [base_controls[0]], "texts": ["src-116-d08"]},
                project_id="p1",
                source_filename_stem="src-116-d08",
            ),
            (False, "a-blank", "missing_title"),
        )
        self.assertEqual(
            ui._verify_editor_bound_to_source_video(
                {"address_url": "https://flow.google.com/project/p1/edit/a-old", "controls": base_controls, "texts": []},
                project_id="p1",
                source_filename_stem="src-116-d08",
                excluded_asset_ids={"a-old"},
            ),
            (False, "a-old", "wrong_asset"),
        )

    def test_source_video_submit_rejects_unverified_binding_and_picks_unique_match_among_two_new_cards(self) -> None:
        """Submit must refuse generate on unrelated card, duplicate match, generic button, or wrong editor; succeed only on unique verified binding."""
        scenarios = (
            ("unrelated_only", False),
            ("duplicate_exact", False),
            ("generic_select_only", False),
            ("auto_redirect_wrong_title", False),
            ("auto_redirect_missing_title", False),
            ("auto_redirect_ambiguous_with_prior_same_name", False),
            ("clicked_opens_wrong_editor", False),
            ("two_new_one_exact_match", True),
        )
        for scenario, expect_submit in scenarios:
            with self.subTest(scenario=scenario):
                attempt_id = f"att-bind-{scenario}"
                input_dir = self.driver._media_root / attempt_id / "inputs"
                src_mp4 = _make_mp4(self.root / f"src_{attempt_id}.mp4", duration_s=5, height=720)
                src_sha = sha256_file(src_mp4)
                staged_src = input_dir / f"source_edit_{src_sha[:8]}.mp4"
                staged_src.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_mp4, staged_src)

                prompt = f"去除背景路人并保持光线 {attempt_id}"
                uploaded_tile_id = "tile-" + hashlib.sha256(f"{staged_src.stem}-{scenario}".encode()).hexdigest()[:16] + "-1"
                other_tile_id = "tile-" + hashlib.sha256(f"other-{scenario}".encode()).hexdigest()[:16] + "-1"
                dup_tile_id = "tile-" + hashlib.sha256(f"dup-{scenario}".encode()).hexdigest()[:16] + "-1"

                state: dict[str, Any] = {
                    "route": "grid",
                    "dialog_open": False,
                    "dialog_path": "",
                    "popover_open": False,
                    "prompt": "",
                    "generate_clicks": 0,
                    "finish_edit_clicks": 0,
                    "clicked_bboxes": [],
                    "generic_clicks": 0,
                    "editor_title": staged_src.stem,
                    "editor_include_title": True,
                    "cards": [
                        {
                            "card_id": "tile-existing00000009-1",
                            "name": staged_src.stem if scenario == "auto_redirect_ambiguous_with_prior_same_name" else "Existing Historical Shot",
                            "is_grid_tile": True,
                            "video_thumbnail": True,
                            "texts": [staged_src.stem if scenario == "auto_redirect_ambiguous_with_prior_same_name" else "Existing Historical Shot"],
                            "control_indices": [],
                            "bbox": [50, 50, 200, 120],
                        }
                    ],
                }

                def build_snap() -> dict[str, Any]:
                    ctrls: list[dict[str, Any]] = []

                    def add(role: str, name: str, *, text: str = "", states: list[str] | None = None, in_menu: bool = False) -> int:
                        idx = len(ctrls)
                        ctrls.append(
                            {
                                "index": idx,
                                "role": role,
                                "name": name,
                                "text": text,
                                "description": "",
                                "in_grid": False,
                                "in_menu": in_menu,
                                "bbox": [40, 40 + idx * 10, 140, 32],
                                "states": ["enabled", "sensitive", "showing", "visible"] if states is None else states,
                            }
                        )
                        return idx

                    if state["route"] == "grid":
                        add("button", "在提示框中添加素材")
                        if state["popover_open"]:
                            add("menu item", "上传视频", in_menu=True)
                        if scenario == "generic_select_only" and state["dialog_path"]:
                            add("button", "选择片段")
                        return {
                            "ok": True,
                            "address_url": "https://flow.google.com/project/proj-bind-1",
                            "has_document": True,
                            "doc_busy": False,
                            "file_dialogs": ["Open File"] if state["dialog_open"] else [],
                            "texts": ["24,000 个 Google Flow 点数", staged_src.stem],
                            "controls": ctrls,
                            "cards": list(state["cards"]),
                            "history_texts": [],
                        }

                    if state["editor_include_title"]:
                        add("entry", "可编辑文本", text=state["editor_title"], states=["enabled", "sensitive", "editable", "single line", "showing", "visible"])
                    add("button", "完成场景编辑")
                    add("button", "保存快照")
                    add("button", "隐藏历史记录")
                    add("button", "添加片段")
                    add("entry", "描述如何编辑此视频…", text=state["prompt"], states=["enabled", "sensitive", "editable", "multi line", "showing", "visible"])
                    gen_states = ["enabled", "sensitive", "showing", "visible"] if state["prompt"] else ["showing", "visible"]
                    add("button", "开始生成", states=gen_states)
                    return {
                        "ok": True,
                        "address_url": "https://flow.google.com/project/proj-bind-1/edit/src-bind-asset-1",
                        "has_document": True,
                        "doc_busy": False,
                        "file_dialogs": [],
                        "texts": [
                            "24,000 个 Google Flow 点数",
                            "Model: Omni 1.2 Flash",
                            "生成将消耗",
                            "24 个点数",
                            staged_src.stem,
                        ],
                        "controls": ctrls,
                        "cards": [],
                        "history_texts": ["source uploaded clip"],
                        "video_duration_seconds": 5,
                    }

                def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
                    cmd = args[0]
                    if cmd == "snapshot":
                        return build_snap()
                    if cmd == "inspect_file_dialog":
                        if not state["dialog_open"]:
                            return {"ok": True, "found": False}
                        return {
                            "ok": True,
                            "found": True,
                            "location_entries": [{"text": state["dialog_path"], "bbox": [100, 100, 300, 30]}],
                            "open_buttons": [{"name": "Open", "bbox": [420, 100, 80, 30]}],
                            "cancel_buttons": [{"name": "Cancel", "bbox": [330, 100, 80, 30]}],
                            "error_texts": [],
                        }
                    if cmd == "file_dialog_act":
                        act = args[1]
                        if act == "set_path":
                            state["dialog_path"] = args[2]
                            return {"ok": True, "found": True, "has_entry": True, "set_ok": True, "text": args[2], "bbox": [100, 100, 300, 30]}
                        if act == "confirm":
                            state["dialog_open"] = False
                            if scenario == "unrelated_only":
                                state["cards"].insert(
                                    0,
                                    {
                                        "card_id": other_tile_id,
                                        "name": "Other project video",
                                        "is_grid_tile": True,
                                        "video_thumbnail": True,
                                        "texts": ["Other project video"],
                                        "control_indices": [],
                                        "bbox": [300, 50, 200, 120],
                                    },
                                )
                            elif scenario == "duplicate_exact":
                                state["cards"].insert(
                                    0,
                                    {
                                        "card_id": uploaded_tile_id,
                                        "name": staged_src.stem,
                                        "is_grid_tile": True,
                                        "video_thumbnail": True,
                                        "texts": [staged_src.stem],
                                        "control_indices": [],
                                        "bbox": [300, 50, 200, 120],
                                    },
                                )
                                state["cards"].insert(
                                    0,
                                    {
                                        "card_id": dup_tile_id,
                                        "name": f"{staged_src.stem}.mp4",
                                        "is_grid_tile": True,
                                        "video_thumbnail": True,
                                        "texts": [f"{staged_src.stem}.mp4"],
                                        "control_indices": [],
                                        "bbox": [520, 50, 200, 120],
                                    },
                                )
                            elif scenario == "auto_redirect_wrong_title":
                                state["route"] = "editor"
                                state["editor_title"] = "Other project video"
                            elif scenario == "auto_redirect_missing_title":
                                state["route"] = "editor"
                                state["editor_include_title"] = False
                            elif scenario == "auto_redirect_ambiguous_with_prior_same_name":
                                state["route"] = "editor"
                                state["editor_title"] = staged_src.stem
                            elif scenario in ("clicked_opens_wrong_editor", "two_new_one_exact_match"):
                                state["cards"].insert(
                                    0,
                                    {
                                        "card_id": other_tile_id,
                                        "name": "Other project video",
                                        "is_grid_tile": True,
                                        "video_thumbnail": True,
                                        "texts": ["Other project video"],
                                        "control_indices": [],
                                        "bbox": [300, 50, 200, 120],
                                    },
                                )
                                state["cards"].insert(
                                    0,
                                    {
                                        "card_id": uploaded_tile_id,
                                        "name": staged_src.stem,
                                        "is_grid_tile": True,
                                        "video_thumbnail": True,
                                        "texts": [staged_src.stem],
                                        "control_indices": [],
                                        "bbox": [520, 50, 200, 120],
                                    },
                                )
                            return {"ok": True, "found": True, "do_action": True}
                        if act == "cancel":
                            state["dialog_open"] = False
                            return {"ok": True, "found": True, "do_action": True}
                    if cmd == "act":
                        idx = int(args[1])
                        mode = args[2]
                        snap = build_snap()
                        ctrl = snap["controls"][idx]
                        cname = ctrl["name"]
                        if mode == "focus":
                            return {"ok": True, "focused": True, "has_draft": bool(state["prompt"]), "name": cname, "bbox": ctrl["bbox"]}
                        if mode == "click":
                            if cname == "在提示框中添加素材":
                                state["popover_open"] = True
                            elif cname == "上传视频":
                                state["popover_open"] = False
                                state["dialog_open"] = True
                            elif cname == "选择片段":
                                state["generic_clicks"] += 1
                            elif cname == "完成场景编辑":
                                state["finish_edit_clicks"] += 1
                                state["route"] = "grid"
                            elif cname == "开始生成":
                                state["generate_clicks"] += 1
                            return {"ok": True, "do_action": True, "action_attempted": True, "bbox": ctrl["bbox"]}
                    raise AssertionError(f"Unexpected atspi args: {args!r}")

                def fake_click_bbox(bbox: list[int], *, not_submitted: bool) -> None:
                    state["clicked_bboxes"].append(list(bbox))
                    if bbox == [520, 50, 200, 120]:
                        state["route"] = "editor"
                        if scenario == "clicked_opens_wrong_editor":
                            state["editor_title"] = "Other project video"

                def fake_paste(text: str, *, not_submitted: bool = True) -> None:
                    state["prompt"] = text

                req = UiSubmitRequest(
                    attempt_id=attempt_id,
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt=prompt,
                    parameters={
                        "durationSeconds": 5,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "videoMode": "edit",
                        "sourceVideoSha256": src_sha,
                    },
                    output_count=1,
                    quote_id=f"qt-{attempt_id}",
                    max_credits=24,
                    unit=VIDEO_CREDIT_UNIT,
                    image_paths=(),
                    output_dir=self.driver._media_root / attempt_id / "raw",
                    source_video_path=staged_src,
                )
                with (
                    mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
                    mock.patch.object(self.driver, "_click_bbox", side_effect=fake_click_bbox),
                    mock.patch.object(self.driver, "_move_mouse", return_value=None),
                    mock.patch.object(self.driver, "_paste_text", side_effect=fake_paste),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    if not expect_submit:
                        with self.assertRaises(UiDriverError) as err:
                            self.driver.submit(req)
                        self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                        self.assertEqual(state["generate_clicks"], 0)
                        self.assertEqual(state["generic_clicks"], 0)
                        if scenario != "clicked_opens_wrong_editor":
                            self.assertEqual(state["clicked_bboxes"], [])
                        else:
                            self.assertEqual(state["clicked_bboxes"], [[520, 50, 200, 120]])
                            self.assertEqual(state["finish_edit_clicks"], 1)
                        self.assertFalse(input_dir.exists())
                    else:
                        res = self.driver.submit(req)
                        self.assertEqual(res.state, "submitted")
                        self.assertEqual(state["clicked_bboxes"][0], [520, 50, 200, 120])
                        self.assertNotIn([300, 50, 200, 120], state["clicked_bboxes"])
                        self.assertNotIn([50, 50, 200, 120], state["clicked_bboxes"])
                        self.assertEqual(state["generate_clicks"], 1)
                        self.assertFalse(input_dir.exists())
                        saved_meta = self.driver._load_attempt_meta(attempt_id)
                        self.assertEqual(saved_meta["source_asset_id"], "src-bind-asset-1")
                        self.assertIn(uploaded_tile_id, saved_meta["pre_click_card_ids"])


class FlowHistoricalRecoveryAndHdPriorityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.4,
        )

    def test_x1_video_quote_stops_when_page_lacks_x1_switcher_and_reports_fixed_x2(self) -> None:
        """New x1 video quote must stop (CAPABILITY_UNAVAILABLE) if page reports fixed x2+ with no x1 switcher."""
        fixed_x2_inline_snap = {
            "ok": True,
            "address_url": "https://flow.google.com/project/fixed-x2-proj",
            "has_document": True,
            "doc_busy": False,
            "file_dialogs": [],
            "texts": [
                "Model: Omni 1.2 Flash",
                "8s",
                "2 outputs",
                "This generation will cost 48 credits",
                "1,000 credits remaining",
            ],
            "controls": [
                {
                    "index": 0,
                    "role": "entry",
                    "name": "Describe the video",
                    "text": "",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "states": ["enabled", "sensitive", "editable", "multi line", "showing", "visible"],
                }
            ],
            "cards": [],
        }
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=fixed_x2_inline_snap):
            with self.assertRaises(UiDriverError) as err_inline:
                self.driver.quote(
                    UiQuoteRequest(
                        channel="flow_video",
                        model_id="omni-flash-1.2",
                        prompt="固定两份拦截测试",
                        parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                        output_count=1,
                    )
                )
        self.assertEqual((err_inline.exception.code, err_inline.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

        # 弹层无 x1/x2 切换组但触发器摘要固定报 x2 -> 同样明确拒绝，绝不静默丢弃第二份
        fixed_x2_popover = {
            "ok": True,
            "address_url": "https://flow.google.com/project/fixed-x2-pop",
            "has_document": True,
            "doc_busy": False,
            "file_dialogs": [],
            "texts": ["时长", "8 秒", "时长 8 秒 生成将消耗", "48 个点数", "1,000 个 Google Flow 点数"],
            "controls": [
                {
                    "index": 0, "role": "button", "name": "设置触发器", "text": "Omni 1.2 Flash 8 秒 x2",
                    "description": "", "in_grid": False, "in_menu": False,
                    "states": ["enabled", "sensitive", "showing", "visible"],
                },
                {
                    "index": 1, "role": "radio button", "name": "视频", "text": "视频",
                    "description": "", "in_grid": False, "in_menu": False,
                    "states": ["enabled", "sensitive", "checked", "showing", "visible"],
                },
                {
                    "index": 2, "role": "radio button", "name": "16:9", "text": "16:9",
                    "description": "", "in_grid": False, "in_menu": False,
                    "states": ["enabled", "sensitive", "checked", "showing", "visible"],
                },
                {
                    "index": 3, "role": "radio button", "name": "720p", "text": "720p",
                    "description": "", "in_grid": False, "in_menu": False,
                    "states": ["enabled", "sensitive", "checked", "showing", "visible"],
                },
                {
                    "index": 4, "role": "button", "name": "选择模型系列", "text": "Omni 1.2 Flash",
                    "description": "", "in_grid": False, "in_menu": False,
                    "states": ["enabled", "sensitive", "showing", "visible"],
                },
            ],
            "cards": [],
        }
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=fixed_x2_popover),
            mock.patch.object(self.driver, "_select_model_from_family_menu", return_value=(fixed_x2_popover, "Omni 1.2 Flash")),
            mock.patch.object(self.driver, "_close_settings_popover", return_value=fixed_x2_popover),
        ):
            with self.assertRaises(UiDriverError) as err_pop:
                self.driver.quote(
                    UiQuoteRequest(
                        channel="flow_video",
                        model_id="omni-flash-1.2",
                        prompt="弹层固定两份拦截",
                        parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                        output_count=1,
                    )
                )
        self.assertEqual((err_pop.exception.code, err_pop.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

        # 音乐渠道不受视频 x1 限制影响（保持原多份报价行为）
        music_x2_snap = {
            "ok": True,
            "address_url": "https://www.flowmusic.app/",
            "has_document": True,
            "doc_busy": False,
            "file_dialogs": [],
            "texts": ["Model: Lyria", "2 outputs", "500 credits remaining"],
            "controls": [
                {
                    "index": 0, "role": "button", "name": "Generate - 10 credits", "text": "Generate - 10 credits",
                    "description": "", "in_grid": False, "in_menu": False,
                    "states": ["enabled", "sensitive", "showing", "visible"],
                }
            ],
            "cards": [],
        }
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=music_x2_snap):
            q_music = self.driver.quote(
                UiQuoteRequest(
                    channel="flow_music",
                    model_id="flow-lyria",
                    prompt="Warm acoustic sunrise",
                    parameters={"format": "mp3"},
                    output_count=1,
                )
            )
        self.assertEqual((q_music.output_count, q_music.credits), (2, 10))

    def test_historical_bound_card_recovery_1080p_priority_legacy_compat_and_anti_spoofing(self) -> None:
        """Verify bound historical recovery across projects/overlays, 1080p priority, legacy 720p compat, and low-res anti-spoof."""
        prompt = "Sunlit ceramic mug on walnut desk with morning steam"
        expected_tile = ui._video_tile_id(prompt)
        bound_title = "Ceramic Mug Morning Steam"
        bound_tile = "tile-" + hashlib.sha256(bound_title.encode()).hexdigest()[:16] + "-1"
        newer_title = "Ceramic Mug Morning Steam v2"
        newer_tile = "tile-" + hashlib.sha256(newer_title.encode()).hexdigest()[:16] + "-1"
        project_id = "proj-hist-1"

        back_btn = {
            "index": 1, "role": "button", "name": "完成场景编辑", "text": "", "description": "",
            "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive", "showing", "visible"],
        }
        dl_btn = {
            "index": 2, "role": "button", "name": "下载媒体内容", "text": "", "description": "",
            "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive", "showing", "visible"],
        }
        title_entry = {
            "index": 3, "role": "entry", "name": "可编辑文本", "text": bound_title, "description": "",
            "in_grid": False, "in_menu": False, "states": ["enabled", "sensitive", "editable", "single line", "showing", "visible"],
        }
        orig_item = _menu_item("720p 原始尺寸", index=10)
        hd_item = _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=11)
        four_k = _menu_item("4K 已高清重塑 · 消耗 75 个点数", index=12)

        # 1) 本人已绑定 project/task 的历史结果卡：当前停在他人/其他镜头编辑页，退出后忽略排在前面的更新相似标题卡，精准取回 1080p_credits
        att_hd = "att-hist-1080p"
        self.driver._save_attempt_meta(
            att_hd,
            {
                "attempt_id": att_hd,
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "output_count": 1,
                "submitted": True,
                "project_id": project_id,
                "verified_asset_id": "asset-hist-A",
                "verified_tile_id": bound_tile,
                "expected_tile_id": expected_tile,
                "task_id": expected_tile,
                "is_grid_tile": True,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [],
                "duration_seconds": 15,
                "hd_max_credits": 5,
                "credits_quoted": 60,
                "observed_balance_before": 1200,
                "staged_media_path": None,
            },
        )
        other_detail = {
            "address_url": f"https://flow.google.com/project/{project_id}/edit/other-asset-99",
            "texts": ["1,140 个 Google Flow 点数"],
            "controls": [back_btn],
            "cards": [],
            "history_texts": ["Unrelated prompt"],
            "video_duration_seconds": 15,
        }
        grid_with_newer = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "texts": ["1,140 个 Google Flow 点数"],
            "controls": [],
            "cards": [
                {"card_id": newer_tile, "name": newer_title, "is_grid_tile": True, "video_thumbnail": True, "bbox": [10, 10, 200, 120], "texts": [newer_title], "control_indices": []},
                {"card_id": bound_tile, "name": bound_title, "is_grid_tile": True, "video_thumbnail": True, "bbox": [240, 10, 200, 120], "texts": [bound_title], "control_indices": []},
            ],
            "history_texts": [],
        }
        detail_closed = {
            "address_url": f"https://flow.google.com/project/{project_id}/edit/asset-hist-A",
            "texts": ["1,140 个 Google Flow 点数"],
            "controls": [back_btn, dl_btn, title_entry],
            "cards": [],
            "history_texts": [prompt],
            "video_duration_seconds": 15,
        }
        detail_menu = {
            **detail_closed,
            "controls": [back_btn, title_entry, orig_item, hd_item, four_k],
        }
        clicked_names: list[str] = []
        clicked_boxes: list[list[int]] = []

        def fake_click(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
            clicked_names.append(str(ctrl["name"]))
            if ctrl["name"] == hd_item["name"]:
                _make_mp4(self.driver._browser_downloads_dir / "hist_1080p.mp4", 15, height=1080)

        snaps = iter([grid_with_newer, detail_closed, detail_menu])
        req_hd = UiQueryRequest(
            attempt_id=att_hd,
            channel="flow_video",
            unit=VIDEO_CREDIT_UNIT,
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
            task_id=expected_tile,
            output_dir=self.driver._media_root / att_hd / "raw",
            meta={},
            prompt=prompt,
        )
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=other_detail),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
            mock.patch.object(self.driver, "_move_mouse", return_value=None),
            mock.patch.object(self.driver, "_click_bbox", side_effect=lambda b, *, not_submitted: clicked_boxes.append(b)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_click),
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=grid_with_newer),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(1135, grid_with_newer)),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_hd = self.driver.query(req_hd)
        self.assertEqual(res_hd.state, "succeeded")
        self.assertEqual(res_hd.download_option, "1080p_credits")
        self.assertEqual(res_hd.download_balance_before, 1140)
        self.assertEqual(res_hd.observed_balance_after, 1135)
        self.assertEqual(clicked_boxes, [[240, 10, 200, 120]])
        self.assertEqual(clicked_names, ["完成场景编辑", "下载媒体内容", "1080p 已高清重塑 · 消耗 5 个点数"])

        # 2) 旧历史单（缺省 hdMaxCredits）：绝不点击收费 1080p，兼容回退 720p_original
        att_legacy = "att-hist-legacy"
        self.driver._save_attempt_meta(
            att_legacy,
            {
                "attempt_id": att_legacy,
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "output_count": 1,
                "submitted": True,
                "project_id": project_id,
                "verified_asset_id": "asset-hist-A",
                "verified_tile_id": bound_tile,
                "expected_tile_id": expected_tile,
                "task_id": expected_tile,
                "is_grid_tile": True,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [],
                "duration_seconds": 15,
                "hd_max_credits": None,
                "staged_media_path": None,
            },
        )
        legacy_clicks: list[str] = []

        def click_legacy(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
            legacy_clicks.append(str(ctrl["name"]))
            if ctrl["name"] == orig_item["name"]:
                _make_mp4(self.driver._browser_downloads_dir / "hist_legacy_720p.mp4", 15, height=720)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=detail_menu),
            mock.patch.object(self.driver, "_click_control", side_effect=click_legacy),
            mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=grid_with_newer),
            mock.patch.object(ui.time, "sleep"),
        ):
            res_leg = self.driver.query(
                UiQueryRequest(
                    attempt_id=att_legacy,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=expected_tile,
                    output_dir=self.driver._media_root / att_legacy / "raw",
                    meta={},
                    prompt=prompt,
                )
            )
        self.assertEqual((res_leg.state, res_leg.download_option), ("succeeded", "720p_original"))
        self.assertEqual(legacy_clicks, ["720p 原始尺寸"])

        # 3) 防低清冒充 1080p：点中 1080p_credits 但实际落地 1280x720 -> 绝不报 1080p_credits，诚实降记 720p_original；落地 640x360 -> 拒收 MEDIA_UNAVAILABLE
        if shutil.which("ffprobe"):
            att_spoof720 = "att-hd-spoof-720"
            self.driver._save_attempt_meta(
                att_spoof720,
                {
                    "attempt_id": att_spoof720,
                    "channel": "flow_video",
                    "model_id": "omni-flash-1.2",
                    "output_count": 1,
                    "submitted": True,
                    "project_id": project_id,
                    "verified_asset_id": "asset-hist-A",
                    "verified_tile_id": bound_tile,
                    "expected_tile_id": expected_tile,
                    "task_id": expected_tile,
                    "is_grid_tile": True,
                    "pre_click_cards_observed": True,
                    "pre_click_card_ids": [],
                    "duration_seconds": 15,
                    "hd_max_credits": 5,
                    "staged_media_path": None,
                },
            )
            with (
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=detail_menu),
                mock.patch.object(
                    self.driver,
                    "_click_control",
                    side_effect=lambda c, *, not_submitted: _make_mp4(self.driver._browser_downloads_dir / "spoof_720.mp4", 15, height=720),
                ),
                mock.patch.object(self.driver, "_return_from_asset_detail_to_project_grid", return_value=grid_with_newer),
                mock.patch.object(ui.time, "sleep"),
            ):
                res_s720 = self.driver.query(
                    UiQueryRequest(
                        attempt_id=att_spoof720,
                        channel="flow_video",
                        unit=VIDEO_CREDIT_UNIT,
                        model_id="omni-flash-1.2",
                        parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                        task_id=expected_tile,
                        output_dir=self.driver._media_root / att_spoof720 / "raw",
                        meta={},
                        prompt=prompt,
                    )
                )
            self.assertEqual(res_s720.state, "succeeded")
            self.assertEqual(res_s720.download_option, "720p_original")
            saved_s720 = self.driver._load_attempt_meta(att_spoof720)
            self.assertTrue(saved_s720["hd_delivery_downgraded"])
            self.assertEqual(saved_s720["hd_download_attempt"]["code"], "1080p_credits")
            self.assertEqual(saved_s720["download_facts"]["height"], 720)

            att_spoof360 = "att-hd-spoof-360"
            self.driver._save_attempt_meta(
                att_spoof360,
                {
                    **self.driver._load_attempt_meta(att_legacy),
                    "attempt_id": att_spoof360,
                    "hd_max_credits": 5,
                    "staged_media_path": None,
                    "downloaded_tile_ids": [],
                    "download_sha256": None,
                },
            )
            with (
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=detail_menu),
                mock.patch.object(
                    self.driver,
                    "_click_control",
                    side_effect=lambda c, *, not_submitted: _make_mp4(self.driver._browser_downloads_dir / "spoof_360.mp4", 15, height=360),
                ),
                mock.patch.object(ui.time, "sleep"),
            ):
                with self.assertRaises(UiDriverError) as err_360:
                    self.driver.query(
                        UiQueryRequest(
                            attempt_id=att_spoof360,
                            channel="flow_video",
                            unit=VIDEO_CREDIT_UNIT,
                            model_id="omni-flash-1.2",
                            parameters={"durationSeconds": 15, "hdMaxCredits": 5, "outputCount": 1},
                            task_id=expected_tile,
                            output_dir=self.driver._media_root / att_spoof360 / "raw",
                            meta={},
                            prompt=prompt,
                        )
                    )
            self.assertEqual(err_360.exception.code, "MEDIA_UNAVAILABLE")
            self.driver._pending_video_path.unlink(missing_ok=True)

    def test_new_ui_multi_candidate_similar_title_missing_bound_and_global_settings_never_misclaim(self) -> None:
        """Verify x1 historical recovery refuses ambiguous new-UI candidates, similar titles, missing bound cards, and overlays."""
        prompt = "Rain over quiet Kyoto alleyway at dusk"
        expected_tile = ui._video_tile_id(prompt)
        project_id = "proj-safe-1"
        cand_a_title = "Kyoto Alleyway Rain"
        cand_a_id = "tile-" + hashlib.sha256(cand_a_title.encode()).hexdigest()[:16] + "-1"
        cand_b_title = "Kyoto Alleyway Rain Take 2"
        cand_b_id = "tile-" + hashlib.sha256(cand_b_title.encode()).hexdigest()[:16] + "-1"

        # 1) 单份 x1 任务已改名且新 UI 网格出现 2 张新候选（均非 bound_id）-> 零点击拒绝，绝不猜选第一张！
        att_x1 = "att-x1-ambig"
        self.driver._save_attempt_meta(
            att_x1,
            {
                "attempt_id": att_x1,
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "output_count": 1,
                "submitted": True,
                "project_id": project_id,
                "expected_tile_id": expected_tile,
                "task_id": expected_tile,
                "is_grid_tile": True,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [],
                "duration_seconds": 15,
                "staged_media_path": None,
            },
        )
        ambig_grid = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "texts": [],
            "controls": [],
            "cards": [
                {"card_id": cand_b_id, "name": cand_b_title, "is_grid_tile": True, "video_thumbnail": True, "bbox": [10, 10, 200, 120], "texts": [cand_b_title], "control_indices": []},
                {"card_id": cand_a_id, "name": cand_a_title, "is_grid_tile": True, "video_thumbnail": True, "bbox": [240, 10, 200, 120], "texts": [cand_a_title], "control_indices": []},
            ],
            "history_texts": [],
        }
        req_x1 = UiQueryRequest(
            attempt_id=att_x1,
            channel="flow_video",
            unit=VIDEO_CREDIT_UNIT,
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "outputCount": 1},
            task_id=expected_tile,
            output_dir=self.driver._media_root / att_x1 / "raw",
            meta={},
            prompt=prompt,
        )
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=ambig_grid),
            mock.patch.object(self.driver, "_click_bbox") as click_box,
            mock.patch.object(self.driver, "_click_control") as click_ctrl,
        ):
            res_ambig = self.driver.query(req_x1)
        self.assertEqual(res_ambig.state, "unknown")
        click_box.assert_not_called()
        click_ctrl.assert_not_called()

        # 2) 已绑定历史卡片丢失，网格仅剩相似标题的“最新一张” -> 零点击拒绝
        att_missing = "att-hist-missing"
        self.driver._save_attempt_meta(
            att_missing,
            {
                "attempt_id": att_missing,
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "output_count": 1,
                "submitted": True,
                "project_id": project_id,
                "verified_asset_id": "asset-orig-gone",
                "verified_tile_id": cand_a_id,
                "expected_tile_id": expected_tile,
                "task_id": expected_tile,
                "is_grid_tile": True,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [],
                "duration_seconds": 15,
                "staged_media_path": None,
            },
        )
        only_similar_latest = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "texts": [],
            "controls": [],
            "cards": [
                {"card_id": cand_b_id, "name": cand_b_title, "is_grid_tile": True, "video_thumbnail": True, "bbox": [10, 10, 200, 120], "texts": [cand_b_title], "control_indices": []},
            ],
            "history_texts": [],
        }
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=only_similar_latest),
            mock.patch.object(self.driver, "_click_bbox") as click_box2,
            mock.patch.object(self.driver, "_click_control") as click_ctrl2,
        ):
            res_missing = self.driver.query(
                UiQueryRequest(
                    attempt_id=att_missing,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=expected_tile,
                    output_dir=self.driver._media_root / att_missing / "raw",
                    meta={},
                    prompt=prompt,
                )
            )
        self.assertEqual(res_missing.state, "unknown")
        click_box2.assert_not_called()
        click_ctrl2.assert_not_called()

        # 3) 全局设置打开（使用新的 Flow 智能体）或文件对话框打开 -> 恢复安全暂停，零点击
        for overlay_snap in (
            {**only_similar_latest, "texts": ["使用新的 Flow 智能体"]},
            {**only_similar_latest, "file_dialogs": ["Open File"]},
        ):
            with (
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=overlay_snap),
                mock.patch.object(self.driver, "_click_bbox") as click_ov,
                mock.patch.object(self.driver, "_click_control") as ctrl_ov,
            ):
                res_ov = self.driver.query(req_x1)
            self.assertEqual(res_ov.state, "unknown")
            click_ov.assert_not_called()
            ctrl_ov.assert_not_called()

        # 4) 详情页历史提示词相似但不完全一致（他人/他单） -> 零下载点击
        single_grid = {
            "address_url": f"https://flow.google.com/project/{project_id}",
            "texts": [],
            "controls": [],
            "cards": [
                {"card_id": cand_a_id, "name": cand_a_title, "is_grid_tile": True, "video_thumbnail": True, "bbox": [10, 10, 200, 120], "texts": [cand_a_title], "control_indices": []},
            ],
            "history_texts": [],
        }
        similar_prompt_detail = {
            "address_url": f"https://flow.google.com/project/{project_id}/edit/other-user-asset",
            "texts": [],
            "controls": [
                {"index": 0, "role": "entry", "name": "可编辑文本", "text": cand_a_title, "states": ["enabled", "editable"]},
                {"index": 1, "role": "button", "name": "下载媒体内容", "text": "", "states": ["enabled", "sensitive"]},
            ],
            "cards": [],
            "history_texts": [prompt + " with red umbrella"],
            "video_duration_seconds": 15,
        }
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=single_grid),
            mock.patch.object(self.driver, "_snapshot", return_value=similar_prompt_detail),
            mock.patch.object(self.driver, "_move_mouse", return_value=None),
            mock.patch.object(self.driver, "_click_bbox", return_value=None),
            mock.patch.object(self.driver, "_click_control") as click_dl,
            mock.patch.object(ui.time, "sleep"),
        ):
            res_sim = self.driver.query(req_x1)
        self.assertEqual(res_sim.state, "unknown")
        click_dl.assert_not_called()


class FlowSourceVideoDurationAndRealAtspiHdTests(unittest.TestCase):
    """Unified source-video duration & HD budget tests exercising the REAL compiled `_ATSPI_HELPER_SCRIPT`."""

    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.4,
            hd_fallback_wait_s=1.0,
        )

    def _seed_verified_source_task(
        self,
        *,
        attempt_id: str,
        project_id: str,
        asset_id: str,
        prompt: str,
        video_mode: str,
        request_duration_s: int,
        hd_max_credits: int | None,
        source_duration_ms: int | None = None,
        source_sha: str = "a" * 64,
    ) -> tuple[str, UiQueryRequest]:
        tile_id = ui._video_tile_id(prompt)
        meta: dict[str, Any] = {
            "attempt_id": attempt_id,
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "output_count": 1,
            "submitted": True,
            "credits_quoted": 60 if request_duration_s > 8 else 24,
            "observed_balance_before": 1000,
            "pre_click_card_ids": ["tile-preexisting00001-1"],
            "pre_click_cards_observed": True,
            "duration_seconds": request_duration_s,
            "expected_tile_id": tile_id,
            "task_id": tile_id,
            "verified_tile_id": tile_id,
            "verified_asset_id": asset_id,
            "is_grid_tile": True,
            "project_id": project_id,
            "video_mode": video_mode,
            "source_video_sha256": source_sha,
            "source_asset_id": "src-uploaded-asset-0",
            "hd_max_credits": hd_max_credits,
        }
        if source_duration_ms is not None:
            meta["source_duration_ms"] = source_duration_ms
        self.driver._save_attempt_meta(attempt_id, meta)
        params: dict[str, Any] = {
            "durationSeconds": request_duration_s,
            "aspectRatio": "16:9",
            "resolution": "720p",
            "audioMode": "native",
            "outputCount": 1,
            "videoMode": video_mode,
            "sourceVideoSha256": source_sha,
        }
        if hd_max_credits is not None:
            params["hdMaxCredits"] = hd_max_credits
        req = UiQueryRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            unit=VIDEO_CREDIT_UNIT,
            model_id="omni-flash-1.2",
            parameters=params,
            task_id=tile_id,
            output_dir=self.driver._media_root / attempt_id / "raw",
            meta={},
            prompt=prompt,
        )
        return f"flow.google.com/project/{project_id}/edit/{asset_id}", req

    def _run_real_atspi_query(
        self,
        *,
        desktop: _FakeAtspiDesktop,
        req: UiQueryRequest,
    ) -> UiTaskResult:
        def _real_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            rc, payload = desktop.run(*args)
            if rc != 0:
                raise ui.UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
            return payload

        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_run_atspi", side_effect=_real_atspi),
            mock.patch.object(ui.time, "sleep"),
        ):
            return self.driver.query(req)

    def test_15s_to_23s_extend_real_atspi_helper_5credits_overpriced_unpriced_and_fallback(self) -> None:
        """15s->23s extend with hdMaxCredits=5: 5-credit HD clicks 1080p; overpriced or unpriced falls back to 720p_original through REAL AT-SPI helper."""
        cases = (
            ("priced_5_credits", "1080p 已高清重塑 · 消耗 5 个点数", "1080p_credits", 1080, "1080p 已高清重塑 · 消耗 5 个点数"),
            ("overpriced_13_credits", "1080p 已高清重塑 · 消耗 13 个点数", "720p_original", 720, "720p 原始尺寸"),
            ("unpriced_bare_1080p", "1080p 已高清重塑", "720p_original", 720, "720p 原始尺寸"),
        )
        for case_name, hd_label, expected_option, expected_height, expected_clicked in cases:
            with self.subTest(case=case_name):
                attempt_id = f"att-ext-23s-{case_name}"
                prompt = f"延续街道雨景镜头至 23 秒 {case_name}"
                editor_path, req = self._seed_verified_source_task(
                    attempt_id=attempt_id,
                    project_id="proj-ext23",
                    asset_id=f"asset-ext-{case_name}",
                    prompt=prompt,
                    video_mode="extend",
                    request_duration_s=15,
                    hd_max_credits=5,
                    source_duration_ms=15_000,
                )
                desktop = _FakeAtspiDesktop(
                    address_url=f"https://{editor_path}",
                    duration_str="00:23:00",
                    with_file_dialog=False,
                    history_prompt=prompt,
                    balance_text="1,000 个 Google Flow 点数",
                )
                out_name = f"ext23_{case_name}.mp4"

                def _drop(h: int, name: str = out_name) -> None:
                    _make_mp4(self.driver._browser_downloads_dir / name, duration_s=23, height=h)

                menu_nodes = [
                    desktop._node("menu item", "720p 原始尺寸", text="720p 原始尺寸", on_action=lambda: _drop(720)),
                    desktop._node("menu item", hd_label, text=hd_label, on_action=lambda: _drop(1080)),
                ]

                def _open_menu(nodes: list[Any] = menu_nodes) -> None:
                    desktop._menu_items = list(nodes)
                    desktop._rebuild()

                desktop._extra_doc_children = [
                    desktop._node("button", "下载媒体内容", text="下载媒体内容", on_action=_open_menu)
                ]
                desktop._rebuild()

                # 端到端走真实 _prepare_video_download -> _click_control -> 真实编译后的 _ATSPI_HELPER_SCRIPT
                res = self._run_real_atspi_query(desktop=desktop, req=req)
                self.assertEqual(res.state, "succeeded")
                self.assertEqual(res.download_option, expected_option)
                self.assertIsNotNone(res.media_path)
                assert res.media_path is not None
                facts = verify_media_file(pathlib.Path(res.media_path), "video")
                self.assertEqual(min(int(facts["width"]), int(facts["height"])), expected_height)
                self.assertGreater(int(facts["duration_ms"]), 15_250)
                self.assertLessEqual(int(facts["duration_ms"]), 30_250)
                self.assertEqual(
                    desktop.action_log,
                    [("click", "下载媒体内容"), ("click", expected_clicked)],
                )

                # 直接向真实 _ATSPI_HELPER_SCRIPT 注入越权/超价/无价 1080p 点击意图，确认底层 helper 严格拒点。
                _, snap_menu = desktop.run("snapshot")
                idx_hd = next(c["index"] for c in snap_menu["controls"] if c.get("in_menu") and "1080p" in c.get("name", ""))
                desktop.action_log.clear()
                if case_name == "priced_5_credits":
                    bad_cap_pol = json.dumps(
                        {
                            "hd_max_credits": 6,
                            "model_id": "omni-flash-1.2",
                            "duration_seconds": 23,
                            "video_mode": "extend",
                            "source_duration_seconds": 15,
                            "allow_edit_duration": True,
                            "download_option": "1080p_credits",
                            "expected_credits": 5,
                        },
                        separators=(",", ":"),
                    )
                    _, r_bad = desktop.run("act", str(idx_hd), "click", "menu item", hd_label, editor_path, "23", bad_cap_pol)
                    self.assertFalse(r_bad["do_action"])
                    self.assertIs(r_bad["action_attempted"], False)
                    self.assertEqual(desktop.action_log, [])
                else:
                    forced_hd_pol = json.dumps(
                        {
                            "hd_max_credits": 5,
                            "model_id": "omni-flash-1.2",
                            "duration_seconds": 23,
                            "video_mode": "extend",
                            "source_duration_seconds": 15,
                            "allow_edit_duration": True,
                            "download_option": "1080p_credits",
                        },
                        separators=(",", ":"),
                    )
                    _, r_refuse = desktop.run("act", str(idx_hd), "click", "menu item", hd_label, editor_path, "23", forced_hd_pol)
                    self.assertFalse(r_refuse["do_action"])
                    self.assertIs(r_refuse["action_attempted"], False)
                    self.assertEqual(desktop.action_log, [])

        # 额外验证：15s->23s 高清下载卡住超时后的免单 720p 兜底同样经真实 _ATSPI_HELPER_SCRIPT 放行 720p_original。
        fb_attempt = "att-ext-23s-stalled-fb"
        fb_prompt = "延伸 23 秒高清卡顿兜底原片"
        fb_editor, fb_req = self._seed_verified_source_task(
            attempt_id=fb_attempt,
            project_id="proj-extfb",
            asset_id="asset-ext-fb",
            prompt=fb_prompt,
            video_mode="extend",
            request_duration_s=15,
            hd_max_credits=5,
            source_duration_ms=15_000,
        )
        fb_desktop = _FakeAtspiDesktop(
            address_url=f"https://{fb_editor}",
            duration_str="00:23:00",
            with_file_dialog=False,
            history_prompt=fb_prompt,
            balance_text="1,000 个 Google Flow 点数",
        )
        fb_menu = [
            fb_desktop._node("menu item", "720p 原始尺寸", text="720p 原始尺寸"),
            fb_desktop._node("menu item", "1080p 已高清重塑 · 消耗 5 个点数", text="1080p 已高清重塑 · 消耗 5 个点数"),
        ]
        fb_desktop._menu_items = fb_menu
        fb_desktop._rebuild()
        pending = {
            "attempt_id": fb_attempt,
            "editor": fb_editor,
            "name": "1080p 已高清重塑 · 消耗 5 个点数",
            "download_option": {"name": "1080p 已高清重塑 · 消耗 5 个点数", "tier": "1080p", "pricing": "explicit_credits", "code": "1080p_credits"},
            "download_balance_before": 1000,
            "started_at": ui.time.time() - 60.0,
            "before": {},
            "capture_sha256": None,
        }
        self.driver._save_private_json(self.driver._pending_video_path, pending)
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_run_atspi", side_effect=lambda *a, **kw: fb_desktop.run(*a)[1]),
            mock.patch.object(ui.time, "sleep"),
        ):
            fb_next = self.driver._try_fallback_stalled_hd_to_720p(
                attempt_id=fb_attempt,
                editor=fb_editor,
                verified_prompt=fb_prompt,
                pending=pending,
                before={},
                output_dir=fb_req.output_dir,
                editor_meta=None,
            )
        self.assertIsNotNone(fb_next)
        self.assertEqual(fb_desktop.action_log, [("click", "720p 原始尺寸")])

    def test_10s_edit_and_non_integer_source_duration_real_atspi_and_legacy_compat(self) -> None:
        """10s edit (hdMaxCredits<=0), 9.6s non-integer edit (editor floors to 9s), and legacy meta without source_duration_ms."""
        self.assertEqual(ui.source_video_request_duration_seconds(400), 1)
        self.assertEqual(ui.source_video_request_duration_seconds(9_500), 10)
        self.assertEqual(ui.source_video_request_duration_seconds(9_600), 10)
        self.assertEqual(ui.source_video_request_duration_seconds(10_499), 10)
        self.assertEqual(ui.source_video_request_duration_seconds(10_500), 11)
        self.assertEqual(ui.source_video_request_duration_seconds(15_100), 15)

        # 1) 10s edit: hdMaxCredits=1 在 quote/submit 均拒收；源片时长与 durationSeconds 不一致在 submit 拒收。
        src_5s = _make_mp4(self.root / "src_5s_mismatch.mp4", duration_s=5)
        src_5s_sha = sha256_file(src_5s)
        with self.assertRaises(UiDriverError) as q_bad_hd:
            self.driver.quote(
                UiQuoteRequest(
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt="10 秒编辑超额高清预算",
                    parameters={
                        "durationSeconds": 10,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "videoMode": "edit",
                        "sourceVideoSha256": src_5s_sha,
                        "hdMaxCredits": 1,
                    },
                    output_count=1,
                )
            )
        self.assertEqual((q_bad_hd.exception.code, q_bad_hd.exception.not_submitted), ("INVALID_INPUT", True))

        with self.assertRaises(UiDriverError) as s_mismatch:
            self.driver.submit(
                UiSubmitRequest(
                    attempt_id="att-dur-mismatch",
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt="用 5 秒片谎报 10 秒",
                    parameters={
                        "durationSeconds": 10,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "videoMode": "edit",
                        "sourceVideoSha256": src_5s_sha,
                        "hdMaxCredits": 0,
                    },
                    output_count=1,
                    quote_id="qt-mismatch",
                    max_credits=24,
                    unit=VIDEO_CREDIT_UNIT,
                    image_paths=(),
                    output_dir=self.driver._media_root / "att-dur-mismatch" / "raw",
                    source_video_path=src_5s,
                )
            )
        self.assertEqual((s_mismatch.exception.code, s_mismatch.exception.not_submitted), ("INVALID_INPUT", True))

        # 2) 10s edit + 真实 AT-SPI helper：0 点 HD 放行 1080p_zero_credits；1 点超预算回退 720p_original；无价 10s 估算 0 点放行 1080p_credits
        for case_name, hd_label, expected_opt, out_h, expected_click in (
            ("zero_hd", "1080p 已高清重塑 · 0 点", "1080p_zero_credits", 1080, "1080p 已高清重塑 · 0 点"),
            ("over_1cr", "1080p 已高清重塑 · 消耗 1 个点数", "720p_original", 720, "720p 原始尺寸"),
            ("bare_10s", "1080p 已高清重塑", "1080p_credits", 1080, "1080p 已高清重塑"),
        ):
            with self.subTest(edit10=case_name):
                attempt_id = f"att-edit10-{case_name}"
                prompt = f"10 秒源片换装 {case_name}"
                editor_path, req = self._seed_verified_source_task(
                    attempt_id=attempt_id,
                    project_id="proj-ed10",
                    asset_id=f"asset-ed10-{case_name}",
                    prompt=prompt,
                    video_mode="edit",
                    request_duration_s=10,
                    hd_max_credits=0,
                    source_duration_ms=10_000,
                )
                desktop = _FakeAtspiDesktop(
                    address_url=f"https://{editor_path}",
                    duration_str="00:10:00",
                    with_file_dialog=False,
                    history_prompt=prompt,
                    balance_text="500 个 Google Flow 点数",
                )
                out_name = f"ed10_{case_name}.mp4"
                desktop._menu_items = [
                    desktop._node("menu item", "720p 原始尺寸", text="720p 原始尺寸", on_action=lambda n=out_name: _make_mp4(self.driver._browser_downloads_dir / n, duration_s=10, height=720)),
                    desktop._node("menu item", hd_label, text=hd_label, on_action=lambda n=out_name: _make_mp4(self.driver._browser_downloads_dir / n, duration_s=10, height=1080)),
                ]
                desktop._rebuild()
                res = self._run_real_atspi_query(desktop=desktop, req=req)
                self.assertEqual(res.state, "succeeded")
                self.assertEqual(res.download_option, expected_opt)
                self.assertEqual(desktop.action_log, [("click", expected_click)])

        # 3) 非整秒 9.6s edit（请求 durationSeconds=10, hdMaxCredits=0），播放器整秒截断显示 00:09:00 且产物 9.6s -> 通过并保留真实毫秒数
        attempt_frac = "att-edit-9p6s"
        prompt_frac = "非整秒 9.6s 源片局部去杂物"
        editor_frac, req_frac = self._seed_verified_source_task(
            attempt_id=attempt_frac,
            project_id="proj-frac",
            asset_id="asset-frac-1",
            prompt=prompt_frac,
            video_mode="edit",
            request_duration_s=10,
            hd_max_credits=0,
            source_duration_ms=9_600,
        )
        desktop_frac = _FakeAtspiDesktop(
            address_url=f"https://{editor_frac}",
            duration_str="00:09:00",
            with_file_dialog=False,
            history_prompt=prompt_frac,
            balance_text="500 个 Google Flow 点数",
        )
        desktop_frac._menu_items = [
            desktop_frac._node(
                "menu item",
                "720p 原始尺寸",
                text="720p 原始尺寸",
                on_action=lambda: _make_mp4(self.driver._browser_downloads_dir / "ed9p6.mp4", duration_s=9.6, height=720, fps=25),
            ),
            desktop_frac._node("menu item", "1080p 已高清重塑 · 消耗 1 个点数", text="1080p 已高清重塑 · 消耗 1 个点数"),
        ]
        desktop_frac._rebuild()
        res_frac = self._run_real_atspi_query(desktop=desktop_frac, req=req_frac)
        self.assertEqual(res_frac.state, "succeeded")
        self.assertEqual(res_frac.download_option, "720p_original")
        assert res_frac.media_path is not None
        frac_facts = verify_media_file(pathlib.Path(res_frac.media_path), "video")
        self.assertLessEqual(abs(int(frac_facts["duration_ms"]) - 9_600), 250)

        # 4) 老任务兼容：历史 meta 无 source_duration_ms 字段仍可正常完成 15s->23s extend 取片
        attempt_legacy = "att-ext-legacy-meta"
        prompt_legacy = "老任务无 source_duration_ms 延伸恢复"
        editor_legacy, req_legacy = self._seed_verified_source_task(
            attempt_id=attempt_legacy,
            project_id="proj-leg",
            asset_id="asset-leg-1",
            prompt=prompt_legacy,
            video_mode="extend",
            request_duration_s=15,
            hd_max_credits=None,
            source_duration_ms=None,
        )
        desktop_leg = _FakeAtspiDesktop(
            address_url=f"https://{editor_legacy}",
            duration_str="00:23:00",
            with_file_dialog=False,
            history_prompt=prompt_legacy,
        )
        desktop_leg._menu_items = [
            desktop_leg._node(
                "menu item",
                "720p 原始尺寸",
                text="720p 原始尺寸",
                on_action=lambda: _make_mp4(self.driver._browser_downloads_dir / "leg23.mp4", duration_s=23, height=720),
            ),
            desktop_leg._node("menu item", "1080p 已高清重塑", text="1080p 已高清重塑"),
        ]
        desktop_leg._rebuild()
        res_leg = self._run_real_atspi_query(desktop=desktop_leg, req=req_legacy)
        self.assertEqual(res_leg.state, "succeeded")
        self.assertEqual(res_leg.download_option, "720p_original")
        self.assertEqual(desktop_leg.action_log, [("click", "720p 原始尺寸")])

    def test_extend_blocks_same_length_shorter_and_over_30250ms_and_keeps_normal_mode_strict(self) -> None:
        """Extend must never claim same-length/shorter/>30250ms clips; non-integer 22.6s extend passes; normal 15s/8s stays strict."""
        # 1) 编辑器层：15s extend 绝不能匹配同长 15s 或更短 8s/12s 片段，且真实 AT-SPI helper 同步拒点
        for bad_dur_str, bad_sec in (("00:15:00", 15), ("00:12:00", 12), ("00:08:00", 8)):
            with self.subTest(bad_extend_editor_sec=bad_sec):
                attempt_id = f"att-ext-bad-{bad_sec}"
                prompt = f"禁止冒领同长短片 {bad_sec}"
                editor_path, req = self._seed_verified_source_task(
                    attempt_id=attempt_id,
                    project_id="proj-badext",
                    asset_id=f"asset-bad-{bad_sec}",
                    prompt=prompt,
                    video_mode="extend",
                    request_duration_s=15,
                    hd_max_credits=5,
                    source_duration_ms=15_000,
                )
                desktop = _FakeAtspiDesktop(
                    address_url=f"https://{editor_path}",
                    duration_str=bad_dur_str,
                    with_file_dialog=False,
                    history_prompt=prompt,
                    balance_text="1,000 个 Google Flow 点数",
                )
                desktop._menu_items = [
                    desktop._node("menu item", "720p 原始尺寸", text="720p 原始尺寸"),
                    desktop._node("menu item", "1080p 已高清重塑 · 消耗 5 个点数", text="1080p 已高清重塑 · 消耗 5 个点数"),
                ]
                desktop._rebuild()
                res = self._run_real_atspi_query(desktop=desktop, req=req)
                self.assertEqual(res.state, "unknown")
                self.assertEqual(desktop.action_log, [])

                # 直接调用真实 AT-SPI helper 对同长/短片尝试点击，也必须拒绝
                _, snap = desktop.run("snapshot")
                idx_720 = next(c["index"] for c in snap["controls"] if c.get("in_menu") and "720p" in c.get("name", ""))
                pol = json.dumps(
                    {
                        "hd_max_credits": 5,
                        "model_id": "omni-flash-1.2",
                        "duration_seconds": bad_sec,
                        "video_mode": "extend",
                        "source_duration_seconds": 15,
                        "allow_edit_duration": True,
                        "download_option": "720p_original",
                    },
                    separators=(",", ":"),
                )
                _, r_bad = desktop.run("act", str(idx_720), "click", "menu item", "720p 原始尺寸", editor_path, str(bad_sec), pol)
                self.assertFalse(r_bad["do_action"])
                self.assertIs(r_bad["action_attempted"], False)
                self.assertEqual(desktop.action_log, [])

        # 2) 文件落地核验层：严格对齐主站 validateFlowVideoOutputDuration（±250ms / >源+250ms / <=30250ms / 画面容器偏差<=250ms / 旧记录不减校验）
        base_meta = {
            "attempt_id": "att-fin-ext",
            "duration_seconds": 15,
            "source_duration_ms": 15_000,
            "observed_editor_duration_seconds": 23,
            "video_mode": "extend",
            "verified_tile_id": "tile-0123456789abcdef-1",
        }
        for label, dur_s, fps_val, expect_ok in (
            ("same_15s", 15, 2, False),
            ("same_aac_15p08s", 15.08, 25, False),
            ("shorter_10s", 10, 2, False),
            ("over_31s", 31, 2, False),
            ("valid_nonint_22p6s", 22.6, 25, True),
        ):
            with self.subTest(finish_extend=label):
                mp4 = _make_mp4(self.root / f"fin_{label}.mp4", duration_s=dur_s, height=720, fps=fps_val)
                digest = sha256_file(mp4)
                staged = self.root / f"staged_{label}.mp4"
                pending = {"attempt_id": "att-fin-ext", "capture_sha256": digest, "name": "720p 原始尺寸"}
                meta_copy = dict(base_meta)
                if label == "valid_nonint_22p6s":
                    meta_copy["observed_editor_duration_seconds"] = 22
                if expect_ok:
                    self.driver._save_private_json(self.driver._pending_video_path, pending)
                    self.driver._finish_editor_video(pending, meta_copy, mp4, staged)
                    self.assertTrue(staged.is_file())
                    self.assertGreater(meta_copy["download_facts"]["duration_ms"], 22_000)
                    self.assertLessEqual(meta_copy["download_facts"]["duration_ms"], 30_250)
                else:
                    with self.assertRaises(ui.MediaValidationError):
                        self.driver._finish_editor_video(pending, meta_copy, mp4, staged)

        # 2b) 画面轨与容器偏差边界（半秒边界 9.458s 视频轨 / 9.54s 容器，edit 严守 ±250ms，extend 严守画面容器偏差 <=250ms 且 <=30250ms）
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            frac_mp4 = self.root / "frac_9458_vid_954_cont.mp4"
            subprocess.run(
                [
                    ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=navy:s=1280x720:r=24:d=9.458333",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=9.54",
                    "-map", "0:v", "-map", "1:a",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(frac_mp4),
                ],
                check=True,
            )
            frac_facts = verify_media_file(frac_mp4, "video")
            self.assertEqual(frac_facts["video_duration_ms"], 9458)
            self.assertGreaterEqual(frac_facts["duration_ms"], 9530)
            self.assertEqual(ui.source_video_request_duration_seconds(frac_facts["video_duration_ms"]), 9)
            # edit 对源视频轨 9458ms：画面 9458ms 与容器 ~9540ms 均在 ±250ms 内 -> 通过
            frac_sha = frac_facts["sha256"]
            frac_meta = {
                "attempt_id": "att-fin-frac-edit",
                "duration_seconds": 9,
                "source_duration_ms": 9458,
                "observed_editor_duration_seconds": 9,
                "video_mode": "edit",
                "verified_tile_id": "tile-0123456789abcdef-1",
            }
            staged_frac = self.root / "staged_frac_edit.mp4"
            frac_pending = {"attempt_id": "att-fin-frac-edit", "capture_sha256": frac_sha, "name": "720p 原始尺寸"}
            self.driver._save_private_json(self.driver._pending_video_path, frac_pending)
            self.driver._finish_editor_video(
                frac_pending,
                frac_meta,
                frac_mp4,
                staged_frac,
            )
            self.assertTrue(staged_frac.is_file())

            # edit 偏差 350ms (>250ms) 及音频拖尾导致容器偏出 >250ms 均拒收；老 edit 记录无 source_duration_ms 同样严守 ±250ms
            edit_350_mp4 = _make_mp4(self.root / "edit_9808.mp4", duration_s=9.808, height=720, fps=25)
            with self.assertRaises(ui.MediaValidationError):
                self.driver._finish_editor_video(
                    {"attempt_id": "att-fin-edit-350", "capture_sha256": sha256_file(edit_350_mp4), "name": "720p 原始尺寸"},
                    {
                        "attempt_id": "att-fin-edit-350",
                        "duration_seconds": 9,
                        "source_duration_ms": 9458,
                        "observed_editor_duration_seconds": 10,
                        "video_mode": "edit",
                        "verified_tile_id": "tile-0123456789abcdef-1",
                    },
                    edit_350_mp4,
                    self.root / "staged_edit_350.mp4",
                )
            edit_cont_skew = self.root / "edit_cont_skew.mp4"
            subprocess.run(
                [
                    ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=navy:s=1280x720:r=24:d=9.458333",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=9.85",
                    "-map", "0:v", "-map", "1:a",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(edit_cont_skew),
                ],
                check=True,
            )
            with self.assertRaises(ui.MediaValidationError):
                self.driver._finish_editor_video(
                    {"attempt_id": "att-fin-edit-skew", "capture_sha256": sha256_file(edit_cont_skew), "name": "720p 原始尺寸"},
                    {
                        "attempt_id": "att-fin-edit-skew",
                        "duration_seconds": 9,
                        "source_duration_ms": 9458,
                        "observed_editor_duration_seconds": 10,
                        "video_mode": "edit",
                        "verified_tile_id": "tile-0123456789abcdef-1",
                    },
                    edit_cont_skew,
                    self.root / "staged_edit_skew.mp4",
                )
            legacy_edit_350 = _make_mp4(self.root / "legacy_edit_1036.mp4", duration_s=10.36, height=720, fps=25)
            with self.assertRaises(ui.MediaValidationError):
                self.driver._finish_editor_video(
                    {"attempt_id": "att-fin-leg-350", "capture_sha256": sha256_file(legacy_edit_350), "name": "720p 原始尺寸"},
                    {
                        "attempt_id": "att-fin-leg-350",
                        "duration_seconds": 10,
                        "video_mode": "edit",
                        "verified_tile_id": "tile-0123456789abcdef-1",
                    },
                    legacy_edit_350,
                    self.root / "staged_leg_350.mp4",
                )

            # extend 画面与容器偏差 >250ms（画面 22s / 容器 22.5s）或仅音频拉长（画面 15s / 容器 16s）或容器超 30250ms 均拒收
            for bad_ext_name, v_dur, a_dur, obs_s in (
                ("ext_skew_500ms", 22.0, 22.5, 22),
                ("ext_audio_only", 15.0, 16.0, 16),
                ("ext_cont_over_30250", 30.1, 30.4, 30),
            ):
                with self.subTest(bad_ext_track=bad_ext_name):
                    bad_ext_mp4 = self.root / f"{bad_ext_name}.mp4"
                    subprocess.run(
                        [
                            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                            "-f", "lavfi", "-i", f"color=c=navy:s=1280x720:r=10:d={v_dur}",
                            "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=44100:duration={a_dur}",
                            "-map", "0:v", "-map", "1:a",
                            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
                            str(bad_ext_mp4),
                        ],
                        check=True,
                    )
                    with self.assertRaises(ui.MediaValidationError):
                        self.driver._finish_editor_video(
                            {"attempt_id": f"att-{bad_ext_name}", "capture_sha256": sha256_file(bad_ext_mp4), "name": "720p 原始尺寸"},
                            {**base_meta, "attempt_id": f"att-{bad_ext_name}", "observed_editor_duration_seconds": obs_s},
                            bad_ext_mp4,
                            self.root / f"staged_{bad_ext_name}.mp4",
                        )

        # 3) 普通文生/图生模式保持 15s / 旧 8s 严格边界：10s 不得放行普通 hdMaxCredits，真实 AT-SPI helper 亦拒认普通模式 10s
        self.assertIsNone(ui._parse_hd_max_credits(0, duration_seconds=10, allow_edit_duration=False))
        self.assertEqual(ui._parse_hd_max_credits(0, duration_seconds=8, allow_edit_duration=False), 0)
        self.assertEqual(ui._parse_hd_max_credits(5, duration_seconds=15, allow_edit_duration=False), 5)
        self.assertIsNone(ui._parse_hd_max_credits(1, duration_seconds=8, allow_edit_duration=False))
        self.assertIsNone(ui._parse_hd_max_credits(6, duration_seconds=15, allow_edit_duration=False))

        normal_desktop = _FakeAtspiDesktop(
            address_url="https://flow.google.com/project/pnorm/edit/a10",
            duration_str="00:10:00",
            with_file_dialog=False,
        )
        normal_desktop._menu_items = [
            normal_desktop._node("menu item", "720p 原始尺寸", text="720p 原始尺寸"),
            normal_desktop._node("menu item", "1080p 已高清重塑", text="1080p 已高清重塑"),
        ]
        normal_desktop._rebuild()
        _, norm_snap = normal_desktop.run("snapshot")
        norm_idx = next(c["index"] for c in norm_snap["controls"] if c.get("in_menu") and "1080p" in c.get("name", ""))
        norm_pol = json.dumps(
            {"hd_max_credits": 0, "model_id": "omni-flash-1.2", "duration_seconds": 10},
            separators=(",", ":"),
        )
        _, r_norm = normal_desktop.run(
            "act", str(norm_idx), "click", "menu item", "1080p 已高清重塑", "flow.google.com/project/pnorm/edit/a10", "10", norm_pol
        )
        self.assertFalse(r_norm["do_action"])
        self.assertIs(r_norm["action_attempted"], False)
        self.assertEqual(normal_desktop.action_log, [])


class X11NativeFileChooserFallbackTests(unittest.TestCase):
    """Offline regressions for verified X11 GTK3 Open File fallback and anti-stale-clipboard readback."""

    REAL_PROFILE = pathlib.Path("/var/lib/frame-flow/profiles/cloud-1")
    ACTIVE_WID = 6291462  # 0x600006 (gtk5.log)
    PARENT_WID = 4194306  # 0x400002 (gtk5.log)
    BROWSER_PID = 93
    REAL_ACTIVE_XPROP = "\n".join(
        [
            'WM_CLASS(STRING) = "chromium", "Chromium"',
            "_NET_WM_PID(CARDINAL) = 93",
            '_NET_WM_NAME(UTF8_STRING) = "Open File"',
            'WM_NAME(STRING) = "Open File"',
            "WM_TRANSIENT_FOR(WINDOW): window id # 0x400002",
            'WM_WINDOW_ROLE(STRING) = "GtkFileChooserDialog"',
            "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DIALOG",
            "_NET_WM_STATE(ATOM) = _NET_WM_STATE_MODAL",
        ]
    )
    REAL_PARENT_XPROP = "\n".join(
        [
            'WM_CLASS(STRING) = "chromium (/var/lib/frame-flow/profiles/cloud-1)", "Chromium"',
            "_NET_WM_PID(CARDINAL) = 93",
            '_NET_WM_NAME(UTF8_STRING) = "Frame fixture - Chromium"',
            "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL",
            "_NET_WM_STATE(ATOM) = ",
        ]
    )

    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.35,
        )

    def test_xprop_parsing_and_strict_gtk_file_chooser_verification_from_real_container_evidence(self) -> None:
        active_props = ui._parse_xprop_output(self.REAL_ACTIVE_XPROP)
        parent_props = ui._parse_xprop_output(self.REAL_PARENT_XPROP)
        self.assertEqual(active_props["wm_class"], ("chromium", "Chromium"))
        self.assertEqual(active_props["pid"], 93)
        self.assertEqual(active_props["net_wm_name"], "Open File")
        self.assertEqual(active_props["transient_for"], self.PARENT_WID)
        self.assertEqual(active_props["window_role"], "GtkFileChooserDialog")
        self.assertIn("_NET_WM_WINDOW_TYPE_DIALOG", active_props["window_types"])
        self.assertIn("_NET_WM_STATE_MODAL", active_props["window_states"])

        ok = ui._verify_x11_file_dialog_props(
            self.ACTIVE_WID,
            active_props,
            parent_props,
            expected_pids={93},
            expected_profile_dir=self.REAL_PROFILE,
        )
        self.assertEqual(
            ok,
            {
                "found": True,
                "window_id": self.ACTIVE_WID,
                "parent_window_id": self.PARENT_WID,
                "pid": 93,
                "title": "Open File",
                "window_role": "GtkFileChooserDialog",
            },
        )

        # Google Chrome / google-chrome-stable WM_CLASS 且标题恰为 "Open File" 应放行；未实证的其它标题一律拒绝
        for chrome_inst in ("google-chrome", "google-chrome-stable"):
            chrome_active = ui._parse_xprop_output(
                "\n".join(
                    [
                        f'WM_CLASS(STRING) = "{chrome_inst}", "Google-chrome"',
                        "_NET_WM_PID(CARDINAL) = 93",
                        '_NET_WM_NAME(UTF8_STRING) = "Open File"',
                        'WM_NAME(STRING) = "Open File"',
                        "WM_TRANSIENT_FOR(WINDOW): window id # 0x400002",
                        'WM_WINDOW_ROLE(STRING) = "GtkFileChooserDialog"',
                        "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DIALOG",
                        "_NET_WM_STATE(ATOM) = _NET_WM_STATE_MODAL, _NET_WM_STATE_FOCUSED",
                    ]
                )
            )
            chrome_parent = ui._parse_xprop_output(
                self.REAL_PARENT_XPROP.replace('"chromium (', '"google-chrome (').replace('"Chromium"', '"Google-chrome"')
            )
            chrome_ok = ui._verify_x11_file_dialog_props(
                self.ACTIVE_WID,
                chrome_active,
                chrome_parent,
                expected_pids={93},
                expected_profile_dir=self.REAL_PROFILE,
            )
            self.assertTrue(chrome_ok["found"])
            self.assertEqual(chrome_ok["title"], "Open File")

        # 严格英文多选弹窗 "Open Files"（官方 Flow <input type="file" multiple>）在全部归属条件满足时亦须放行
        open_files_props = {**active_props, "net_wm_name": "Open Files", "wm_name": "Open Files"}
        ok_plural = ui._verify_x11_file_dialog_props(
            self.ACTIVE_WID,
            open_files_props,
            parent_props,
            expected_pids={93},
            expected_profile_dir=self.REAL_PROFILE,
        )
        self.assertEqual(
            ok_plural,
            {
                "found": True,
                "window_id": self.ACTIVE_WID,
                "parent_window_id": self.PARENT_WID,
                "pid": 93,
                "title": "Open Files",
                "window_role": "GtkFileChooserDialog",
            },
        )

        zh_octal = "".join(f"\\{b:03o}" for b in "打开文件".encode("utf-8"))
        zh_active = ui._parse_xprop_output(
            self.REAL_ACTIVE_XPROP.replace('"Open File"', f'"{zh_octal}"')
        )
        self.assertEqual(zh_active["net_wm_name"], "打开文件")

        # 严格负例矩阵：仅放行严格英文 "Open File" / "Open Files"，近似标题与任一归属条件不符均必须拒绝
        bad_cases: list[tuple[str, dict[str, Any], dict[str, Any] | None, set[int], pathlib.Path]] = [
            ("wrong_pid", active_props, parent_props, {999}, self.REAL_PROFILE),
            ("parent_pid_mismatch", active_props, {**parent_props, "pid": 94}, {93}, self.REAL_PROFILE),
            ("non_browser_wm_class", {**active_props, "wm_class": ("zenity", "Zenity")}, parent_props, {93}, self.REAL_PROFILE),
            (
                "wrong_profile_in_parent",
                active_props,
                {**parent_props, "wm_class": ("chromium (/var/lib/frame-flow/profiles/other)", "Chromium")},
                {93},
                self.REAL_PROFILE,
            ),
            ("wrong_window_role", {**active_props, "window_role": "GtkMessageDialog"}, parent_props, {93}, self.REAL_PROFILE),
            ("missing_window_role", {**active_props, "window_role": None}, parent_props, {93}, self.REAL_PROFILE),
            (
                "not_dialog_type",
                {**active_props, "window_types": frozenset({"_NET_WM_WINDOW_TYPE_NORMAL"})},
                parent_props,
                {93},
                self.REAL_PROFILE,
            ),
            ("not_modal", {**active_props, "window_states": frozenset()}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_lowercase_open_files", {**active_props, "net_wm_name": "open files", "wm_name": "open files"}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_open_folder", {**active_props, "net_wm_name": "Open Folder", "wm_name": "Open Folder"}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_select_files", {**active_props, "net_wm_name": "Select Files", "wm_name": "Select Files"}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_choose_files", {**active_props, "net_wm_name": "Choose Files", "wm_name": "Choose Files"}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_save_files", {**active_props, "net_wm_name": "Save Files", "wm_name": "Save Files"}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_open_files_suffix", {**active_props, "net_wm_name": "Open Files (2)", "wm_name": "Open Files (2)"}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_open_file_ellipsis", {**active_props, "net_wm_name": "Open File...", "wm_name": "Open File..."}, parent_props, {93}, self.REAL_PROFILE),
            ("near_miss_open_files_with_browser", {**active_props, "net_wm_name": "Open Files - Chromium", "wm_name": "Open Files - Chromium"}, parent_props, {93}, self.REAL_PROFILE),
            ("localized_zh_title_not_allowlisted", zh_active, parent_props, {93}, self.REAL_PROFILE),
            ("save_file_title", {**active_props, "net_wm_name": "Save File", "wm_name": "Save File"}, parent_props, {93}, self.REAL_PROFILE),
            ("main_browser_title", {**active_props, "net_wm_name": "Frame fixture - Chromium", "wm_name": "Frame fixture - Chromium"}, parent_props, {93}, self.REAL_PROFILE),
            ("title_contradiction", {**active_props, "net_wm_name": "Open File", "wm_name": "Save File"}, parent_props, {93}, self.REAL_PROFILE),
            ("plural_title_contradiction", {**active_props, "net_wm_name": "Open Files", "wm_name": "Save Files"}, parent_props, {93}, self.REAL_PROFILE),
            ("missing_transient_parent", {**active_props, "transient_for": None}, parent_props, {93}, self.REAL_PROFILE),
            ("parent_props_missing", active_props, None, {93}, self.REAL_PROFILE),
            (
                "parent_is_dialog",
                active_props,
                {**parent_props, "window_types": frozenset({"_NET_WM_WINDOW_TYPE_DIALOG"})},
                {93},
                self.REAL_PROFILE,
            ),
        ]
        for label, a_props, p_props, pids, prof in bad_cases:
            with self.subTest(bad=label):
                res = ui._verify_x11_file_dialog_props(
                    self.ACTIVE_WID,
                    a_props,
                    p_props,
                    expected_pids=pids,
                    expected_profile_dir=prof,
                )
                self.assertFalse(res["found"])

    def _run_x11_upload_scenario(
        self,
        *,
        target_file: pathlib.Path,
        pre_clipboard: str = "",
        entry_accepts_input: bool = True,
        corrupt_entry_suffix: str = "",
        steal_focus_before_return: bool = False,
        popup_error_after_return: bool = False,
        keep_open_after_return: bool = False,
    ) -> tuple[dict[str, Any] | None, dict[str, Any], UiDriverError | None]:
        want_path = str(target_file.resolve(strict=False))
        parent_props = ui._parse_xprop_output(
            self.REAL_PARENT_XPROP.replace("/var/lib/frame-flow/profiles/cloud-1", str(self.driver._profile_dir))
        )
        active_props = ui._parse_xprop_output(self.REAL_ACTIVE_XPROP)
        alert_wid = 7340033
        alert_props = ui._parse_xprop_output(
            "\n".join(
                [
                    'WM_CLASS(STRING) = "chromium", "Chromium"',
                    "_NET_WM_PID(CARDINAL) = 93",
                    '_NET_WM_NAME(UTF8_STRING) = "Error"',
                    f"WM_TRANSIENT_FOR(WINDOW): window id # {hex(self.ACTIVE_WID)}",
                    'WM_WINDOW_ROLE(STRING) = "GtkMessageDialog"',
                    "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_DIALOG",
                    "_NET_WM_STATE(ATOM) = _NET_WM_STATE_MODAL",
                ]
            )
        )
        rogue_wid = 9999999
        rogue_props = ui._parse_xprop_output(
            "\n".join(
                [
                    'WM_CLASS(STRING) = "xterm", "XTerm"',
                    "_NET_WM_PID(CARDINAL) = 555",
                    '_NET_WM_NAME(UTF8_STRING) = "Terminal"',
                    "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL",
                ]
            )
        )

        st: dict[str, Any] = {
            "active_wid": self.PARENT_WID,
            "dialog_mapped": False,
            "alert_open": False,
            "location_focused": False,
            "entry_text": "",
            "clipboard": pre_clipboard,
            "clipboard_writes": [],
            "key_events": [],
            "confirm_count": 0,
            "return_count": 0,
            "escape_targets": [],
            "upload_clicks": 0,
            "picked_file": None,
            "readback_done": False,
        }

        upload_btn = {
            "index": 0,
            "role": "button",
            "name": "Upload image",
            "text": "Upload image",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "bbox": [22, 105, 99, 21],
            "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
        }

        def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            cmd = args[0]
            if cmd == "inspect_file_dialog":
                return {"ok": True, "found": False}
            if cmd == "file_dialog_act":
                return {"ok": True, "found": False}
            if cmd == "act":
                st["upload_clicks"] += 1
                st["dialog_mapped"] = True
                st["active_wid"] = self.ACTIVE_WID
                return {"ok": True, "do_action": True, "action_attempted": True, "bbox": upload_btn["bbox"]}
            if cmd == "snapshot":
                heading = f"Picked {st['picked_file']}" if st["picked_file"] else "Button clicked"
                return {
                    "ok": True,
                    "address_url": "fixture:8081",
                    "has_document": True,
                    "doc_busy": False,
                    "file_dialogs": [],
                    "texts": ["Upload image", heading],
                    "controls": [upload_btn],
                    "cards": [],
                }
            raise AssertionError(f"Unexpected atspi args: {args!r}")

        def fake_read_props(wid: int, fields: Any = ui._X11_XPROP_ACTIVE_FIELDS) -> dict[str, Any] | None:
            if wid == self.ACTIVE_WID:
                if not st["dialog_mapped"]:
                    return None
                return {**active_props, "wm_state": "Normal"}
            if wid == self.PARENT_WID:
                return parent_props
            if wid == alert_wid and st["alert_open"]:
                return alert_props
            if wid == rogue_wid:
                return rogue_props
            return None

        def fake_set_clipboard(text: str, *, not_submitted: bool = True) -> None:
            st["clipboard"] = text
            st["clipboard_writes"].append(text)

        def fake_read_clipboard(*, not_submitted: bool = True) -> str | None:
            return st["clipboard"]

        def fake_press_keys(keys: Any, *, not_submitted: bool = True) -> None:
            seq = tuple(keys)
            st["key_events"].append(seq)
            if seq == ("ctrl+l",):
                if st["active_wid"] == self.ACTIVE_WID:
                    st["location_focused"] = True
            elif seq == ("ctrl+a", "ctrl+v"):
                if st["active_wid"] == self.ACTIVE_WID and st["location_focused"] and entry_accepts_input:
                    st["entry_text"] = st["clipboard"] + corrupt_entry_suffix
            elif seq == ("ctrl+a", "ctrl+c"):
                if st["active_wid"] == self.ACTIVE_WID and st["location_focused"] and entry_accepts_input:
                    st["clipboard"] = st["entry_text"]
                    st["readback_done"] = True
                    if steal_focus_before_return:
                        st["active_wid"] = rogue_wid
            elif seq == ("alt+o",):
                st["confirm_count"] += 1
                if st["active_wid"] == self.ACTIVE_WID:
                    if popup_error_after_return:
                        st["alert_open"] = True
                        st["active_wid"] = alert_wid
                    elif not keep_open_after_return:
                        st["picked_file"] = pathlib.Path(st["entry_text"]).name
                        st["dialog_mapped"] = False
                        st["active_wid"] = self.PARENT_WID
            elif seq == ("Return",):
                # 真实 GTK3 实证：Return 会触发 oncancel，绝不可用作 X11 确认键
                st["return_count"] += 1
                if st["active_wid"] == self.ACTIVE_WID:
                    st["dialog_mapped"] = False
                    st["active_wid"] = self.PARENT_WID
            elif seq == ("Escape",):
                st["escape_targets"].append(st["active_wid"])
                if st["active_wid"] == alert_wid and st["alert_open"]:
                    st["alert_open"] = False
                    st["active_wid"] = self.ACTIVE_WID
                elif st["active_wid"] == self.ACTIVE_WID and st["dialog_mapped"]:
                    st["dialog_mapped"] = False
                    st["active_wid"] = self.PARENT_WID

        # 用可控单调时钟避免等待超时循环在测试里阻塞 4 秒
        clock = {"t": 100.0}

        def fake_monotonic() -> float:
            clock["t"] += 0.2
            return clock["t"]

        initial_snap = {
            "ok": True,
            "address_url": "fixture:8081",
            "has_document": True,
            "doc_busy": False,
            "file_dialogs": [],
            "texts": ["Upload image", "Not picked"],
            "controls": [upload_btn],
            "cards": [],
        }

        raised: UiDriverError | None = None
        result_snap: dict[str, Any] | None = None
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_browser_main_pids", return_value={self.BROWSER_PID}),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(self.driver, "_get_active_x11_window_id", side_effect=lambda: st["active_wid"]),
            mock.patch.object(self.driver, "_read_x11_window_props", side_effect=fake_read_props),
            mock.patch.object(self.driver, "_set_clipboard", side_effect=fake_set_clipboard),
            mock.patch.object(self.driver, "_read_clipboard", side_effect=fake_read_clipboard),
            mock.patch.object(self.driver, "_press_keys", side_effect=fake_press_keys),
            mock.patch.object(ui.time, "sleep"),
            mock.patch.object(ui.time, "monotonic", side_effect=fake_monotonic),
        ):
            try:
                result_snap = self.driver._trigger_upload_and_select_file(
                    initial_snap,
                    upload_btn,
                    target_file,
                    media_kind="image",
                )
            except UiDriverError as err:
                raised = err
        return result_snap, st, raised

    def test_trigger_upload_x11_fallback_succeeds_with_sentinel_readback_and_single_confirm(self) -> None:
        png = _make_png(self.root / "frame-gtk-probe-a81e3ab5.png")
        want_path = str(png.resolve(strict=False))

        # 刻意在调用前把同一目标路径预写入剪贴板，证明流程必然写入唯一随机哨兵后再回读，而非沿用旧剪贴板
        after_snap, st, err = self._run_x11_upload_scenario(target_file=png, pre_clipboard=want_path)
        self.assertIsNone(err)
        self.assertIsNotNone(after_snap)
        assert after_snap is not None
        self.assertIn(f"Picked {png.name}", after_snap["texts"])
        self.assertEqual(st["upload_clicks"], 1)
        self.assertEqual(st["confirm_count"], 1)
        self.assertEqual(st["return_count"], 0)
        self.assertFalse(st["dialog_mapped"])
        self.assertEqual(st["active_wid"], self.PARENT_WID)
        # 至少写入过目标路径、随机哨兵（非目标路径）、以及退出清空 ""
        sentinels = [w for w in st["clipboard_writes"] if w.startswith("__frame_x11_path_readback_")]
        self.assertEqual(len(sentinels), 1)
        self.assertNotEqual(sentinels[0], want_path)
        self.assertEqual(st["clipboard"], "")
        self.assertEqual(
            st["key_events"],
            [
                ("ctrl+l",),
                ("ctrl+a", "ctrl+v"),
                ("ctrl+a", "ctrl+c"),
                ("alt+o",),
            ],
        )

    def test_x11_fallback_rejects_stale_clipboard_mismatch_focus_loss_and_errors_without_bad_confirm(self) -> None:
        png = _make_png(self.root / "frame-gtk-neg-11223344.png")
        want_path = str(png.resolve(strict=False))

        # 1) 剪贴板预先占着同一路径，但路径栏未获得输入焦点 -> 哨兵回读阻断误通过，0 次 alt+o/Return，弹窗被安全取消
        _, st_stale, err_stale = self._run_x11_upload_scenario(
            target_file=png,
            pre_clipboard=want_path,
            entry_accepts_input=False,
        )
        self.assertIsNotNone(err_stale)
        assert err_stale is not None
        self.assertEqual((err_stale.code, err_stale.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(st_stale["confirm_count"], 0)
        self.assertEqual(st_stale["return_count"], 0)
        self.assertFalse(st_stale["dialog_mapped"])
        self.assertEqual(st_stale["escape_targets"], [self.ACTIVE_WID])
        self.assertEqual(st_stale["clipboard"], "")

        # 2) 路径栏回读内容出现尾缀/偏差 -> 0 次 alt+o/Return，取消弹窗并拒绝
        _, st_mismatch, err_mismatch = self._run_x11_upload_scenario(
            target_file=png,
            corrupt_entry_suffix=".bak",
        )
        self.assertIsNotNone(err_mismatch)
        assert err_mismatch is not None
        self.assertEqual((err_mismatch.code, err_mismatch.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(st_mismatch["confirm_count"], 0)
        self.assertEqual(st_mismatch["return_count"], 0)
        self.assertFalse(st_mismatch["dialog_mapped"])
        self.assertEqual(st_mismatch["clipboard"], "")

        # 3) 确认前焦点切到非浏览器窗口 -> 0 次 alt+o/Return，且严禁向非浏览器窗口发送 Escape
        _, st_focus, err_focus = self._run_x11_upload_scenario(
            target_file=png,
            steal_focus_before_return=True,
        )
        self.assertIsNotNone(err_focus)
        assert err_focus is not None
        self.assertEqual((err_focus.code, err_focus.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(st_focus["confirm_count"], 0)
        self.assertEqual(st_focus["return_count"], 0)
        self.assertEqual(st_focus["escape_targets"], [])

        # 4) alt+o 后浏览器弹出错误告警框 -> 判 INVALID_INPUT，依次关闭告警框和文件选择器，不自动补发任何按键
        _, st_alert, err_alert = self._run_x11_upload_scenario(
            target_file=png,
            popup_error_after_return=True,
        )
        self.assertIsNotNone(err_alert)
        assert err_alert is not None
        self.assertEqual((err_alert.code, err_alert.not_submitted), ("INVALID_INPUT", True))
        self.assertEqual(st_alert["confirm_count"], 1)
        self.assertEqual(st_alert["return_count"], 0)
        self.assertFalse(st_alert["alert_open"])
        self.assertFalse(st_alert["dialog_mapped"])

        # 5) alt+o 后文件选择器未关闭 -> 绝不二次补发按键或改发 Return，超时后用 Escape 关闭并按未提交处理
        _, st_stuck, err_stuck = self._run_x11_upload_scenario(
            target_file=png,
            keep_open_after_return=True,
        )
        self.assertIsNotNone(err_stuck)
        assert err_stuck is not None
        self.assertEqual((err_stuck.code, err_stuck.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(st_stuck["confirm_count"], 1)
        self.assertEqual(st_stuck["return_count"], 0)
        self.assertFalse(st_stuck["dialog_mapped"])

    def test_atspi_primary_path_never_invokes_x11_fallback_when_atspi_sees_dialog(self) -> None:
        png = _make_png(self.root / "atspi-primary.png")
        want_path = str(png.resolve(strict=False))
        state = {"open": True}

        def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            if args[0] == "inspect_file_dialog":
                if not state["open"]:
                    return {"ok": True, "found": False}
                return {
                    "ok": True,
                    "found": True,
                    "location_entries": [{"text": "", "bbox": [10, 10, 200, 30]}],
                    "open_buttons": [{"name": "Open", "bbox": [220, 10, 80, 30]}],
                    "cancel_buttons": [{"name": "Cancel", "bbox": [310, 10, 80, 30]}],
                    "error_texts": [],
                }
            if args[0] == "file_dialog_act" and args[1] == "set_path":
                return {"ok": True, "found": True, "has_entry": True, "text": want_path, "bbox": [10, 10, 200, 30]}
            if args[0] == "file_dialog_act" and args[1] == "confirm":
                state["open"] = False
                return {"ok": True, "found": True, "do_action": True}
            raise AssertionError(f"Unexpected atspi args: {args!r}")

        with (
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(self.driver, "_inspect_x11_file_dialog") as mock_x11,
            mock.patch.object(ui.time, "sleep"),
        ):
            self.driver._select_file_in_native_dialog(png)
        mock_x11.assert_not_called()

    def test_consecutive_two_distinct_uploads_in_same_session_preserve_order_with_zero_cancels(self) -> None:
        png1 = _make_png(self.root / "00_reference_aaaa1111.png", color="navy")
        png2 = _make_png(self.root / "01_reference_bbbb2222.png", color="maroon")
        parent_props = ui._parse_xprop_output(
            self.REAL_PARENT_XPROP.replace("/var/lib/frame-flow/profiles/cloud-1", str(self.driver._profile_dir))
        )
        # 模拟官方 Flow <input type="file" multiple> 弹出的严格英文 "Open Files" 窗口，连续两次每次仅选单一规范路径
        active_props = ui._parse_xprop_output(self.REAL_ACTIVE_XPROP.replace('"Open File"', '"Open Files"'))
        upload_btn = {
            "index": 0,
            "role": "button",
            "name": "Upload image",
            "text": "Upload image",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "bbox": [22, 105, 99, 21],
            "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
        }
        st: dict[str, Any] = {
            "active_wid": self.PARENT_WID,
            "current_dialog_wid": None,
            "next_dialog_wid": self.ACTIVE_WID,
            "location_open": False,
            "entry_text": "",
            "clipboard": "",
            "key_events": [],
            "picked_history": [],
            "cancels": 0,
            "return_count": 0,
        }

        def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            cmd = args[0]
            if cmd in ("inspect_file_dialog", "file_dialog_act"):
                return {"ok": True, "found": False}
            if cmd == "act":
                wid = st["next_dialog_wid"]
                st["next_dialog_wid"] += 16
                st["current_dialog_wid"] = wid
                st["active_wid"] = wid
                # 模拟持久 GTK3 会话：第 2 次打开时 location_entry 已默认展开
                if st["picked_history"]:
                    st["location_open"] = True
                return {"ok": True, "do_action": True, "action_attempted": True, "bbox": upload_btn["bbox"]}
            if cmd == "snapshot":
                heading = f"Picked {st['picked_history'][-1]}" if st["picked_history"] else "Not picked"
                return {
                    "ok": True,
                    "address_url": "fixture:8081",
                    "has_document": True,
                    "doc_busy": False,
                    "file_dialogs": [],
                    "texts": ["Upload image", heading],
                    "controls": [upload_btn],
                    "cards": [],
                }
            raise AssertionError(f"Unexpected atspi args: {args!r}")

        def fake_read_props(wid: int, fields: Any = ui._X11_XPROP_ACTIVE_FIELDS) -> dict[str, Any] | None:
            if wid == self.PARENT_WID:
                return parent_props
            if st["current_dialog_wid"] is not None and wid == st["current_dialog_wid"]:
                return {**active_props, "wm_state": "Normal"}
            return None

        def fake_press_keys(keys: Any, *, not_submitted: bool = True) -> None:
            seq = tuple(keys)
            st["key_events"].append(seq)
            if seq == ("ctrl+l",):
                st["location_open"] = True
            elif seq == ("ctrl+a", "ctrl+v"):
                if st["location_open"]:
                    st["entry_text"] = st["clipboard"]
            elif seq == ("ctrl+a", "ctrl+c"):
                if st["location_open"]:
                    st["clipboard"] = st["entry_text"]
            elif seq == ("alt+o",):
                st["picked_history"].append(pathlib.Path(st["entry_text"]).name)
                st["current_dialog_wid"] = None
                st["active_wid"] = self.PARENT_WID
            elif seq == ("Return",):
                st["return_count"] += 1
                st["cancels"] += 1
            elif seq == ("Escape",):
                st["cancels"] += 1
                st["current_dialog_wid"] = None
                st["active_wid"] = self.PARENT_WID

        def fake_set_clip(text: str, *, not_submitted: bool = True) -> None:
            st["clipboard"] = text

        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_browser_main_pids", return_value={self.BROWSER_PID}),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(self.driver, "_get_active_x11_window_id", side_effect=lambda: st["active_wid"]),
            mock.patch.object(self.driver, "_read_x11_window_props", side_effect=fake_read_props),
            mock.patch.object(self.driver, "_set_clipboard", side_effect=fake_set_clip),
            mock.patch.object(self.driver, "_read_clipboard", side_effect=lambda *, not_submitted=True: st["clipboard"]),
            mock.patch.object(self.driver, "_press_keys", side_effect=fake_press_keys),
            mock.patch.object(ui.time, "sleep"),
        ):
            cur = self.driver._snapshot(not_submitted=True)
            cur = self.driver._trigger_upload_and_select_file(cur, upload_btn, png1, media_kind="image")
            self.assertIn(f"Picked {png1.name}", cur["texts"])
            self.assertEqual(cur["file_dialogs"], [])
            cur = self.driver._trigger_upload_and_select_file(cur, upload_btn, png2, media_kind="image")
            self.assertIn(f"Picked {png2.name}", cur["texts"])
            self.assertEqual(cur["file_dialogs"], [])

        self.assertEqual(st["picked_history"], [png1.name, png2.name])
        self.assertEqual(st["cancels"], 0)
        self.assertEqual(st["return_count"], 0)
        self.assertEqual(st["clipboard"], "")
        self.assertEqual(
            st["key_events"],
            [
                ("ctrl+l",),
                ("ctrl+a", "ctrl+v"),
                ("ctrl+a", "ctrl+c"),
                ("alt+o",),
                ("ctrl+l",),
                ("ctrl+a", "ctrl+v"),
                ("ctrl+a", "ctrl+c"),
                ("alt+o",),
            ],
        )
        self.assertTrue(all("BackSpace" not in seq for seq in st["key_events"]))

    def test_x11_dialog_rejects_non_canonical_multi_path_relative_and_symlink_inputs(self) -> None:
        png = _make_png(self.root / "single_canonical.png")
        canon = str(png.resolve(strict=True))
        sub = self.root / "nested"
        sub.mkdir(exist_ok=True)
        non_canon_str = f"{sub.resolve(strict=True)}/../{png.name}"
        symlink_path = self.root / "alias_link.png"
        symlink_path.symlink_to(png)
        fake_dlg = {
            "found": True,
            "window_id": self.ACTIVE_WID,
            "parent_window_id": self.PARENT_WID,
            "pid": self.BROWSER_PID,
            "title": "Open Files",
            "window_role": "GtkFileChooserDialog",
        }
        with mock.patch.object(self.driver, "_press_keys") as mock_keys:
            for bad_str in (
                non_canon_str,
                f'"{canon}" "{canon}"',
                f"{canon}\n{canon}",
                "relative/file.png",
                str(self.root.resolve(strict=True)),
                str(symlink_path),
            ):
                with self.subTest(bad_x11_path=bad_str):
                    with self.assertRaises(UiDriverError) as err:
                        self.driver._select_file_in_x11_dialog(fake_dlg, bad_str)
                    self.assertEqual((err.exception.code, err.exception.not_submitted), ("INVALID_INPUT", True))
            with self.assertRaises(UiDriverError) as sym_err:
                self.driver._select_file_in_native_dialog(symlink_path, owned_x11_dialog=fake_dlg)
            self.assertEqual((sym_err.exception.code, sym_err.exception.not_submitted), ("INVALID_INPUT", True))
            mock_keys.assert_not_called()

    def test_snapshot_and_work_gates_detect_and_block_leftover_x11_modal_without_cancelling_unowned_dialog(self) -> None:
        parent_props = ui._parse_xprop_output(
            self.REAL_PARENT_XPROP.replace("/var/lib/frame-flow/profiles/cloud-1", str(self.driver._profile_dir))
        )
        open_dlg_props = ui._parse_xprop_output(self.REAL_ACTIVE_XPROP)
        save_dlg_props = {**open_dlg_props, "net_wm_name": "Save File", "wm_name": "Save File"}
        upload_btn = {
            "index": 0,
            "role": "button",
            "name": "Upload image",
            "text": "Upload image",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "bbox": [22, 105, 99, 21],
            "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
        }

        # 1) 普通浏览器主窗只查一次 xprop 并缓存，避免每帧重复开销；一旦活动窗口切到 X11 模态文件窗（含 Save File），_snapshot 立即补全 file_dialogs
        active_state: dict[str, Any] = {"wid": self.PARENT_WID, "props_map": {self.PARENT_WID: parent_props, self.ACTIVE_WID: open_dlg_props}}
        xprop_calls: list[int] = []

        def fake_read_props(wid: int, fields: Any = ui._X11_XPROP_ACTIVE_FIELDS) -> dict[str, Any] | None:
            xprop_calls.append(wid)
            return active_state["props_map"].get(wid)

        def fake_atspi_empty(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            if args[0] == "snapshot":
                return {
                    "ok": True,
                    "address_url": "https://flow.google.com/project/p1",
                    "has_document": True,
                    "doc_busy": False,
                    "file_dialogs": [],
                    "texts": ["Flow"],
                    "controls": [upload_btn],
                    "cards": [],
                }
            return {"ok": True, "found": False}

        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_browser_main_pids", return_value={self.BROWSER_PID}),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi_empty),
            mock.patch.object(self.driver, "_get_active_x11_window_id", side_effect=lambda: active_state["wid"]),
            mock.patch.object(self.driver, "_read_x11_window_props", side_effect=fake_read_props),
            mock.patch.object(self.driver, "_press_keys") as mock_keys,
            mock.patch.object(self.driver, "_click_control") as mock_click,
        ):
            s_norm1 = self.driver._snapshot(not_submitted=True)
            s_norm2 = self.driver._snapshot(not_submitted=True)
            self.assertEqual(s_norm1["file_dialogs"], [])
            self.assertEqual(s_norm2["file_dialogs"], [])
            # 第二帧主窗口命中缓存，不再重复调 xprop
            self.assertEqual(xprop_calls, [self.PARENT_WID])

            # 切到残留的 Open File 模态窗：_snapshot 认出并填充 file_dialogs；quote 导航前直接阻断、0 点击、0 Escape
            active_state["wid"] = self.ACTIVE_WID
            s_open = self.driver._snapshot(not_submitted=True)
            self.assertEqual(s_open["file_dialogs"], ["Open File"])

            with self.assertRaises(UiDriverError) as err_q:
                self.driver.quote(
                    UiQuoteRequest(
                        channel="flow_video",
                        model_id="omni-flash-1.2",
                        prompt="test modal block",
                        parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none"},
                        output_count=1,
                    )
                )
            self.assertEqual((err_q.exception.code, err_q.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

            # 只读 query 面对残留模态窗安全返回 unknown，0 点击、0 Escape
            q_res = self.driver.query(
                UiQueryRequest(
                    attempt_id="att-modal-block-q",
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 8},
                    task_id="vid-1",
                    output_dir=self.root / "out",
                    meta={},
                    prompt="test modal block",
                )
            )
            self.assertEqual((q_res.state, q_res.not_submitted), ("unknown", False))

            # 上传前已有 Save File 模态窗：_snapshot 与 _trigger_upload_and_select_file 均认出并阻止，严禁点击上传或擅自取消他人弹窗
            active_state["props_map"][self.ACTIVE_WID] = save_dlg_props
            s_save = self.driver._snapshot(not_submitted=True)
            self.assertEqual(s_save["file_dialogs"], ["Save File"])
            png = _make_png(self.root / "blocked-preexisting.png")
            with self.assertRaises(UiDriverError) as err_up:
                self.driver._trigger_upload_and_select_file(
                    {"file_dialogs": [], "controls": [upload_btn], "texts": []},
                    upload_btn,
                    png,
                    media_kind="image",
                )
            self.assertEqual((err_up.exception.code, err_up.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

            mock_click.assert_not_called()
            mock_keys.assert_not_called()

    def test_slow_opening_owned_x11_dialog_succeeds_within_4s_and_only_owned_late_dialog_is_cancelled_on_timeout(self) -> None:
        png = _make_png(self.root / "slow-gtk-open.png")
        parent_props = ui._parse_xprop_output(
            self.REAL_PARENT_XPROP.replace("/var/lib/frame-flow/profiles/cloud-1", str(self.driver._profile_dir))
        )
        open_dlg_props = ui._parse_xprop_output(self.REAL_ACTIVE_XPROP)
        upload_btn = {
            "index": 0,
            "role": "button",
            "name": "Upload image",
            "text": "Upload image",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "bbox": [22, 105, 99, 21],
            "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
        }

        # 慢映射场景：点击后 3.0s 才打开 Open File（超过旧 2.5s 上限、在 4.0s 内）应被成功捕获并送入 _select_file_in_native_dialog
        clock = {"t": 0.0}
        click_time: dict[str, float | None] = {"t": None}

        def fake_mono() -> float:
            return clock["t"]

        def fake_sleep(sec: float) -> None:
            clock["t"] += sec

        def active_wid_slow() -> int:
            if click_time["t"] is not None and (clock["t"] - click_time["t"]) >= 3.0:
                return self.ACTIVE_WID
            return self.PARENT_WID

        def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            if args[0] == "act":
                click_time["t"] = clock["t"]
                return {"ok": True, "do_action": True, "action_attempted": True, "bbox": upload_btn["bbox"]}
            if args[0] == "snapshot":
                return {
                    "ok": True,
                    "address_url": "fixture:8081",
                    "has_document": True,
                    "doc_busy": False,
                    "file_dialogs": [],
                    "texts": ["Upload image", "Button clicked"],
                    "controls": [upload_btn],
                    "cards": [],
                }
            return {"ok": True, "found": False}

        def fake_props(wid: int, fields: Any = ui._X11_XPROP_ACTIVE_FIELDS) -> dict[str, Any] | None:
            if wid == self.PARENT_WID:
                return parent_props
            if wid == self.ACTIVE_WID:
                return {**open_dlg_props, "wm_state": "Normal"}
            return None

        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_browser_main_pids", return_value={self.BROWSER_PID}),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(self.driver, "_get_active_x11_window_id", side_effect=active_wid_slow),
            mock.patch.object(self.driver, "_read_x11_window_props", side_effect=fake_props),
            mock.patch.object(self.driver, "_select_file_in_native_dialog") as mock_select,
            mock.patch.object(ui.time, "monotonic", side_effect=fake_mono),
            mock.patch.object(ui.time, "sleep", side_effect=fake_sleep),
        ):
            self.driver._trigger_upload_and_select_file(
                {"file_dialogs": [], "controls": [upload_btn], "texts": ["Upload image", "Not picked"]},
                upload_btn,
                png,
                media_kind="image",
            )
        mock_select.assert_called_once()
        owned = mock_select.call_args.kwargs.get("owned_x11_dialog")
        self.assertIsNotNone(owned)
        self.assertEqual(owned["window_id"], self.ACTIVE_WID)


class OfficialReferencePickerAndPromptBoxChipTests(unittest.TestCase):
    """Real official Flow reference-image picker + `flow-base-prompt-box` chip AT-SPI & stateful regression tests."""

    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=0.5,
        )

    def test_real_atspi_walk_marks_only_prompt_box_asset_chip_and_rejects_unverified_bare_chips(self) -> None:
        desktop = _FakeAtspiDesktop(address_url="https://flow.google.com/project/proj-real-1", with_file_dialog=False)
        real_chip = desktop._node(
            "button",
            "素材",
            text="\ufffc\ufffc",
            states=["enabled", "focusable", "sensitive", "showing", "visible"],
            bbox=(420, 560, 50, 50),
            children=[desktop._node("section", children=[desktop._node("image", "素材图片")])],
        )
        chip_without_child_image = desktop._node(
            "button",
            "素材",
            text="\ufffc\ufffc",
            states=["enabled", "focusable", "sensitive", "showing", "visible"],
            bbox=(480, 560, 50, 50),
            children=[desktop._node("section")],
        )
        chip_with_wrong_child_image = desktop._node(
            "button",
            "素材",
            text="\ufffc\ufffc",
            states=["enabled", "focusable", "sensitive", "showing", "visible"],
            bbox=(540, 560, 50, 50),
            children=[desktop._node("section", children=[desktop._node("image", "装饰图标")])],
        )
        prompt_box = desktop._node(
            "section",
            attrs={"tag": "flow-base-prompt-box"},
            children=[
                desktop._node(
                    "section",
                    children=[
                        real_chip,
                        chip_without_child_image,
                        chip_with_wrong_child_image,
                        desktop._node("button", "清除提示", bbox=(600, 560, 80, 32)),
                        desktop._node(
                            "entry",
                            "请描述视频内容",
                            text="",
                            states=["enabled", "editable", "multi line", "sensitive", "showing", "visible"],
                            bbox=(420, 620, 500, 44),
                        ),
                        desktop._node("button", "在提示框中添加素材", bbox=(420, 676, 40, 40)),
                    ],
                )
            ],
        )
        stray_outside_chip = desktop._node(
            "button",
            "素材",
            text="\ufffc\ufffc",
            states=["enabled", "focusable", "sensitive", "showing", "visible"],
            bbox=(120, 120, 50, 50),
            children=[desktop._node("section", children=[desktop._node("image", "素材图片")])],
        )
        stray_list_item = desktop._node(
            "list item",
            "00_reference_a1b2c3d4_11223344.jpg 图片",
            text="\ufffc00_reference_a1b2c3d4_11223344.jpg图片",
            states=["enabled", "focusable", "selectable", "sensitive", "showing", "visible"],
        )
        desktop._extra_doc_children = [prompt_box, stray_outside_chip, stray_list_item]
        desktop._rebuild()

        rc, snap = desktop.run("snapshot")
        self.assertEqual(rc, 0)
        self.assertTrue(snap["ok"])

        slots = ui._inspect_composer_media_slots(snap)
        self.assertEqual(slots["reference_slots"], [])
        self.assertEqual(slots["reference_items"], [])
        self.assertEqual(len(slots["prompt_box_asset_chips"]), 1)
        chip = slots["prompt_box_asset_chips"][0]
        self.assertEqual(chip["slot_kind"], "prompt_box_asset_chip")
        self.assertEqual(chip["bbox"], (420, 560, 50, 50))

        # 触发器绝不能误选已挂“素材”chip（点它会删图）或“清除提示”
        trigger = ui._find_image_slot_upload_trigger(snap, "reference")
        self.assertIsNotNone(trigger)
        self.assertEqual(trigger["name"], "在提示框中添加素材")

        # 没有任何本轮弹层精确绑定证据时，孤立的无文件名“素材”chip 绝不能通过 _verify_attached_images_ready
        sha = "a1b2c3d4" + "0" * 56
        with self.assertRaises(UiDriverError) as err_no_ev:
            self.driver._verify_attached_images_ready(snap, [{"role": "reference", "sha256": sha}])
        self.assertEqual((err_no_ev.exception.code, err_no_ev.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

        # 首帧/尾帧模式绝不接受无文件名 reference chip
        with self.assertRaises(UiDriverError) as err_frame:
            self.driver._verify_attached_images_ready(snap, [{"role": "first_frame", "sha256": sha}])
        self.assertEqual((err_frame.exception.code, err_frame.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

    def _run_official_picker_scenario(
        self,
        *,
        attempt_id: str,
        image_specs: list[tuple[str, str, str]],  # [(filename, color, picker_mode: "path_a"|"path_b")]
        project_id: str = "proj-ref-real",
        dirty_initial_chip: bool = False,
        dirty_initial_text: str = "",
        upload_polls: int = 2,
        upload_step_sleep_s: float = 0.0,
        duplicate_picker_row: bool = False,
        wrong_media_type_video: bool = False,
        wrong_extension_row: bool = False,
        no_focus_after_row_click: bool = False,
        ambiguous_other_selected: bool = False,
        add_btn_stays_disabled: bool = False,
        path_b_closes_without_chip: bool = False,
        switch_project_on_attach: bool = False,
        wipe_chip_on_prompt: bool = False,
        shift_y_on_prompt: int = -48,
        chip_below_entry_on_prompt: bool = False,
        upload_timeout_s: float = 45.0,
        total_timeout_s: float | None = None,
    ) -> dict[str, Any]:
        input_dir = self.driver._media_root / attempt_id / "inputs"
        input_dir.mkdir(parents=True, exist_ok=True)
        image_paths: list[tuple[str, pathlib.Path]] = []
        image_inputs: list[dict[str, str]] = []
        for idx, (fname, color, _) in enumerate(image_specs):
            tmp_img = _make_png(self.root / f"src_{attempt_id}_{idx}_{color}.png", color=color)
            digest = sha256_file(tmp_img)
            staged = input_dir / fname.replace("{sha8}", digest[:8])
            shutil.copy2(tmp_img, staged)
            image_paths.append(("reference", staged))
            image_inputs.append({"role": "reference", "sha256": digest})

        first_sha8 = image_inputs[0]["sha256"][:8] if image_inputs else "11111111"
        state: dict[str, Any] = {
            "clock": 0.0,
            "project_id": project_id,
            "popover_open": False,
            "settings_open": False,
            "model_menu_open": False,
            "dialog_open": False,
            "dialog_path": "",
            "prompt": dirty_initial_text,
            "prompt_y_shift": 0,
            "chips": [{"x": 420, "y": 560, "w": 50, "h": 50}] if dirty_initial_chip else [],
            # 模拟项目里预先存在的其他素材（视频、图片以及历史同哈希前缀不同随机后缀的旧参考图）
            "library_rows": [
                {"name": "existing_scene.mp4 视频", "text": "\ufffcexisting_scene.mp4视频", "uploading": False, "focused": False, "selected": False},
                {"name": "other_product.jpg 图片", "text": "\ufffcother_product.jpg图片", "uploading": False, "focused": False, "selected": False},
                {"name": f"00_reference_{first_sha8}_00000000.jpg 图片", "text": f"\ufffc00_reference_{first_sha8}_00000000.jpg图片", "uploading": False, "focused": False, "selected": False},
            ],
            "uploading_countdown": 0,
            "pending_upload_idx": -1,
            "add_btn_enabled": False,
            "row_clicks": 0,
            "add_to_prompt_clicks": 0,
            "chip_clicks": 0,
            "upload_media_clicks": 0,
            "generate_clicks": 0,
            "cards": [],
        }

        def advance_upload_if_needed() -> None:
            if state["uploading_countdown"] > 0:
                state["uploading_countdown"] -= 1
                if state["uploading_countdown"] == 0:
                    for row in state["library_rows"]:
                        if row["uploading"]:
                            row["uploading"] = False
                            row["name"] = row["name"].removeprefix("正在上传 ")

        def build_snap() -> dict[str, Any]:
            ctrls: list[dict[str, Any]] = []
            texts: list[str] = ["1,000 个 Google Flow 点数", "Omni 1.2 Flash"]

            def add(
                role: str,
                name: str,
                *,
                text: str = "",
                states: list[str] | None = None,
                bbox: list[int] | None = None,
                in_prompt_box: bool = False,
                has_prompt_asset_image: bool = False,
            ) -> int:
                idx = len(ctrls)
                obj: dict[str, Any] = {
                    "index": idx,
                    "role": role,
                    "name": name,
                    "text": text,
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "bbox": bbox if bbox is not None else [40, 40 + idx * 10, 120, 32],
                    "states": ["enabled", "sensitive", "showing", "visible"] if states is None else states,
                }
                if in_prompt_box:
                    obj["in_prompt_box"] = True
                if has_prompt_asset_image:
                    obj["has_prompt_asset_image"] = True
                ctrls.append(obj)
                if name:
                    texts.append(name)
                if text:
                    texts.append(text)
                return idx

            entry_y = 620 + state["prompt_y_shift"]
            for ci, ch in enumerate(state["chips"]):
                cy = (entry_y + 20) if (chip_below_entry_on_prompt and state["prompt"]) else (ch["y"] + state["prompt_y_shift"])
                add(
                    "button",
                    "素材",
                    text="\ufffc\ufffc",
                    states=["enabled", "focusable", "sensitive", "showing", "visible"],
                    bbox=[ch["x"], cy, ch["w"], ch["h"]],
                    in_prompt_box=True,
                    has_prompt_asset_image=True,
                )
            if state["chips"]:
                add("button", "清除提示", bbox=[640, 560 + state["prompt_y_shift"], 80, 32], in_prompt_box=True)
            add(
                "entry",
                "请描述视频内容",
                text=state["prompt"],
                states=["enabled", "editable", "multi line", "sensitive", "showing", "visible"],
                bbox=[420, entry_y, 500, 44],
                in_prompt_box=True,
            )
            add("button", "移除命令", bbox=[420, entry_y + 52, 80, 32], in_prompt_box=True)
            trig_states = ["enabled", "sensitive", "showing", "visible"] + (["expanded"] if state["popover_open"] else [])
            add("button", "在提示框中添加素材", states=trig_states, bbox=[510, entry_y + 52, 40, 40], in_prompt_box=True)
            add("button", "设置触发器", text="Omni 1.2 Flash 15 秒 x1", bbox=[560, entry_y + 52, 160, 36])

            if state["popover_open"]:
                add("button", "上传媒体", bbox=[100, 140, 120, 36])
                for row in state["library_rows"]:
                    r_states = ["focusable", "selectable", "sensitive", "showing", "visible"]
                    if not row["uploading"]:
                        r_states.append("enabled")
                    if row["focused"]:
                        r_states.append("focused")
                    if row["selected"]:
                        r_states.append("selected")
                    add("list item", row["name"], text=row["text"], states=r_states, bbox=[100, 200, 260, 48])
                add_states = ["sensitive", "showing", "visible"] + (["enabled"] if state["add_btn_enabled"] else [])
                add("button", "添加到提示", states=add_states, bbox=[260, 420, 110, 36])

            if state["settings_open"]:
                add("radio button", "16:9", states=["enabled", "checked", "showing", "visible"])
                add("radio button", "9:16", states=["enabled", "showing", "visible"])
                add("radio button", "720p", states=["enabled", "checked", "showing", "visible"])
                add("radio button", "x1", states=["enabled", "checked", "showing", "visible"])
                add("button", "选择模型系列", text="Omni 1.2 Flash")
                if state["model_menu_open"]:
                    ctrls.append(
                        {
                            "index": len(ctrls),
                            "role": "menu item",
                            "name": "Omni 1.2 Flash",
                            "text": "Omni 1.2 Flash",
                            "description": "",
                            "in_grid": False,
                            "in_menu": True,
                            "bbox": [600, 460, 180, 32],
                            "states": ["enabled", "sensitive", "showing", "visible"],
                        }
                    )
                ctrls.append(
                    {
                        "index": len(ctrls),
                        "role": "slider",
                        "name": "时长",
                        "text": "15",
                        "description": "",
                        "tag": "input",
                        "duration_seconds": 15,
                        "in_grid": False,
                        "in_menu": False,
                        "bbox": [600, 500, 120, 24],
                        "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
                    }
                )
                texts.extend(["时长", "15 秒", "时长 15 秒 生成将消耗", "20 个点数"])

            gen_states = ["enabled", "sensitive", "showing", "visible"] if state["prompt"] else ["showing", "visible"]
            add("button", "开始生成", states=gen_states, bbox=[860, entry_y + 52, 90, 36])
            return {
                "ok": True,
                "address_url": f"https://flow.google.com/project/{state['project_id']}",
                "has_document": True,
                "doc_busy": False,
                "file_dialogs": ["Open Files"] if state["dialog_open"] else [],
                "texts": texts,
                "controls": ctrls,
                "cards": list(state["cards"]),
                "history_texts": [],
            }

        def attach_one_chip() -> None:
            if switch_project_on_attach:
                state["project_id"] = "proj-switched-other"
            if not path_b_closes_without_chip:
                next_x = 420 + len(state["chips"]) * 58
                state["chips"].append({"x": next_x, "y": 560, "w": 50, "h": 50})
            state["popover_open"] = False
            state["add_btn_enabled"] = False
            for r in state["library_rows"]:
                r["focused"] = False

        def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            cmd = args[0]
            if cmd == "snapshot":
                advance_upload_if_needed()
                return build_snap()
            if cmd == "inspect_file_dialog":
                if not state["dialog_open"]:
                    return {"ok": True, "found": False}
                return {
                    "ok": True,
                    "found": True,
                    "title": "Open Files",
                    "location_entries": [{"text": state["dialog_path"], "bbox": [100, 100, 300, 30]}],
                    "open_buttons": [{"name": "Open", "bbox": [420, 100, 80, 30]}],
                    "cancel_buttons": [{"name": "Cancel", "bbox": [330, 100, 80, 30]}],
                    "error_texts": [],
                }
            if cmd == "file_dialog_act":
                act = args[1]
                if not state["dialog_open"]:
                    return {"ok": True, "found": False}
                if act == "set_path":
                    state["dialog_path"] = args[2]
                    return {"ok": True, "found": True, "has_entry": True, "set_ok": True, "text": args[2], "bbox": [100, 100, 300, 30]}
                if act == "confirm":
                    state["dialog_open"] = False
                    picked_name = pathlib.Path(state["dialog_path"]).name
                    state["pending_upload_idx"] += 1
                    display_name = picked_name
                    if wrong_extension_row:
                        display_name = f"{pathlib.Path(picked_name).stem}.png"
                    media_type = "视频" if wrong_media_type_video else "图片"
                    row_entry = {
                        "name": f"正在上传 {display_name} {media_type}",
                        "text": f"\ufffc{display_name}{media_type}",
                        "uploading": True,
                        "focused": False,
                        "selected": False,
                    }
                    state["library_rows"].insert(0, row_entry)
                    if duplicate_picker_row:
                        state["library_rows"].insert(1, dict(row_entry))
                    state["uploading_countdown"] = max(1, upload_polls)
                    return {"ok": True, "found": True, "do_action": True}
                if act == "cancel":
                    state["dialog_open"] = False
                    return {"ok": True, "found": True, "do_action": True}
            if cmd == "picker_select_image_row":
                want_proj, want_fn, want_st, sel_mode = args[1], args[2], args[3], args[4]
                snap_now = build_snap()
                if want_proj and state["project_id"] != want_proj:
                    return {"ok": True, "do_action": False, "action_attempted": False, "ready_for_bbox_click": False, "reason": "PROJECT_MISMATCH"}
                rows_info = ui._inspect_reference_picker_rows(snap_now, filename=want_fn, stem=want_st)
                if len(rows_info["ready_rows"]) != 1 or rows_info["uploading_rows"] or rows_info["other_matching_rows"]:
                    return {"ok": True, "do_action": False, "action_attempted": False, "ready_for_bbox_click": False, "reason": "AMBIGUOUS_OR_NOT_READY"}
                picked_ctrl = rows_info["ready_rows"][0]
                picked_name = picked_ctrl["name"]
                if sel_mode == "bbox":
                    if {"focused", "selected"} & set(picked_ctrl.get("states", ())):
                        return {"ok": True, "ready_for_bbox_click": False, "reason": "ALREADY_FOCUSED"}
                    state["row_clicks"] += 1
                    return {"ok": True, "ready_for_bbox_click": True, "bbox": list(picked_ctrl["bbox"]), "in_viewport": True}
                state["row_clicks"] += 1
                cur_mode = image_specs[min(state["pending_upload_idx"], len(image_specs) - 1)][2]
                if cur_mode == "path_b":
                    # 现场路径 B：再次打开已有上次选中，点精确 list item 直接关弹层并挂 1 枚“素材”片
                    attach_one_chip()
                    return {"ok": True, "do_action": True, "action_attempted": True, "bbox": list(picked_ctrl["bbox"]), "in_viewport": True}
                # 现场路径 A：首次点击仅让该精确行 focused（不加 selected），并启用唯一“添加到提示”
                for r in state["library_rows"]:
                    r["focused"] = False
                    r["selected"] = False
                for r in state["library_rows"]:
                    if r["name"] == picked_name:
                        if not no_focus_after_row_click:
                            r["focused"] = True
                        break
                if ambiguous_other_selected:
                    for r in state["library_rows"]:
                        if r["name"] != picked_name:
                            r["selected"] = True
                            break
                state["add_btn_enabled"] = not add_btn_stays_disabled
                return {"ok": True, "do_action": True, "action_attempted": True, "bbox": list(picked_ctrl["bbox"]), "in_viewport": True}
            if cmd == "picker_click_add_to_prompt":
                want_proj, want_fn, want_st = args[1], args[2], args[3]
                snap_now = build_snap()
                if want_proj and state["project_id"] != want_proj:
                    return {"ok": True, "do_action": False, "action_attempted": False, "reason": "PROJECT_MISMATCH"}
                rows_info = ui._inspect_reference_picker_rows(snap_now, filename=want_fn, stem=want_st)
                if len(rows_info["ready_rows"]) != 1 or not ({"focused", "selected"} & set(rows_info["ready_rows"][0].get("states", ()))):
                    return {"ok": True, "do_action": False, "action_attempted": False, "reason": "NOT_FOCUSED"}
                add_ctrl = ui._find_picker_add_to_prompt_button(snap_now, require_enabled=True)
                if add_ctrl is None:
                    return {"ok": True, "do_action": False, "action_attempted": False, "reason": "ADD_BUTTON_UNAVAILABLE"}
                state["add_to_prompt_clicks"] += 1
                attach_one_chip()
                return {"ok": True, "do_action": True, "action_attempted": True, "bbox": list(add_ctrl["bbox"]), "in_viewport": True}
            if cmd == "act":
                idx = int(args[1])
                snap_now = build_snap()
                ctrl = snap_now["controls"][idx]
                name = ctrl["name"]
                role = ctrl["role"]
                if role == "button" and name == "素材":
                    state["chip_clicks"] += 1
                    state["chips"].pop(0)
                    return {"ok": True, "do_action": True}
                if name == "在提示框中添加素材":
                    state["popover_open"] = True
                    # 模拟第二次打开选择器时已有上次选中项
                    if state["pending_upload_idx"] >= 0 and state["library_rows"]:
                        state["library_rows"][0]["selected"] = True
                    return {"ok": True, "do_action": True}
                if name == "上传媒体":
                    state["upload_media_clicks"] += 1
                    state["dialog_open"] = True
                    return {"ok": True, "do_action": True}
                if role == "list item":
                    state["row_clicks"] += 1
                    cur_mode = image_specs[min(state["pending_upload_idx"], len(image_specs) - 1)][2]
                    if cur_mode == "path_b":
                        # 现场路径 B：再次打开已有上次选中，点精确 list item 直接关弹层并挂 1 枚“素材”片
                        attach_one_chip()
                        return {"ok": True, "do_action": True}
                    # 现场路径 A：首次点击仅让该精确行 focused（不加 selected），并启用唯一“添加到提示”
                    for r in state["library_rows"]:
                        r["focused"] = False
                        r["selected"] = False
                    for r in state["library_rows"]:
                        if r["name"] == name:
                            if not no_focus_after_row_click:
                                r["focused"] = True
                            break
                    if ambiguous_other_selected:
                        for r in state["library_rows"]:
                            if r["name"] != name:
                                r["selected"] = True
                                break
                    state["add_btn_enabled"] = not add_btn_stays_disabled
                    return {"ok": True, "do_action": True}
                if name == "添加到提示":
                    state["add_to_prompt_clicks"] += 1
                    attach_one_chip()
                    return {"ok": True, "do_action": True}
                if name == "设置触发器":
                    state["settings_open"] = not state["settings_open"]
                    state["model_menu_open"] = False
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                if name == "选择模型系列":
                    state["model_menu_open"] = True
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                if name == "Omni 1.2 Flash" and role == "menu item":
                    state["model_menu_open"] = False
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                if name == "请描述视频内容":
                    return {"ok": True, "focused": True, "has_draft": bool(state["prompt"]), "name": name, "bbox": ctrl["bbox"]}
                if name == "开始生成":
                    state["generate_clicks"] += 1
                    state["cards"].append(
                        {
                            "card_id": ui._video_tile_id(state["prompt"]),
                            "name": state["prompt"],
                            "texts": [state["prompt"], "排队中"],
                            "control_indices": [],
                            "is_grid_tile": True,
                            "video_thumbnail": False,
                            "bbox": [100, 100, 240, 140],
                        }
                    )
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
            raise AssertionError(f"Unexpected atspi args: {args!r}")

        def fake_paste(text: str, *, not_submitted: bool) -> None:
            state["prompt"] = text
            state["prompt_y_shift"] = shift_y_on_prompt
            if wipe_chip_on_prompt and state["chips"]:
                state["chips"].pop()

        def fake_mono() -> float:
            return state["clock"]

        def fake_sleep(sec: float) -> None:
            state["clock"] += upload_step_sleep_s if (upload_step_sleep_s > 0 and state["uploading_countdown"] > 0) else sec

        req = UiSubmitRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="保持主角服装一致走向海边",
            parameters={"aspectRatio": "16:9", "durationSeconds": 15, "imageInputs": image_inputs},
            output_count=1,
            quote_id=f"q-{attempt_id}",
            max_credits=20,
            unit=VIDEO_CREDIT_UNIT,
            image_paths=tuple(image_paths),
            output_dir=self.driver._media_root / attempt_id / "raw",
        )

        orig_attach = self.driver._attach_and_verify_images

        def wrapped_attach(snap: dict[str, Any], **kw: Any) -> tuple[dict[str, Any], list[dict[str, Any]]]:
            kw.setdefault("upload_timeout_s", upload_timeout_s)
            if total_timeout_s is not None:
                kw["total_timeout_s"] = total_timeout_s
            return orig_attach(snap, **kw)

        err: UiDriverError | None = None
        result: Any = None
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_navigate_to_channel", side_effect=lambda *a, **kw: build_snap()),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
            mock.patch.object(self.driver, "_click_bbox", return_value=None),
            mock.patch.object(self.driver, "_press_key", return_value=None),
            mock.patch.object(self.driver, "_paste_text", side_effect=fake_paste),
            mock.patch.object(self.driver, "_press_escape", side_effect=lambda **kw: state.__setitem__("settings_open", False)),
            mock.patch.object(self.driver, "_inspect_x11_file_dialog", return_value={"found": False}),
            mock.patch.object(self.driver, "_get_active_x11_window_id", return_value=None),
            mock.patch.object(self.driver, "_attach_and_verify_images", side_effect=wrapped_attach),
            mock.patch.object(ui.time, "monotonic", side_effect=fake_mono),
            mock.patch.object(ui.time, "sleep", side_effect=fake_sleep),
        ):
            try:
                result = self.driver.submit(req)
            except UiDriverError as exc:
                err = exc
        return {"result": result, "err": err, "state": state}

    def test_official_reference_picker_two_images_covering_both_live_paths_reused_photo_and_prompt_y_shift(self) -> None:
        # 同一底图复用两张（不同 8 位随机后缀），第 1 张走路径 A（focused -> 点添加到提示），第 2 张走路径 B（直接关闭弹层挂第 2 片），填词后 y 整体上移 48px 仍通过
        out = self._run_official_picker_scenario(
            attempt_id="att-ref-picker-both",
            image_specs=[
                ("00_reference_{sha8}_aaaa1111.jpg", "navy", "path_a"),
                ("01_reference_{sha8}_bbbb2222.jpg", "navy", "path_b"),
            ],
            upload_polls=3,
            shift_y_on_prompt=-48,
        )
        self.assertIsNone(out["err"])
        self.assertEqual(out["result"].state, "submitted")
        self.assertFalse(out["result"].not_submitted)
        st = out["state"]
        self.assertEqual(st["upload_media_clicks"], 2)
        self.assertEqual(st["row_clicks"], 2)
        # 仅第 1 张点击“添加到提示”，第 2 张直接关闭并挂图故不再点“添加到提示”
        self.assertEqual(st["add_to_prompt_clicks"], 1)
        # 绝不误点已挂“素材”chip
        self.assertEqual(st["chip_clicks"], 0)
        self.assertEqual(len(st["chips"]), 2)
        self.assertEqual(st["generate_clicks"], 1)

    def test_official_reference_picker_45s_upload_budget_succeeds_at_30s_and_enforces_single_and_total_timeouts(self) -> None:
        # 实测 10-30s 上传在默认 45s 单图预算内成功（旧 15s 会误超时）
        ok_30s = self._run_official_picker_scenario(
            attempt_id="att-ref-30s-ok",
            image_specs=[("00_reference_{sha8}_3030aaaa.jpg", "teal", "path_a")],
            upload_polls=6,
            upload_step_sleep_s=5.0,
        )
        self.assertIsNone(ok_30s["err"])
        self.assertEqual(ok_30s["state"]["generate_clicks"], 1)

        # 单张超过 45s 预算 -> 提交前安全失败，0 生成
        over_45s = self._run_official_picker_scenario(
            attempt_id="att-ref-50s-timeout",
            image_specs=[("00_reference_{sha8}_5050bbbb.jpg", "teal", "path_a")],
            upload_polls=12,
            upload_step_sleep_s=5.0,
        )
        self.assertIsNotNone(over_45s["err"])
        self.assertEqual((over_45s["err"].code, over_45s["err"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(over_45s["state"]["generate_clicks"], 0)

        # 总超时预算：第 1 张耗时 20s 成功后，总预算 25s 限制下第 2 张 15s 上传必须被总超时拦下
        over_total = self._run_official_picker_scenario(
            attempt_id="att-ref-total-timeout",
            image_specs=[
                ("00_reference_{sha8}_1111cccc.jpg", "navy", "path_a"),
                ("01_reference_{sha8}_2222dddd.jpg", "crimson", "path_b"),
            ],
            upload_polls=4,
            upload_step_sleep_s=5.0,
            upload_timeout_s=45.0,
            total_timeout_s=25.0,
        )
        self.assertIsNotNone(over_total["err"])
        self.assertEqual((over_total["err"].code, over_total["err"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(over_total["state"]["generate_clicks"], 0)

    def test_official_reference_picker_rejects_dirty_state_ambiguity_wrong_type_route_drift_and_wiped_chips(self) -> None:
        neg_cases: list[tuple[str, dict[str, Any]]] = [
            ("dirty_initial_chip", {"dirty_initial_chip": True}),
            ("dirty_initial_text", {"dirty_initial_text": "用户未发的草稿"}),
            ("duplicate_same_name_picker_row", {"duplicate_picker_row": True}),
            ("wrong_media_type_video_row", {"wrong_media_type_video": True, "upload_timeout_s": 0.6}),
            ("wrong_extension_row", {"wrong_extension_row": True, "upload_timeout_s": 0.6}),
            ("no_focus_after_row_click", {"no_focus_after_row_click": True, "upload_timeout_s": 0.6}),
            ("ambiguous_other_row_selected", {"ambiguous_other_selected": True, "upload_timeout_s": 0.6}),
            ("add_button_stays_disabled", {"add_btn_stays_disabled": True, "upload_timeout_s": 0.6}),
            ("path_b_closes_without_chip", {"image_specs": [("00_reference_{sha8}_7777eeee.jpg", "navy", "path_b")], "path_b_closes_without_chip": True, "upload_timeout_s": 0.6}),
            ("project_route_switched_on_attach", {"switch_project_on_attach": True, "upload_timeout_s": 0.6}),
            ("chip_wiped_during_prompt_entry", {"wipe_chip_on_prompt": True}),
            ("chip_below_prompt_entry", {"chip_below_entry_on_prompt": True}),
        ]
        for label, extra in neg_cases:
            with self.subTest(neg=label):
                kwargs: dict[str, Any] = {
                    "attempt_id": f"att-neg-{label[:24]}",
                    "image_specs": [("00_reference_{sha8}_9999ffff.jpg", "navy", "path_a")],
                    "upload_polls": 1,
                    **extra,
                }
                out = self._run_official_picker_scenario(**kwargs)
                self.assertIsNotNone(out["err"])
                self.assertEqual((out["err"].code, out["err"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertEqual(out["state"]["generate_clicks"], 0)
                self.assertEqual(out["state"]["chip_clicks"], 0)
                if label in ("dirty_initial_chip", "dirty_initial_text"):
                    self.assertEqual(out["state"]["upload_media_clicks"], 0)
                if label in ("duplicate_same_name_picker_row", "wrong_media_type_video_row", "wrong_extension_row"):
                    self.assertEqual(out["state"]["row_clicks"], 0)
                    self.assertEqual(out["state"]["add_to_prompt_clicks"], 0)
                if label == "no_focus_after_row_click":
                    # 证实未获焦点时允许至多 1 次安全重定位（初始 1 次 + 重定位 1 次 = 2），绝不继续重试或点击“添加到提示”
                    self.assertEqual(out["state"]["row_clicks"], 2)
                    self.assertEqual(out["state"]["add_to_prompt_clicks"], 0)
                if label in ("ambiguous_other_row_selected", "add_button_stays_disabled", "path_b_closes_without_chip"):
                    self.assertEqual(out["state"]["row_clicks"], 1)
                    self.assertEqual(out["state"]["add_to_prompt_clicks"], 0)
                if label == "project_route_switched_on_attach":
                    self.assertEqual(out["state"]["row_clicks"], 1)
                    self.assertEqual(out["state"]["add_to_prompt_clicks"], 1)
                    self.assertEqual(out["state"]["prompt"], "")
                if label in ("chip_wiped_during_prompt_entry", "chip_below_prompt_entry"):
                    self.assertEqual(out["state"]["row_clicks"], 1)
                    self.assertEqual(out["state"]["add_to_prompt_clicks"], 1)
                    self.assertTrue(bool(out["state"]["prompt"]))

    def test_text_only_video_submit_rejects_leftover_prompt_box_asset_chip(self) -> None:
        # 纯文生视频提交前若提示框残留未清理的“素材”chip，必须拒绝生成、绝不带着旧参考图扣点出片
        dirty_snap = {
            "ok": True,
            "address_url": "https://flow.google.com/project/proj-dirty-text",
            "has_document": True,
            "doc_busy": False,
            "file_dialogs": [],
            "texts": ["1000 积分", "Model: Omni 1.2 Flash", "15 秒", "20 积分"],
            "controls": [
                {
                    "index": 0,
                    "role": "button",
                    "name": "素材",
                    "text": "\ufffc\ufffc",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "in_prompt_box": True,
                    "has_prompt_asset_image": True,
                    "bbox": [420, 560, 50, 50],
                    "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
                },
                {
                    "index": 1,
                    "role": "entry",
                    "name": "请描述视频内容",
                    "text": "",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "in_prompt_box": True,
                    "bbox": [420, 620, 500, 44],
                    "states": ["enabled", "editable", "multi line", "sensitive", "showing", "visible"],
                },
            ],
            "cards": [],
        }
        req = UiSubmitRequest(
            attempt_id="att-text-dirty-chip",
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="普通纯文本海浪镜头",
            parameters={"aspectRatio": "16:9", "durationSeconds": 15},
            output_count=1,
            quote_id="q-text-dirty",
            max_credits=20,
            unit=VIDEO_CREDIT_UNIT,
            image_paths=(),
            output_dir=self.driver._media_root / "att-text-dirty-chip" / "raw",
        )
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=dirty_snap),
            mock.patch.object(
                self.driver,
                "_ensure_settings_and_apply_parameters",
                return_value=(dirty_snap, "Omni 1.2 Flash", False),
            ),
            mock.patch.object(self.driver, "_enter_prompt") as mock_enter,
            mock.patch.object(self.driver, "_click_control") as mock_click,
        ):
            with self.assertRaises(UiDriverError) as err:
                self.driver.submit(req)
        self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        mock_enter.assert_not_called()
        mock_click.assert_not_called()

    def test_p0_global_upload_marker_in_grid_or_unrelated_row_does_not_stall_composer_slots(self) -> None:
        """P0 root cause: grid tile / unrelated picker row / pasted prompt text containing upload words must not stall composer."""
        # 1) 项目网格旧卡、无关选择器行、已粘贴提示词里含“正在上传/uploading”均不得把 composer 判成 uploading=True
        scoped_snap = {
            "controls": [
                {
                    "index": 0,
                    "role": "entry",
                    "name": "请描述视频内容",
                    "text": "镜头里屏幕正在上传进度条",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "in_prompt_box": True,
                    "states": ["enabled", "editable", "multi line", "sensitive", "showing", "visible"],
                    "bbox": [420, 620, 500, 44],
                },
                {
                    "index": 1,
                    "role": "list item",
                    "name": "正在上传 older_other_clip.mp4 视频",
                    "text": "\ufffcolder_other_clip.mp4视频",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "states": ["focusable", "selectable", "sensitive", "showing", "visible"],
                    "bbox": [100, 260, 260, 48],
                },
                {
                    "index": 2,
                    "role": "list item",
                    "name": "00_reference_a1b2c3d4_8899aabb.jpg 图片",
                    "text": "\ufffc00_reference_a1b2c3d4_8899aabb.jpg图片",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "states": ["enabled", "focusable", "selectable", "sensitive", "showing", "visible"],
                    "bbox": [100, 200, 260, 48],
                },
            ],
            "cards": [
                {
                    "card_id": "tile-old-grid-1",
                    "name": "正在上传旧素材",
                    "texts": ["正在上传旧素材", "uploading old asset"],
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "bbox": [40, 100, 220, 140],
                }
            ],
            "texts": [
                "正在上传旧素材",
                "uploading old asset",
                "正在上传 older_other_clip.mp4 视频",
                "镜头里屏幕正在上传进度条",
                "00_reference_a1b2c3d4_8899aabb.jpg 图片",
            ],
        }
        slots = ui._inspect_composer_media_slots(scoped_snap)
        self.assertFalse(slots["uploading"])
        self.assertIsNone(slots["upload_error"])

        # 2) 真正的提示框内上传状态（prompt_box_uploading 或独立非网格/非列表/非输入上传提示）仍必须判 uploading=True
        real_uploading_snap = {
            "controls": [],
            "cards": [],
            "texts": ["正在上传媒体"],
        }
        self.assertTrue(ui._inspect_composer_media_slots(real_uploading_snap)["uploading"])

        # 3) 真实编译的 _ATSPI_HELPER_SCRIPT walk()：网格内“正在上传”不置 prompt_box_uploading，提示框内“正在上传”必置 True
        desktop = _FakeAtspiDesktop(address_url="https://flow.google.com/project/proj-upload-scope", with_file_dialog=False)
        grid_card = desktop._node(
            "section",
            attrs={"tag": "flow-grid-tile-container"},
            children=[desktop._node("static", "正在上传旧卡片")],
        )
        prompt_box = desktop._node(
            "section",
            attrs={"tag": "flow-base-prompt-box"},
            children=[desktop._node("entry", "请描述视频内容", text="", states=["enabled", "editable", "multi line", "sensitive", "showing", "visible"])],
        )
        desktop._extra_doc_children = [grid_card, prompt_box]
        desktop._rebuild()
        rc, snap_grid_only = desktop.run("snapshot")
        self.assertEqual(rc, 0)
        self.assertFalse(snap_grid_only.get("prompt_box_uploading", False))
        self.assertFalse(ui._inspect_composer_media_slots(snap_grid_only)["uploading"])

        prompt_box_busy = desktop._node(
            "section",
            attrs={"tag": "flow-base-prompt-box"},
            children=[
                desktop._node("static", "正在上传"),
                desktop._node("entry", "请描述视频内容", text="", states=["enabled", "editable", "multi line", "sensitive", "showing", "visible"]),
            ],
        )
        desktop._extra_doc_children = [grid_card, prompt_box_busy]
        desktop._rebuild()
        rc2, snap_pb_busy = desktop.run("snapshot")
        self.assertEqual(rc2, 0)
        self.assertTrue(snap_pb_busy.get("prompt_box_uploading"))
        self.assertTrue(ui._inspect_composer_media_slots(snap_pb_busy)["uploading"])

    def test_p0_real_atspi_picker_live_verified_select_and_add_resists_index_drift_and_rejects_ambiguity(self) -> None:
        """P0 root cause: live AT-SPI picker commands verify exact filename+nonce+image type, project, focus, and viewport bbox."""
        target_name = "00_reference_a1b2c3d4_ccdd1122.jpg"
        target_stem = "00_reference_a1b2c3d4_ccdd1122"
        desktop = _FakeAtspiDesktop(address_url="https://flow.google.com/project/proj-live-picker", with_file_dialog=False)

        old_video = desktop._node(
            "list item",
            "legacy_clip.mp4 视频",
            text="\ufffclegacy_clip.mp4视频",
            states=["enabled", "focusable", "selectable", "focused", "sensitive", "showing", "visible"],
            bbox=(100, 260, 260, 48),
        )
        top_new_img = desktop._node(
            "list item",
            f"{target_name} 图片",
            text=f"\ufffc{target_name}图片",
            states=["enabled", "focusable", "selectable", "sensitive", "showing", "visible"],
            bbox=(100, 196, 260, 48),
        )
        add_btn = desktop._node(
            "button",
            "添加到提示",
            states=["enabled", "sensitive", "showing", "visible"],
            bbox=(260, 420, 110, 36),
        )
        extra_banner_btn = desktop._node("button", "新插入通知", bbox=(40, 60, 80, 30))

        # 动态插入新按钮与顶行后，不靠旧 index，picker_select_image_row 现场定位到精确图片行而非旧视频行
        desktop._frame_bbox = (0, 0, 1280, 900)
        desktop._doc_bbox = (0, 80, 1280, 820)
        desktop._extra_doc_children = [extra_banner_btn, top_new_img, old_video, add_btn]
        desktop._rebuild()
        desktop.action_log.clear()
        rc, res_act = desktop.run("picker_select_image_row", "proj-live-picker", target_name, target_stem, "action")
        self.assertEqual(rc, 0)
        self.assertTrue(res_act["ok"])
        self.assertTrue(res_act["do_action"])
        self.assertEqual(res_act["bbox"], [100, 196, 260, 48])
        self.assertEqual(desktop.action_log, [("click", f"{target_name} 图片")])

        # 当焦点仍留在旧视频行（目标行未 focused/selected），bbox 模式现场复核通过并返回当前视口内 live bbox，且 0 doAction
        desktop.action_log.clear()
        rc_b, res_bbox = desktop.run("picker_select_image_row", "proj-live-picker", target_name, target_stem, "bbox")
        self.assertEqual(rc_b, 0)
        self.assertTrue(res_bbox["ok"])
        self.assertTrue(res_bbox["ready_for_bbox_click"])
        self.assertEqual(res_bbox["bbox"], [100, 196, 260, 48])
        self.assertEqual(desktop.action_log, [])

        # 目标行中心在视口外时，bbox 模式必须拒绝重定位点击
        oob_img = desktop._node(
            "list item",
            f"{target_name} 图片",
            text=f"\ufffc{target_name}图片",
            states=["enabled", "focusable", "selectable", "sensitive", "showing", "visible"],
            bbox=(100, 1200, 260, 48),
        )
        desktop._extra_doc_children = [extra_banner_btn, oob_img, old_video, add_btn]
        desktop._rebuild()
        rc_oob, res_oob = desktop.run("picker_select_image_row", "proj-live-picker", target_name, target_stem, "bbox")
        self.assertEqual(rc_oob, 0)
        self.assertFalse(res_oob["ready_for_bbox_click"])
        self.assertEqual(res_oob["reason"], "OUT_OF_VIEWPORT")
        desktop._extra_doc_children = [extra_banner_btn, top_new_img, old_video, add_btn]
        desktop._rebuild()

        # 目标行未获焦点时，picker_click_add_to_prompt 必须拒绝（0 点击）
        rc_add_no, res_add_no = desktop.run("picker_click_add_to_prompt", "proj-live-picker", target_name, target_stem)
        self.assertEqual(rc_add_no, 0)
        self.assertFalse(res_add_no["do_action"])
        self.assertEqual(desktop.action_log, [])

        # 目标行仅有 focused（无 selected）且旧视频行失去焦点 -> picker_click_add_to_prompt 现场验证通过并点击“添加到提示”
        old_video._states = ["enabled", "focusable", "selectable", "sensitive", "showing", "visible"]
        top_new_img._states = ["enabled", "focusable", "selectable", "focused", "sensitive", "showing", "visible"]
        rc_add_ok, res_add_ok = desktop.run("picker_click_add_to_prompt", "proj-live-picker", target_name, target_stem)
        self.assertEqual(rc_add_ok, 0)
        self.assertTrue(res_add_ok["do_action"])
        self.assertEqual(desktop.action_log, [("click", "添加到提示")])

        # 反例：项目漂移、双行歧义（旧视频同时 selected）、重复同名行 -> 均 0 点击拒绝
        desktop.action_log.clear()
        rc_proj, res_proj = desktop.run("picker_click_add_to_prompt", "proj-other", target_name, target_stem)
        self.assertEqual(rc_proj, 0)
        self.assertFalse(res_proj["do_action"])
        old_video._states.append("selected")
        rc_amb, res_amb = desktop.run("picker_click_add_to_prompt", "proj-live-picker", target_name, target_stem)
        self.assertEqual(rc_amb, 0)
        self.assertFalse(res_amb["do_action"])
        self.assertEqual(desktop.action_log, [])

    def test_p0_reference_picker_relocates_once_when_focus_stays_on_old_video_under_slow_snapshots(self) -> None:
        """P0 live-incident repro: 35s upload + 4.5s AT-SPI snapshots + top new image while focus stays on old video + grid uploading text."""
        attempt_id = "att-p0-repro-relocate"
        input_dir = self.driver._media_root / attempt_id / "inputs"
        input_dir.mkdir(parents=True, exist_ok=True)
        tmp_img = _make_png(self.root / "p0_src_ref.png", color="navy")
        digest = sha256_file(tmp_img)
        staged = input_dir / f"00_reference_{digest[:8]}_deadbeef.jpg"
        shutil.copy2(tmp_img, staged)

        def run_case(
            case_tag: str,
            *,
            relocate_fixes_focus: bool,
            path_b_on_relocate: bool = False,
            drift_project_on_upload: bool = False,
            wipe_prior_chip_on_2nd: bool = False,
        ) -> dict[str, Any]:
            case_attempt_id = f"{attempt_id}-{case_tag}"
            case_inputs_dir = self.driver._media_root / case_attempt_id / "inputs"
            case_inputs_dir.mkdir(parents=True, exist_ok=True)
            staged_files = [case_inputs_dir / f"00_reference_{digest[:8]}_deadbeef.jpg"]
            if wipe_prior_chip_on_2nd:
                staged_files.append(case_inputs_dir / f"01_reference_{digest[:8]}_cafe1234.jpg")
            for sf in staged_files:
                shutil.copy2(tmp_img, sf)
            active_idx = {"i": 0}
            st: dict[str, Any] = {
                "clock": 0.0,
                "project_id": "proj-p0-real",
                "popover_open": False,
                "settings_open": False,
                "model_menu_open": False,
                "dialog_open": False,
                "dialog_path": "",
                "prompt": "",
                "chips": [],
                "library_rows": [
                    # 初始旧视频行处于 focused（模拟线上真实残留焦点）
                    {"name": "old_take.mp4 视频", "text": "\ufffcold_take.mp4视频", "uploading": False, "focused": True, "selected": False, "bbox": [100, 260, 260, 48]},
                    {"name": "unrelated_bg.jpg 图片", "text": "\ufffcunrelated_bg.jpg图片", "uploading": True, "focused": False, "selected": False, "bbox": [100, 320, 260, 48]},
                ],
                "uploading_countdown": 0,
                "select_action_calls": 0,
                "select_bbox_calls": 0,
                "bbox_clicks": [],
                "add_clicks": 0,
                "generate_clicks": 0,
                "cards": [
                    {
                        "card_id": "tile-old-grid-busy",
                        "name": "旧片正在上传说明",
                        "texts": ["旧片正在上传说明", "uploading"],
                        "is_grid_tile": True,
                        "video_thumbnail": False,
                        "bbox": [40, 100, 220, 140],
                    }
                ],
            }

            def build_snap() -> dict[str, Any]:
                ctrls: list[dict[str, Any]] = []
                texts: list[str] = ["1,000 个 Google Flow 点数", "Omni 1.2 Flash", "旧片正在上传说明", "uploading"]

                def add(role: str, name: str, *, text: str = "", states: list[str] | None = None, bbox: list[int] | None = None, in_prompt_box: bool = False, has_prompt_asset_image: bool = False, extra: dict[str, Any] | None = None) -> None:
                    obj: dict[str, Any] = {
                        "index": len(ctrls),
                        "role": role,
                        "name": name,
                        "text": text,
                        "description": "",
                        "in_grid": False,
                        "in_menu": False,
                        "bbox": bbox if bbox is not None else [40, 40 + len(ctrls) * 10, 120, 32],
                        "states": ["enabled", "sensitive", "showing", "visible"] if states is None else states,
                    }
                    if in_prompt_box:
                        obj["in_prompt_box"] = True
                    if has_prompt_asset_image:
                        obj["has_prompt_asset_image"] = True
                    if extra:
                        obj.update(extra)
                    ctrls.append(obj)
                    if name:
                        texts.append(name)
                    if text:
                        texts.append(text)

                for ch in st["chips"]:
                    add("button", "素材", text="\ufffc\ufffc", states=["enabled", "focusable", "sensitive", "showing", "visible"], bbox=[ch["x"], ch["y"], ch["w"], ch["h"]], in_prompt_box=True, has_prompt_asset_image=True)
                p_extra = {"has_draft": bool(st["prompt"])}
                if st["prompt"]:
                    p_extra["draft_sha256"] = hashlib.sha256(st["prompt"].strip().encode("utf-8")).hexdigest()
                add("entry", "请描述视频内容", text=st["prompt"], states=["enabled", "editable", "multi line", "sensitive", "showing", "visible"], bbox=[420, 620, 500, 44], in_prompt_box=True, extra=p_extra)
                add("button", "移除命令", bbox=[420, 672, 80, 32], in_prompt_box=True)
                trig_states = ["enabled", "sensitive", "showing", "visible"] + (["expanded"] if st["popover_open"] else [])
                add("button", "在提示框中添加素材", states=trig_states, bbox=[510, 672, 40, 40], in_prompt_box=True)
                add("button", "设置触发器", text="Omni 1.2 Flash 15 秒 x1", bbox=[560, 672, 160, 36])
                if st["popover_open"]:
                    add("button", "上传媒体", bbox=[100, 140, 120, 36])
                    for row in st["library_rows"]:
                        r_states = ["focusable", "selectable", "sensitive", "showing", "visible"]
                        if not row["uploading"]:
                            r_states.append("enabled")
                        if row["focused"]:
                            r_states.append("focused")
                        if row["selected"]:
                            r_states.append("selected")
                        add("list item", row["name"], text=row["text"], states=r_states, bbox=row["bbox"])
                    add_enabled = any(
                        r["focused"] and r["name"].startswith(staged_files[min(active_idx["i"], len(staged_files) - 1)].name)
                        for r in st["library_rows"]
                    )
                    add_states = ["sensitive", "showing", "visible"] + (["enabled"] if add_enabled else [])
                    add("button", "添加到提示", states=add_states, bbox=[260, 420, 110, 36])
                if st["settings_open"]:
                    add("radio button", "16:9", states=["enabled", "checked", "showing", "visible"])
                    add("radio button", "9:16", states=["enabled", "showing", "visible"])
                    add("radio button", "720p", states=["enabled", "checked", "showing", "visible"])
                    add("radio button", "x1", states=["enabled", "checked", "showing", "visible"])
                    add("button", "选择模型系列", text="Omni 1.2 Flash")
                    if st["model_menu_open"]:
                        ctrls.append(
                            {
                                "index": len(ctrls),
                                "role": "menu item",
                                "name": "Omni 1.2 Flash",
                                "text": "Omni 1.2 Flash",
                                "description": "",
                                "in_grid": False,
                                "in_menu": True,
                                "bbox": [600, 460, 180, 32],
                                "states": ["enabled", "sensitive", "showing", "visible"],
                            }
                        )
                    add("slider", "时长", text="15", states=["enabled", "focusable", "sensitive", "showing", "visible"], extra={"tag": "input", "duration_seconds": 15})
                    texts.extend(["时长", "15 秒", "时长 15 秒 生成将消耗", "20 个点数"])
                gen_states = ["enabled", "sensitive", "showing", "visible"] if st["prompt"] else ["showing", "visible"]
                add("button", "开始生成", states=gen_states, bbox=[860, 672, 90, 36])
                return {
                    "ok": True,
                    "address_url": f"https://flow.google.com/project/{st['project_id']}",
                    "window_bbox": [0, 0, 1280, 900],
                    "doc_bbox": [0, 80, 1280, 820],
                    "has_document": True,
                    "doc_busy": False,
                    "file_dialogs": ["Open Files"] if st["dialog_open"] else [],
                    "texts": texts,
                    "controls": ctrls,
                    "cards": list(st["cards"]),
                    "history_texts": [],
                }

            def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
                cmd = args[0]
                if cmd == "snapshot":
                    # 模拟真实 4.5s AT-SPI 快照耗时
                    st["clock"] += 4.5
                    cur_sf = staged_files[min(active_idx["i"], len(staged_files) - 1)]
                    if st["uploading_countdown"] > 0:
                        st["uploading_countdown"] -= 1
                        if drift_project_on_upload and st["uploading_countdown"] == 5:
                            st["project_id"] = "proj-drifted-during-upload"
                        if st["uploading_countdown"] == 0:
                            for r in st["library_rows"]:
                                if r["name"].startswith(f"正在上传 {cur_sf.name}"):
                                    r["uploading"] = False
                                    r["name"] = f"{cur_sf.name} 图片"
                                    # 动态插入到顶部的最终坐标，旧视频行仍保持 focused=True
                                    r["bbox"] = [100, 198, 260, 48]
                            if wipe_prior_chip_on_2nd and active_idx["i"] == 1 and st["chips"]:
                                st["chips"].clear()
                    return build_snap()
                if cmd == "inspect_file_dialog":
                    if not st["dialog_open"]:
                        return {"ok": True, "found": False}
                    return {"ok": True, "found": True, "title": "Open Files", "location_entries": [{"text": st["dialog_path"], "bbox": [100, 100, 300, 30]}], "open_buttons": [{"name": "Open", "bbox": [420, 100, 80, 30]}], "cancel_buttons": [{"name": "Cancel", "bbox": [330, 100, 80, 30]}], "error_texts": []}
                if cmd == "file_dialog_act":
                    if args[1] == "set_path":
                        st["dialog_path"] = args[2]
                        return {"ok": True, "found": True, "has_entry": True, "set_ok": True, "text": args[2], "bbox": [100, 100, 300, 30]}
                    if args[1] == "confirm":
                        st["dialog_open"] = False
                        picked_fn = pathlib.Path(st["dialog_path"]).name
                        if wipe_prior_chip_on_2nd and picked_fn == staged_files[-1].name:
                            active_idx["i"] = 1
                        st["library_rows"].insert(0, {"name": f"正在上传 {picked_fn} 图片", "text": f"\ufffc{picked_fn}图片", "uploading": True, "focused": False, "selected": False, "bbox": [100, 210, 260, 48]})
                        st["uploading_countdown"] = 2 if wipe_prior_chip_on_2nd else 7  # ~31.5s 上传
                        return {"ok": True, "found": True, "do_action": True}
                    return {"ok": True, "found": True, "do_action": True}
                if cmd == "picker_select_image_row":
                    st["clock"] += 4.5
                    want_fn = args[2]
                    mode = args[4]
                    target_row = next((r for r in st["library_rows"] if r["name"] == f"{want_fn} 图片" and not r["uploading"]), None)
                    if target_row is None:
                        return {"ok": True, "do_action": False, "reason": "NOT_READY"}
                    if mode == "action":
                        st["select_action_calls"] += 1
                        # 模拟真实 Chromium doAction(0) 返回 True 但焦点仍留在旧视频行！
                        # 且同时行坐标微调，验证后续重定位使用新 live bbox 而非旧坐标
                        target_row["bbox"] = [100, 188, 260, 48]
                        return {"ok": True, "do_action": True, "action_attempted": True, "bbox": list(target_row["bbox"]), "in_viewport": True}
                    if mode == "bbox":
                        st["select_bbox_calls"] += 1
                        if target_row["focused"] or target_row["selected"]:
                            return {"ok": True, "ready_for_bbox_click": False, "reason": "ALREADY_FOCUSED"}
                        return {"ok": True, "ready_for_bbox_click": True, "bbox": list(target_row["bbox"]), "in_viewport": True}
                if cmd == "picker_click_add_to_prompt":
                    st["clock"] += 4.5
                    want_fn = args[2]
                    target_row = next((r for r in st["library_rows"] if r["name"] == f"{want_fn} 图片" and r["focused"] and not r["uploading"]), None)
                    if target_row is None:
                        return {"ok": True, "do_action": False, "action_attempted": False, "reason": "NOT_FOCUSED"}
                    st["add_clicks"] += 1
                    st["chips"].append({"x": 420 + len(st["chips"]) * 58, "y": 560, "w": 50, "h": 50})
                    st["popover_open"] = False
                    return {"ok": True, "do_action": True, "action_attempted": True, "bbox": [260, 420, 110, 36], "in_viewport": True}
                if cmd == "act":
                    snap_now = build_snap()
                    ctrl = snap_now["controls"][int(args[1])]
                    name = ctrl["name"]
                    if name == "在提示框中添加素材":
                        st["popover_open"] = True
                        return {"ok": True, "do_action": True}
                    if name == "上传媒体":
                        st["dialog_open"] = True
                        return {"ok": True, "do_action": True}
                    if name == "设置触发器":
                        st["settings_open"] = not st["settings_open"]
                        st["model_menu_open"] = False
                        return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                    if name == "选择模型系列":
                        st["model_menu_open"] = True
                        return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                    if name == "Omni 1.2 Flash" and ctrl["role"] == "menu item":
                        st["model_menu_open"] = False
                        return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                    if name == "请描述视频内容":
                        return {"ok": True, "focused": True, "has_draft": bool(st["prompt"]), "name": name, "bbox": ctrl["bbox"]}
                    if name == "开始生成":
                        st["generate_clicks"] += 1
                        st["cards"].insert(0, {"card_id": ui._video_tile_id(st["prompt"]), "name": st["prompt"], "texts": [st["prompt"], "排队中"], "control_indices": [], "is_grid_tile": True, "video_thumbnail": False, "bbox": [100, 100, 240, 140]})
                        return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                raise AssertionError(f"Unexpected atspi cmd: {args!r}")

            def fake_click_bbox(bbox: Any, *, not_submitted: bool) -> None:
                st["bbox_clicks"].append(list(bbox))
                cur_sf = staged_files[min(active_idx["i"], len(staged_files) - 1)]
                if st["popover_open"] and list(bbox) == [100, 188, 260, 48]:
                    if path_b_on_relocate:
                        st["chips"].append({"x": 420 + len(st["chips"]) * 58, "y": 560, "w": 50, "h": 50})
                        st["popover_open"] = False
                        return
                    if relocate_fixes_focus:
                        for r in st["library_rows"]:
                            r["focused"] = False
                            r["selected"] = False
                        for r in st["library_rows"]:
                            if r["name"] == f"{cur_sf.name} 图片":
                                r["focused"] = True  # 实测仅 focused，无 selected
                                break

            req = UiSubmitRequest(
                attempt_id=case_attempt_id,
                channel="flow_video",
                model_id="omni-flash-1.2",
                prompt="测试安全重定位并挂图提交的新场景",
                parameters={"aspectRatio": "16:9", "durationSeconds": 15, "imageInputs": [{"role": "reference", "sha256": digest} for _ in staged_files]},
                output_count=1,
                quote_id=f"q-{case_attempt_id}",
                max_credits=20,
                unit=VIDEO_CREDIT_UNIT,
                image_paths=tuple(("reference", sf) for sf in staged_files),
                output_dir=self.driver._media_root / case_attempt_id / "raw",
            )
            err_buf = io.StringIO()
            err: UiDriverError | None = None
            res: Any = None
            with (
                mock.patch("sys.stderr", new=err_buf),
                mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(self.driver, "_navigate_to_channel", side_effect=lambda *a, **kw: build_snap()),
                mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
                mock.patch.object(self.driver, "_click_bbox", side_effect=fake_click_bbox),
                mock.patch.object(self.driver, "_press_key", return_value=None),
                mock.patch.object(self.driver, "_paste_text", side_effect=lambda txt, *, not_submitted: st.__setitem__("prompt", txt)),
                mock.patch.object(self.driver, "_press_escape", side_effect=lambda **kw: st.__setitem__("settings_open", False)),
                mock.patch.object(self.driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(self.driver, "_get_active_x11_window_id", return_value=None),
                mock.patch.object(ui.time, "monotonic", side_effect=lambda: st["clock"]),
                mock.patch.object(ui.time, "sleep", side_effect=lambda s: st.__setitem__("clock", st["clock"] + s)),
            ):
                try:
                    res = self.driver.submit(req)
                except UiDriverError as exc:
                    err = exc
            return {"res": res, "err": err, "st": st, "stderr": err_buf.getvalue()}

        # 正例 A：31.5s 上传 + 4.5s 快照 + 焦点留旧视频 -> 安全重定位至最新 live bbox [100,188,260,48] 一次 -> focused(无selected) -> 点添加到提示 -> 提交成功
        ok_a = run_case("ok-a", relocate_fixes_focus=True)
        self.assertIsNone(ok_a["err"])
        self.assertEqual(ok_a["res"].state, "submitted")
        self.assertEqual(ok_a["st"]["select_action_calls"], 1)
        self.assertEqual(ok_a["st"]["select_bbox_calls"], 1)
        self.assertIn([100, 188, 260, 48], ok_a["st"]["bbox_clicks"])
        self.assertEqual(ok_a["st"]["add_clicks"], 1)
        self.assertEqual(ok_a["st"]["generate_clicks"], 1)
        self.assertIn("stage=picker_relocate", ok_a["stderr"])
        self.assertNotIn(staged.name, ok_a["stderr"])
        self.assertNotIn("测试安全重定位", ok_a["stderr"])

        # 正例 B：重定位点击后弹层直接关闭并新增 1 枚 chip（路径 B）-> 0 次“添加到提示”，直接提交成功
        ok_b = run_case("ok-b", relocate_fixes_focus=False, path_b_on_relocate=True)
        self.assertIsNone(ok_b["err"])
        self.assertEqual(ok_b["res"].state, "submitted")
        self.assertEqual(ok_b["st"]["select_bbox_calls"], 1)
        self.assertEqual(ok_b["st"]["add_clicks"], 0)
        self.assertEqual(ok_b["st"]["generate_clicks"], 1)

        # 反例 1：重定位 1 次后仍未获焦点 -> 严格止步于 CAPABILITY_UNAVAILABLE notSubmitted=True，绝不循环重试、0 次添加到提示、0 次生成
        fail_still = run_case("neg-unfocused", relocate_fixes_focus=False)
        self.assertIsNotNone(fail_still["err"])
        self.assertEqual((fail_still["err"].code, fail_still["err"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(fail_still["st"]["select_action_calls"], 1)
        self.assertEqual(fail_still["st"]["select_bbox_calls"], 1)
        self.assertEqual(fail_still["st"]["add_clicks"], 0)
        self.assertEqual(fail_still["st"]["generate_clicks"], 0)

        # 反例 2：上传等待期间项目路由漂移 -> 0 次选图、0 次生成
        fail_drift = run_case("neg-drift", relocate_fixes_focus=True, drift_project_on_upload=True)
        self.assertIsNotNone(fail_drift["err"])
        self.assertEqual((fail_drift["err"].code, fail_drift["err"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(fail_drift["st"]["select_action_calls"], 0)
        self.assertEqual(fail_drift["st"]["generate_clicks"], 0)
        self.assertIn("reason=project_drift_upload", fail_drift["stderr"])

        # 反例 3：第 2 张上传就绪前前序 chip 被清空 -> 禁止继续选第 2 张，0 次生成
        fail_chip = run_case("neg-chip-lost", relocate_fixes_focus=True, wipe_prior_chip_on_2nd=True)
        self.assertIsNotNone(fail_chip["err"])
        self.assertEqual((fail_chip["err"].code, fail_chip["err"].not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(fail_chip["st"]["select_action_calls"], 1)  # 仅第 1 张，第 2 张被拦在选图前
        self.assertEqual(fail_chip["st"]["generate_clicks"], 0)
        self.assertIn("reason=prior_chip_lost_before_select", fail_chip["stderr"])

    def test_final_preclick_prompt_and_proposal_reverification_blocks_mismatch_and_drift(self) -> None:
        """Final pre-click check must verify pasted prompt hash/text and settings-trigger summary before clicking Generate, and survive slow snapshots."""
        prompt_multiline = "镜头一：缓慢推近玻璃展台。\n\n镜头二：自然光线切回走廊。"
        expected_norm_sha = hashlib.sha256(" ".join(prompt_multiline.strip().split()).encode("utf-8")).hexdigest()

        def run_submit(
            tag: str,
            *,
            entry_after_paste: dict[str, Any],
            trigger_summary: str = "Omni 1.2 Flash 15 秒 x1",
            gen_delay_polls: int = 0,
            snap_cost_s: float = 0.0,
        ) -> tuple[Any, UiDriverError | None, int]:
            st = {"clock": 0.0, "pasted": False, "gen_polls": 0, "gen_clicks": 0, "settings_open": False, "model_menu_open": False}

            def build_snap() -> dict[str, Any]:
                ctrls: list[dict[str, Any]] = []
                texts: list[str] = ["1,000 个 Google Flow 点数", "Omni 1.2 Flash"]
                if not st["pasted"]:
                    e_obj = {
                        "index": 0, "role": "entry", "name": "请描述视频内容", "text": "", "description": "",
                        "in_grid": False, "in_menu": False, "in_prompt_box": True, "has_draft": False,
                        "bbox": [420, 620, 500, 44], "states": ["enabled", "editable", "multi line", "sensitive", "showing", "visible"],
                    }
                else:
                    e_obj = {
                        "index": 0, "role": "entry", "name": "请描述视频内容", "text": "", "description": "",
                        "in_grid": False, "in_menu": False, "in_prompt_box": True,
                        "bbox": [420, 620, 500, 44], "states": ["enabled", "editable", "multi line", "sensitive", "showing", "visible"],
                        **entry_after_paste,
                    }
                ctrls.append(e_obj)
                ctrls.append({"index": 1, "role": "button", "name": "移除命令", "text": "", "description": "", "in_grid": False, "in_menu": False, "in_prompt_box": True, "bbox": [420, 672, 80, 32], "states": ["enabled", "sensitive", "showing", "visible"]})
                ctrls.append({"index": 2, "role": "button", "name": "设置触发器", "text": trigger_summary, "description": "", "in_grid": False, "in_menu": False, "bbox": [560, 672, 160, 36], "states": ["enabled", "sensitive", "showing", "visible"]})
                if st["settings_open"]:
                    ctrls.extend([
                        {"index": 3, "role": "radio button", "name": "16:9", "text": "", "description": "", "in_grid": False, "in_menu": False, "bbox": [600, 360, 60, 30], "states": ["enabled", "checked", "showing", "visible"]},
                        {"index": 4, "role": "radio button", "name": "9:16", "text": "", "description": "", "in_grid": False, "in_menu": False, "bbox": [670, 360, 60, 30], "states": ["enabled", "showing", "visible"]},
                        {"index": 5, "role": "radio button", "name": "720p", "text": "", "description": "", "in_grid": False, "in_menu": False, "bbox": [600, 400, 60, 30], "states": ["enabled", "checked", "showing", "visible"]},
                        {"index": 6, "role": "radio button", "name": "x1", "text": "", "description": "", "in_grid": False, "in_menu": False, "bbox": [600, 430, 60, 30], "states": ["enabled", "checked", "showing", "visible"]},
                        {"index": 7, "role": "button", "name": "选择模型系列", "text": "Omni 1.2 Flash", "description": "", "in_grid": False, "in_menu": False, "bbox": [600, 460, 160, 32], "states": ["enabled", "sensitive", "showing", "visible"]},
                        {"index": 8, "role": "slider", "name": "时长", "text": "15", "description": "", "tag": "input", "duration_seconds": 15, "in_grid": False, "in_menu": False, "bbox": [600, 500, 120, 24], "states": ["enabled", "focusable", "sensitive", "showing", "visible"]},
                    ])
                    if st["model_menu_open"]:
                        ctrls.append({"index": 9, "role": "menu item", "name": "Omni 1.2 Flash", "text": "Omni 1.2 Flash", "description": "", "in_grid": False, "in_menu": True, "bbox": [600, 460, 180, 32], "states": ["enabled", "sensitive", "showing", "visible"]})
                    texts.extend(["时长", "15 秒", "时长 15 秒 生成将消耗", "20 个点数"])
                gen_ready = st["pasted"] and st["gen_polls"] >= gen_delay_polls
                ctrls.append({"index": len(ctrls), "role": "button", "name": "开始生成", "text": "", "description": "", "in_grid": False, "in_menu": False, "bbox": [860, 672, 90, 36], "states": (["enabled", "sensitive", "showing", "visible"] if gen_ready else ["showing", "visible"])})
                return {"ok": True, "address_url": "https://flow.google.com/project/proj-precheck", "has_document": True, "doc_busy": False, "file_dialogs": [], "texts": texts, "controls": ctrls, "cards": [], "history_texts": []}

            def fake_atspi(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
                if args[0] == "snapshot":
                    st["clock"] += snap_cost_s
                    if st["pasted"]:
                        st["gen_polls"] += 1
                    return build_snap()
                if args[0] == "act":
                    ctrl = build_snap()["controls"][int(args[1])]
                    if ctrl["name"] == "设置触发器":
                        st["settings_open"] = not st["settings_open"]
                        st["model_menu_open"] = False
                    elif ctrl["name"] == "选择模型系列":
                        st["model_menu_open"] = True
                    elif ctrl["name"] == "Omni 1.2 Flash" and ctrl["role"] == "menu item":
                        st["model_menu_open"] = False
                    elif ctrl["name"] == "请描述视频内容":
                        return {"ok": True, "focused": True, "has_draft": st["pasted"], "name": ctrl["name"], "bbox": ctrl["bbox"]}
                    elif ctrl["name"] == "开始生成":
                        st["gen_clicks"] += 1
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
                raise AssertionError(f"Unexpected cmd: {args!r}")

            req = UiSubmitRequest(
                attempt_id=f"att-precheck-{tag}",
                channel="flow_video",
                model_id="omni-flash-1.2",
                prompt=prompt_multiline,
                parameters={"aspectRatio": "16:9", "durationSeconds": 15},
                output_count=1,
                quote_id=f"q-precheck-{tag}",
                max_credits=20,
                unit=VIDEO_CREDIT_UNIT,
                image_paths=(),
                output_dir=self.driver._media_root / f"att-precheck-{tag}" / "raw",
            )
            err: UiDriverError | None = None
            res: Any = None
            with (
                mock.patch("sys.stderr", new=io.StringIO()),
                mock.patch.object(self.driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(self.driver, "_navigate_to_channel", side_effect=lambda *a, **kw: build_snap()),
                mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi),
                mock.patch.object(self.driver, "_click_bbox", return_value=None),
                mock.patch.object(self.driver, "_paste_text", side_effect=lambda t, *, not_submitted: st.__setitem__("pasted", True)),
                mock.patch.object(self.driver, "_press_escape", side_effect=lambda **kw: st.__setitem__("settings_open", False)),
                mock.patch.object(ui.time, "monotonic", side_effect=lambda: st["clock"]),
                mock.patch.object(ui.time, "sleep", side_effect=lambda s: st.__setitem__("clock", st["clock"] + s)),
            ):
                try:
                    res = self.driver.submit(req)
                except UiDriverError as exc:
                    err = exc
            return res, err, st["gen_clicks"]

        # 1) 粘贴后草稿为空或散列不符 -> 提交前拦截，0 次生成且无 meta
        for tag, bad_entry in (
            ("empty-after-paste", {"has_draft": False, "text": ""}),
            ("hash-mismatch", {"has_draft": True, "draft_sha256": "f" * 64, "draft_norm_sha256": "e" * 64, "text": "错误提示词"}),
            ("text-truncated", {"has_draft": True, "text": "镜头一：被截断"}),
        ):
            _, err, clicks = run_submit(tag, entry_after_paste=bad_entry)
            self.assertIsNotNone(err, tag)
            self.assertEqual((err.code, err.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            self.assertEqual(clicks, 0)
            self.assertIsNone(self.driver._load_attempt_meta(f"att-precheck-{tag}"))

        # 2) 点击前设置触发器摘要漂移（8 秒或 x2）-> 报 QUOTE_MISMATCH notSubmitted=True，0 次生成
        for tag, bad_summary in (
            ("drift-dur", "Omni 1.2 Flash 8 秒 x1"),
            ("drift-count", "Omni 1.2 Flash 15 秒 x2"),
            ("drift-aspect", "Omni 1.2 Flash 9:16 15 秒 x1"),
        ):
            _, err, clicks = run_submit(
                tag,
                entry_after_paste={"has_draft": True, "draft_norm_sha256": expected_norm_sha},
                trigger_summary=bad_summary,
            )
            self.assertIsNotNone(err, tag)
            self.assertEqual((err.code, err.not_submitted), ("QUOTE_MISMATCH", True))
            self.assertEqual(clicks, 0)

        # 3) 多行提示词经 draft_norm_sha256 核验一致 + 5.0s 慢快照延迟启用“开始生成” -> 正常通过
        res_ok, err_ok, clicks_ok = run_submit(
            "norm-ok-slow-gen",
            entry_after_paste={"has_draft": True, "draft_norm_sha256": expected_norm_sha},
            gen_delay_polls=2,
            snap_cost_s=5.0,
        )
        self.assertIsNone(err_ok)
        self.assertEqual(res_ok.state, "submitted")
        self.assertEqual(clicks_ok, 1)

    def test_first_frame_unavailable_sets_allowlisted_hint_only_when_reference_is_available(self) -> None:
        """When first_frame slot/switcher is absent while reference picker trigger is visible, attach allowlisted hint."""
        sha = "a1b2c3d4" + "0" * 56
        ref_only_snap = {
            "address_url": "https://flow.google.com/project/proj-ref-only",
            "texts": ["1,000 个 Google Flow 点数", "Omni 1.2 Flash"],
            "controls": [
                {
                    "index": 0,
                    "role": "button",
                    "name": "在提示框中添加素材",
                    "text": "",
                    "description": "",
                    "in_grid": False,
                    "in_menu": False,
                    "in_prompt_box": True,
                    "bbox": [510, 672, 40, 40],
                    "states": ["enabled", "sensitive", "showing", "visible"],
                },
            ],
            "cards": [],
        }
        err_buf = io.StringIO()
        with mock.patch("sys.stderr", new=err_buf):
            with self.assertRaises(UiDriverError) as err_ff:
                self.driver._ensure_image_composer_mode(ref_only_snap, [{"role": "first_frame", "sha256": sha}])
        self.assertEqual((err_ff.exception.code, err_ff.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
        self.assertEqual(getattr(err_ff.exception, "capability_hint", None), ui.CAPABILITY_HINT_FIRST_FRAME_UNAVAILABLE)
        self.assertIn("stage=image_mode_capability", err_buf.getvalue())
        self.assertIn("hint=first_frame_slot_unavailable", err_buf.getvalue())

        # 参考图入口同样不可用，或请求本身就是参考图但不可用 -> 不得挂首帧暂缺提示
        empty_snap = {**ref_only_snap, "controls": []}
        for role in ("first_frame", "reference"):
            with mock.patch("sys.stderr", new=io.StringIO()):
                with self.assertRaises(UiDriverError) as err_none:
                    self.driver._ensure_image_composer_mode(empty_snap, [{"role": role, "sha256": sha}])
            self.assertEqual((err_none.exception.code, err_none.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            self.assertIsNone(getattr(err_none.exception, "capability_hint", None))


class FlowUnboundMultiCandidateHistoryAndBackButtonTests(unittest.TestCase):
    """Regressions for unbound x1 same-project historical pre_click_card_ids exclusion
    and unbound detail-page back-button priority over finish-editing fallback."""

    PROJECT_ID = "proj-frame-d-hist"
    # 605+ 字符非隐私完整提示词样本（超过 512 字符截断边界，验证详情单条完整历史精确匹配）
    LONG_PROMPT = (
        "Medium front-facing 16:9 shot inside a sunlit coastal design workshop during late afternoon. "
        "The presenter stands behind a pale oak workbench wearing a tailored slate-blue linen overshirt "
        "over a crisp cream tee, speaking steadily toward the lens with natural eye contact and clear lip motion.\n"
        "Warm sunlight enters from tall north-east windows, casting soft highlights across brass calipers, "
        "rolled architectural drawings, and a matte terracotta mug resting beside a linen notebook. "
        "Camera stays locked on a tripod with subtle shallow depth of field, natural room acoustics only, "
        "no text overlays, clean motion through the entire fifteen-second take."
    )

    def _new_driver(self, root: pathlib.Path) -> ui.OfficialFlowUiDriver:
        return ui.OfficialFlowUiDriver(
            state_dir=root / "state",
            media_root=root / "media",
            home_override=str(root),
            download_timeout_s=0.4,
        )

    @staticmethod
    def _tile_id(title: str, suffix: int = 1) -> str:
        return f"tile-{hashlib.sha256(title.encode()).hexdigest()[:16]}-{suffix}"

    @classmethod
    def _grid_card(
        cls,
        title: str,
        bbox: list[int],
        *,
        video: bool = True,
        card_id: str | None = None,
    ) -> dict[str, Any]:
        return {
            "card_id": card_id or cls._tile_id(title),
            "name": title,
            "is_grid_tile": True,
            "video_thumbnail": video,
            "bbox": list(bbox),
            "texts": [title],
            "control_indices": [],
        }

    @staticmethod
    def _btn(name: str, *, index: int, states: list[str] | None = None) -> dict[str, Any]:
        return {
            "index": index,
            "role": "button",
            "name": name,
            "text": "",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "states": ["enabled", "sensitive", "showing", "visible"] if states is None else states,
        }

    def _build_14_to_17_fixture(
        self,
        *,
        new_on_top: bool = True,
        extra_new_video: bool = False,
        duplicate_new_title_in_grid: bool = False,
        new_title_prefix_in_before: bool = False,
    ) -> dict[str, Any]:
        """Construct the 14-old -> 17-card grid where one older video and one image
        were seen in earlier same-project pre_click_card_ids, leaving one genuinely new video."""
        old_14_cards = [
            self._grid_card(f"Archive Studio Take {i:02d}", [20 + (i % 4) * 210, 420 + (i // 4) * 140, 190, 110], video=(i % 3 != 0))
            for i in range(1, 15)
        ]
        old_14_ids = [c["card_id"] for c in old_14_cards]

        new_title = "Sunlit Workshop Presenter Take"
        old_video_title = "Harbor Dawn Walk"
        old_image_title = "Linen Overshirt Reference Still"
        second_new_title = "Second Unseen Workshop Take"

        new_video_id = self._tile_id(new_title)
        old_video_id = self._tile_id(old_video_title)
        old_image_id = self._tile_id(old_image_title)

        if new_title_prefix_in_before:
            old_14_ids[0] = self._tile_id(new_title, suffix=2)
            old_14_cards[0]["card_id"] = old_14_ids[0]

        top_bbox = [20, 20, 200, 120]
        lower_bbox = [20, 200, 200, 120]
        new_video_card = self._grid_card(new_title, top_bbox if new_on_top else lower_bbox, video=True, card_id=new_video_id)
        old_video_card = self._grid_card(old_video_title, lower_bbox if new_on_top else top_bbox, video=True, card_id=old_video_id)
        old_image_card = self._grid_card(old_image_title, [250, 200, 200, 120], video=False, card_id=old_image_id)

        lead_cards = [new_video_card, old_video_card] if new_on_top else [old_video_card, new_video_card]
        if extra_new_video:
            lead_cards.append(self._grid_card(second_new_title, [250, 20, 200, 120], video=True))
        if duplicate_new_title_in_grid:
            old_image_card["name"] = new_title

        cards = [*lead_cards, old_image_card, *old_14_cards]
        grid_snap = {
            "address_url": f"https://flow.google.com/project/{self.PROJECT_ID}",
            "texts": ["1,140 个 Google Flow 点数"],
            "controls": [],
            "cards": cards,
            "history_texts": [],
        }
        return {
            "old_14_ids": old_14_ids,
            "new_title": new_title,
            "new_video_id": new_video_id,
            "new_video_card": new_video_card,
            "old_video_id": old_video_id,
            "old_image_id": old_image_id,
            "grid_snap": grid_snap,
        }

    def _save_current_attempt(
        self,
        driver: ui.OfficialFlowUiDriver,
        *,
        attempt_id: str,
        old_14_ids: list[str],
        clicked_at_ns: int | None = 2_000_000_000,
        task_id: str | None = None,
        output_count: int = 1,
        project_id: str | None = None,
    ) -> None:
        expected_tile = ui._video_tile_id(self.LONG_PROMPT)
        payload: dict[str, Any] = {
            "attempt_id": attempt_id,
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "output_count": output_count,
            "submitted": True,
            "project_id": self.PROJECT_ID if project_id is None else project_id,
            "expected_tile_id": expected_tile,
            "task_id": task_id,
            "is_grid_tile": task_id is not None,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": list(old_14_ids),
            "duration_seconds": 15,
            "hd_max_credits": None,
            "credits_quoted": 60,
            "observed_balance_before": 1200,
            "staged_media_path": None,
        }
        if clicked_at_ns is not None:
            payload["clicked_at_ns"] = clicked_at_ns
        driver._save_attempt_meta(attempt_id, payload)

    def _save_earlier_attempts(
        self,
        driver: ui.OfficialFlowUiDriver,
        *,
        old_video_id: str,
        old_image_id: str,
        old_14_ids: list[str],
        overrides: dict[str, Any] | None = None,
        omit_keys: tuple[str, ...] = (),
        count: int = 3,
    ) -> None:
        for idx in range(count):
            att_id = f"att-earlier-{idx + 1}"
            record: dict[str, Any] = {
                "attempt_id": att_id,
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "output_count": 1,
                "submitted": True,
                "clicked_at_ns": 1_000_000_000 + idx * 200_000_000,
                "project_id": self.PROJECT_ID,
                "expected_tile_id": ui._video_tile_id(f"earlier synthetic prompt {idx + 1}"),
                "task_id": None,
                "pre_click_cards_observed": True,
                "pre_click_card_ids": [old_video_id, old_image_id, *old_14_ids[:4]],
                "duration_seconds": 15,
                "hd_max_credits": None,
                "staged_media_path": None,
            }
            if overrides:
                record.update(overrides)
            for key in omit_keys:
                record.pop(key, None)
            driver._save_attempt_meta(att_id, record)

    def _detail_snaps(
        self,
        *,
        title: str,
        asset_id: str = "asset-frame-d-new",
        project_id: str | None = None,
        history_texts: list[str] | None = None,
        duration_s: int = 15,
    ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
        proj = self.PROJECT_ID if project_id is None else project_id
        back_btn = self._btn("返回按钮，用于前往上一页", index=1)
        dl_btn = self._btn("下载媒体内容", index=2)
        title_entry = {
            "index": 3,
            "role": "entry",
            "name": "可编辑文本",
            "text": title,
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "states": ["enabled", "sensitive", "editable", "single line", "showing", "visible"],
        }
        orig_item = _menu_item("720p 原始尺寸", index=10)
        detail_closed = {
            "address_url": f"https://flow.google.com/project/{proj}/edit/{asset_id}",
            "texts": ["1,140 个 Google Flow 点数"],
            "controls": [back_btn, dl_btn, title_entry],
            "cards": [],
            "history_texts": [self.LONG_PROMPT] if history_texts is None else history_texts,
            "video_duration_seconds": duration_s,
        }
        detail_menu = {
            **detail_closed,
            "controls": [back_btn, title_entry, orig_item],
        }
        return detail_closed, detail_menu, orig_item

    def test_unbound_x1_history_pre_click_exclusion_recovers_unique_new_video_and_preserves_pre_click_meta(self) -> None:
        """Unbound x1 multi-candidate recovery excludes cards proven old by strictly earlier
        same-project pre_click_card_ids, verifies full 605+ char detail history + title + 15s,
        never relies on grid position, and keeps current pre_click_card_ids unmodified."""
        self.assertGreaterEqual(len(self.LONG_PROMPT), 600)
        for order_label, new_on_top in (("new_on_top", True), ("new_below_old", False)):
            with self.subTest(order=order_label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=new_on_top)
                self._save_earlier_attempts(
                    driver,
                    old_video_id=fx["old_video_id"],
                    old_image_id=fx["old_image_id"],
                    old_14_ids=fx["old_14_ids"],
                )
                att_id = f"att-unbound-{order_label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                detail_closed, detail_menu, orig_item = self._detail_snaps(title=fx["new_title"])

                clicked_boxes: list[list[int]] = []
                clicked_controls: list[dict[str, Any]] = []

                def fake_click(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
                    clicked_controls.append(dict(ctrl))
                    if ctrl["name"] == orig_item["name"]:
                        _make_mp4(driver._browser_downloads_dir / f"{att_id}.mp4", 15, height=720)

                snaps = iter([detail_closed, detail_menu])
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=fx["grid_snap"]),
                    mock.patch.object(driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
                    mock.patch.object(driver, "_move_mouse", return_value=None),
                    mock.patch.object(driver, "_click_bbox", side_effect=lambda b, *, not_submitted: clicked_boxes.append(list(b))),
                    mock.patch.object(driver, "_click_control", side_effect=fake_click),
                    mock.patch.object(driver, "_return_from_asset_detail_to_project_grid", return_value=fx["grid_snap"]),
                    mock.patch.object(driver, "_read_balance_from_account_panel", return_value=(1140, fx["grid_snap"])),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "succeeded")
                self.assertEqual(res.task_id, fx["new_video_id"])
                self.assertIsNotNone(res.media_path)
                self.assertTrue(pathlib.Path(res.media_path).is_file())
                self.assertEqual(clicked_boxes, [fx["new_video_card"]["bbox"]])
                self.assertEqual([c["name"] for c in clicked_controls], ["下载媒体内容", "720p 原始尺寸"])

                saved = driver._load_attempt_meta(att_id)
                self.assertIsNotNone(saved)
                self.assertEqual(saved["task_id"], fx["new_video_id"])
                self.assertEqual(saved["verified_tile_id"], fx["new_video_id"])
                self.assertEqual(saved["verified_asset_id"], "asset-frame-d-new")
                # 严禁回写或篡改当前尝试的 pre_click_card_ids
                self.assertEqual(saved["pre_click_card_ids"], fx["old_14_ids"])

    def test_unbound_x1_history_exclusion_rejects_unqualified_history_ambiguity_and_title_conflicts(self) -> None:
        """Historical pre_click_card_ids exclusion must remain closed (unknown, 0 clicks)
        for missing/unqualified history, bound tasks, non-x1, non-attempt files, multi-remaining,
        post-hoc verified-only evidence, and title conflicts."""
        expected_tile = ui._video_tile_id(self.LONG_PROMPT)
        cases: list[tuple[str, dict[str, Any]]] = [
            ("no_earlier_history", {"save_earlier": False}),
            ("already_bound_task_id", {"current_task_id": expected_tile}),
            ("non_x1_output_count_2", {"output_count": 2}),
            ("different_project_id", {"earlier_overrides": {"project_id": "proj-other-tenant"}}),
            ("same_clicked_at_ns", {"earlier_overrides": {"clicked_at_ns": 2_000_000_000}}),
            ("later_clicked_at_ns", {"earlier_overrides": {"clicked_at_ns": 2_500_000_000}}),
            ("earlier_missing_clicked_at_ns", {"earlier_omit": ("clicked_at_ns",)}),
            ("earlier_bool_clicked_at_ns", {"earlier_overrides": {"clicked_at_ns": True}}),
            ("current_missing_clicked_at_ns", {"current_clicked_at_ns": None}),
            ("unsubmitted_earlier", {"earlier_overrides": {"submitted": False}}),
            ("wrong_channel_earlier", {"earlier_overrides": {"channel": "flow_music"}}),
            ("pre_click_cards_not_observed", {"earlier_overrides": {"pre_click_cards_observed": False}}),
            ("pre_click_cards_observed_missing", {"earlier_omit": ("pre_click_cards_observed",)}),
            ("earlier_pre_click_not_list", {"earlier_overrides": {"pre_click_card_ids": None}}),
            ("post_hoc_verified_and_task_id_only", {"post_hoc_only": True}),
            ("still_two_candidates_after_exclusion", {"extra_new_video": True}),
            ("non_attempt_filename_ignored", {"save_earlier": False, "write_non_attempt_files": True}),
            ("symlink_attempt_file_ignored", {"save_earlier": False, "write_symlink_attempt": True}),
            ("corrupt_28hex_history_file_logged_not_swallowed", {"save_earlier": False, "write_corrupt_28hex": True}),
            ("title_conflict_duplicate_in_grid", {"duplicate_new_title_in_grid": True}),
            ("title_conflict_prefix_in_before", {"new_title_prefix_in_before": True}),
            ("title_conflict_prefix_in_historical_pre_click", {"historical_new_title_prefix": True}),
        ]

        for label, cfg in cases:
            with self.subTest(neg=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(
                    extra_new_video=bool(cfg.get("extra_new_video")),
                    duplicate_new_title_in_grid=bool(cfg.get("duplicate_new_title_in_grid")),
                    new_title_prefix_in_before=bool(cfg.get("new_title_prefix_in_before")),
                )
                if cfg.get("save_earlier", True):
                    overrides = dict(cfg.get("earlier_overrides") or {})
                    if cfg.get("post_hoc_only"):
                        overrides.update(
                            {
                                "pre_click_card_ids": list(fx["old_14_ids"][:2]),
                                "verified_tile_id": fx["old_video_id"],
                                "task_id": fx["old_video_id"],
                                "downloaded_tile_ids": [fx["old_video_id"]],
                            }
                        )
                    if cfg.get("historical_new_title_prefix"):
                        overrides["pre_click_card_ids"] = [
                            fx["old_video_id"],
                            fx["old_image_id"],
                            self._tile_id(fx["new_title"], suffix=2),
                        ]
                    self._save_earlier_attempts(
                        driver,
                        old_video_id=fx["old_video_id"],
                        old_image_id=fx["old_image_id"],
                        old_14_ids=fx["old_14_ids"],
                        overrides=overrides,
                        omit_keys=tuple(cfg.get("earlier_omit") or ()),
                        count=1 if overrides or cfg.get("earlier_omit") else 3,
                    )
                if cfg.get("write_non_attempt_files"):
                    stray_payload = json.dumps(
                        {
                            "attempt_id": "att-stray",
                            "channel": "flow_video",
                            "submitted": True,
                            "clicked_at_ns": 1_000_000_000,
                            "project_id": self.PROJECT_ID,
                            "pre_click_cards_observed": True,
                            "pre_click_card_ids": [fx["old_video_id"], fx["old_image_id"]],
                        }
                    )
                    for bad_name in (
                        "stray_history.json",
                        "nothex_zzzzzzzzzzzzzzzzzzzzz.json",
                        "0123456789abcdef0123456789ab.json.tmp",
                    ):
                        (driver._attempts_dir / bad_name).write_text(stray_payload, encoding="utf-8")
                if cfg.get("write_symlink_attempt"):
                    external_target = pathlib.Path(td) / "external_history.json"
                    external_target.write_text(
                        json.dumps(
                            {
                                "attempt_id": "att-symlink-target",
                                "channel": "flow_video",
                                "submitted": True,
                                "clicked_at_ns": 1_000_000_000,
                                "project_id": self.PROJECT_ID,
                                "pre_click_cards_observed": True,
                                "pre_click_card_ids": [fx["old_video_id"], fx["old_image_id"]],
                            }
                        ),
                        encoding="utf-8",
                    )
                    (driver._attempts_dir / "deadbeefdeadbeefdeadbeef0001.json").symlink_to(external_target)
                corrupt_name = "aaaaaaaaaaaaaaaaaaaaaaaaaaaa.json"
                if cfg.get("write_corrupt_28hex"):
                    (driver._attempts_dir / corrupt_name).write_text("{corrupt-json", encoding="utf-8")

                att_id = f"att-neg-{label}"
                current_task_id = cfg.get("current_task_id")
                output_count = int(cfg.get("output_count", 1))
                self._save_current_attempt(
                    driver,
                    attempt_id=att_id,
                    old_14_ids=fx["old_14_ids"],
                    clicked_at_ns=cfg.get("current_clicked_at_ns", 2_000_000_000),
                    task_id=current_task_id,
                    output_count=output_count,
                )
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": output_count},
                    task_id=current_task_id,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                stderr_buf = io.StringIO()
                with (
                    mock.patch("sys.stderr", new=stderr_buf),
                    mock.patch.object(driver, "_navigate_to_channel", return_value=fx["grid_snap"]),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "unknown")
                click_box.assert_not_called()
                click_ctrl.assert_not_called()
                if cfg.get("write_corrupt_28hex"):
                    err_text = stderr_buf.getvalue()
                    self.assertIn(corrupt_name, err_text)
                    self.assertNotIn(self.LONG_PROMPT[:40], err_text)
                saved = driver._load_attempt_meta(att_id)
                self.assertEqual(saved["task_id"], current_task_id)
                self.assertIsNone(saved.get("verified_tile_id"))
                self.assertEqual(saved["pre_click_card_ids"], fx["old_14_ids"])

    def test_unbound_x1_history_exclusion_requires_full_detail_prompt_title_duration_and_project_match(self) -> None:
        """Even after historical exclusion isolates 1 video tile, detail verification must reject
        tail prompt mismatch (>512 chars), title mismatch, duration mismatch, or project drift
        with zero download clicks and without binding task_id."""
        altered_tail_prompt = self.LONG_PROMPT.replace("fifteen-second take.", "eight-second take.")
        self.assertNotEqual(altered_tail_prompt, self.LONG_PROMPT)
        detail_neg_cases: list[tuple[str, dict[str, Any]]] = [
            ("detail_prompt_tail_mismatch", {"history_texts": [altered_tail_prompt]}),
            ("detail_title_mismatch", {"title": "Completely Different Detail Title"}),
            ("detail_duration_mismatch", {"duration_s": 8}),
            ("detail_wrong_project_route", {"project_id": "proj-other-drifted"}),
        ]

        for label, d_overrides in detail_neg_cases:
            with self.subTest(detail_neg=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=True)
                self._save_earlier_attempts(
                    driver,
                    old_video_id=fx["old_video_id"],
                    old_image_id=fx["old_image_id"],
                    old_14_ids=fx["old_14_ids"],
                )
                att_id = f"att-detail-neg-{label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                detail_closed, _, _ = self._detail_snaps(
                    title=d_overrides.get("title", fx["new_title"]),
                    project_id=d_overrides.get("project_id", self.PROJECT_ID),
                    history_texts=d_overrides.get("history_texts", [self.LONG_PROMPT]),
                    duration_s=d_overrides.get("duration_s", 15),
                )
                clicked_boxes: list[list[int]] = []
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=fx["grid_snap"]),
                    mock.patch.object(driver, "_snapshot", return_value=detail_closed),
                    mock.patch.object(driver, "_move_mouse", return_value=None),
                    mock.patch.object(driver, "_click_bbox", side_effect=lambda b, *, not_submitted: clicked_boxes.append(list(b))),
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "unknown")
                self.assertEqual(clicked_boxes, [fx["new_video_card"]["bbox"]])
                click_ctrl.assert_not_called()
                saved = driver._load_attempt_meta(att_id)
                self.assertIsNone(saved["task_id"])
                self.assertIsNone(saved.get("verified_tile_id"))
                self.assertEqual(saved["pre_click_card_ids"], fx["old_14_ids"])

    def test_unbound_detail_page_prioritizes_unique_back_button_over_finish_editing_and_guards_ambiguity(self) -> None:
        """Unbound detail page exit must prefer a unique back button (keeping verified_editor),
        fall back to finish-editing only when zero back buttons exist, never fall back when
        multiple back buttons exist, and re-verify project grid route after clicking back."""
        other_asset_id = "other-asset-unbound-1"
        expected_editor = f"flow.google.com/project/{self.PROJECT_ID}/edit/{other_asset_id}"

        def _unbound_detail_snap(controls: list[dict[str, Any]]) -> dict[str, Any]:
            return {
                "address_url": f"https://flow.google.com/project/{self.PROJECT_ID}/edit/{other_asset_id}",
                "texts": ["1,140 个 Google Flow 点数"],
                "controls": controls,
                "cards": [],
                "history_texts": ["Earlier unrelated shot prompt"],
                "video_duration_seconds": 15,
            }

        # 1) 正例：双按钮并存优先唯一返回按钮（含单候选与 14->17 历史排除端到端），无返回按钮时回退完成场景编辑
        positive_cases = [
            (
                "dual_zh_back_and_finish_single_candidate",
                [self._btn("返回按钮，用于前往上一页", index=0), self._btn("完成场景编辑", index=1)],
                "返回按钮，用于前往上一页",
                False,
            ),
            (
                "dual_zh_back_and_finish_with_history_exclusion",
                [self._btn("返回按钮，用于前往上一页", index=0), self._btn("完成场景编辑", index=1)],
                "返回按钮，用于前往上一页",
                True,
            ),
            (
                "dual_en_back_and_finish",
                [self._btn("Back", index=0), self._btn("Finish scene editing", index=1)],
                "Back",
                False,
            ),
            (
                "finish_fallback_when_zero_back_buttons",
                [self._btn("完成场景编辑", index=0)],
                "完成场景编辑",
                False,
            ),
        ]
        for label, controls, expected_first_btn, use_history_grid in positive_cases:
            with self.subTest(pos=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=True)
                if use_history_grid:
                    self._save_earlier_attempts(
                        driver,
                        old_video_id=fx["old_video_id"],
                        old_image_id=fx["old_image_id"],
                        old_14_ids=fx["old_14_ids"],
                    )
                    grid_snap = fx["grid_snap"]
                else:
                    # 仅保留 14 张旧卡 + 1 张唯一新视频卡，独立验证返回按钮逻辑不依赖历史排除
                    grid_snap = {
                        **fx["grid_snap"],
                        "cards": [
                            c
                            for c in fx["grid_snap"]["cards"]
                            if c["card_id"] != fx["old_video_id"]
                        ],
                    }
                att_id = f"att-back-pos-{label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                detail_closed, detail_menu, orig_item = self._detail_snaps(title=fx["new_title"])

                clicked_controls: list[dict[str, Any]] = []
                clicked_boxes: list[list[int]] = []

                def fake_click(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
                    clicked_controls.append(dict(ctrl))
                    if ctrl["name"] == orig_item["name"]:
                        _make_mp4(driver._browser_downloads_dir / f"{att_id}.mp4", 15, height=720)

                snaps = iter([grid_snap, detail_closed, detail_menu])
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=_unbound_detail_snap(controls)),
                    mock.patch.object(driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
                    mock.patch.object(driver, "_move_mouse", return_value=None),
                    mock.patch.object(driver, "_click_bbox", side_effect=lambda b, *, not_submitted: clicked_boxes.append(list(b))),
                    mock.patch.object(driver, "_click_control", side_effect=fake_click),
                    mock.patch.object(driver, "_return_from_asset_detail_to_project_grid", return_value=grid_snap),
                    mock.patch.object(driver, "_read_balance_from_account_panel", return_value=(1140, grid_snap)),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "succeeded")
                self.assertEqual(res.task_id, fx["new_video_id"])
                self.assertEqual(clicked_controls[0]["name"], expected_first_btn)
                self.assertEqual(clicked_controls[0].get("verified_editor"), expected_editor)
                self.assertEqual(
                    [c["name"] for c in clicked_controls],
                    [expected_first_btn, "下载媒体内容", "720p 原始尺寸"],
                )
                self.assertEqual(clicked_boxes, [fx["new_video_card"]["bbox"]])

        # 2) 负例：多个返回按钮绝不能回退点击完成场景编辑；多个完成按钮或宽泛无关按钮也不得误点
        zero_click_neg_cases = [
            (
                "duplicate_zh_back_never_falls_back_to_finish",
                [
                    self._btn("返回按钮，用于前往上一页", index=0),
                    self._btn("返回按钮，用于前往上一页", index=1),
                    self._btn("完成场景编辑", index=2),
                ],
            ),
            (
                "mixed_zh_en_back_never_falls_back_to_finish",
                [
                    self._btn("返回按钮，用于前往上一页", index=0),
                    self._btn("Back", index=1),
                    self._btn("完成场景编辑", index=2),
                ],
            ),
            (
                "disabled_back_never_falls_back_to_finish",
                [
                    self._btn("返回按钮，用于前往上一页", index=0, states=["showing", "visible"]),
                    self._btn("完成场景编辑", index=1),
                ],
            ),
            (
                "duplicate_finish_when_zero_back_buttons",
                [
                    self._btn("完成场景编辑", index=0),
                    self._btn("Finish scene editing", index=1),
                ],
            ),
            (
                "wider_unmatched_labels_rejected",
                [
                    self._btn("返回首页", index=0),
                    self._btn("完成编辑", index=1),
                ],
            ),
        ]
        for label, controls in zero_click_neg_cases:
            with self.subTest(zero_click_neg=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=True)
                att_id = f"att-back-neg-{label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=_unbound_detail_snap(controls)),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "unknown")
                click_ctrl.assert_not_called()
                click_box.assert_not_called()

        # 3) 负例：点击唯一返回按钮后若路由漂移到异项目或仍停在详情页，必须停下且零网格点击
        post_back_route_neg_cases = [
            (
                "drifted_to_other_project_grid",
                {
                    "address_url": "https://flow.google.com/project/proj-other-drifted",
                    "texts": ["1,140 个 Google Flow 点数"],
                    "controls": [],
                    "cards": [],
                    "history_texts": [],
                },
            ),
            (
                "stayed_on_detail_page",
                _unbound_detail_snap([self._btn("返回按钮，用于前往上一页", index=0), self._btn("完成场景编辑", index=1)]),
            ),
        ]
        for label, post_snap in post_back_route_neg_cases:
            with self.subTest(post_back_neg=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=True)
                att_id = f"att-back-route-{label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                clicked_controls: list[dict[str, Any]] = []
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                start_snap = _unbound_detail_snap(
                    [self._btn("返回按钮，用于前往上一页", index=0), self._btn("完成场景编辑", index=1)]
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=start_snap),
                    mock.patch.object(driver, "_snapshot", return_value=post_snap),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control", side_effect=lambda c, *, not_submitted: clicked_controls.append(dict(c))),
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "unknown")
                self.assertEqual(len(clicked_controls), 1)
                self.assertEqual(clicked_controls[0]["name"], "返回按钮，用于前往上一页")
                self.assertEqual(clicked_controls[0].get("verified_editor"), expected_editor)
                click_box.assert_not_called()
                saved = driver._load_attempt_meta(att_id)
                self.assertIsNone(saved["task_id"])

    def test_unbound_x1_single_visible_old_candidate_excluded_when_new_card_load_failed_never_retries_or_fails(self) -> None:
        """When the new tile shows '视频加载失败。' (video_thumbnail=False) and the sole remaining
        visible video_thumbnail=True card is proven old by earlier same-project pre_click_card_ids,
        historical exclusion must still run on len(candidates)==1: return unknown (never failed),
        never click the old card, and never click '重试'."""
        cases = (
            ("sole_visible_old_on_screen", [20, 200, 200, 120], True),
            ("sole_visible_old_offscreen_y1869", [20, 1869, 200, 200], True),
            ("load_failed_card_only_no_old_video", None, False),
        )
        for label, old_bbox, keep_old_video in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=True)
                self._save_earlier_attempts(
                    driver,
                    old_video_id=fx["old_video_id"],
                    old_image_id=fx["old_image_id"],
                    old_14_ids=fx["old_14_ids"],
                )
                retry_btn = {
                    **self._btn("重试", index=0),
                    "in_grid": True,
                    "bbox": [40, 80, 72, 32],
                }
                fx["new_video_card"]["video_thumbnail"] = False
                fx["new_video_card"]["texts"] = [fx["new_title"], "视频加载失败。", "重试"]
                fx["new_video_card"]["control_indices"] = [0]
                fx["grid_snap"]["controls"] = [retry_btn]
                fx["grid_snap"]["texts"] = ["1,140 个 Google Flow 点数", "视频加载失败。"]
                if keep_old_video:
                    for c in fx["grid_snap"]["cards"]:
                        if c["card_id"] == fx["old_video_id"]:
                            c["bbox"] = list(old_bbox)
                else:
                    fx["grid_snap"]["cards"] = [
                        c for c in fx["grid_snap"]["cards"] if c["card_id"] != fx["old_video_id"]
                    ]

                # 卡内“视频加载失败。”/英文加载失败属于临时预览加载异常，绝不能被判定为生成失败；真实“生成失败”仍判 failed
                card_st = ui.inspect_card_status(
                    fx["new_video_card"],
                    fx["grid_snap"]["controls"],
                    formats=("mp4", "webm"),
                    page_url=fx["grid_snap"]["address_url"],
                )
                self.assertEqual(card_st["state"], "unknown")
                en_load_fail_st = ui.inspect_card_status(
                    {**fx["new_video_card"], "texts": [fx["new_title"], "Video failed to load."]},
                    fx["grid_snap"]["controls"],
                    formats=("mp4", "webm"),
                    page_url=fx["grid_snap"]["address_url"],
                )
                self.assertEqual(en_load_fail_st["state"], "unknown")
                real_fail_st = ui.inspect_card_status(
                    {**fx["new_video_card"], "texts": [fx["new_title"], "生成失败"]},
                    fx["grid_snap"]["controls"],
                    formats=("mp4", "webm"),
                    page_url=fx["grid_snap"]["address_url"],
                )
                self.assertEqual((real_fail_st["state"], real_fail_st["code"]), ("failed", "GENERATION_FAILED"))

                att_id = f"att-load-fail-{label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=fx["grid_snap"]),
                    mock.patch.object(driver, "_move_mouse") as move_mouse,
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "unknown")
                move_mouse.assert_not_called()
                click_box.assert_not_called()
                click_ctrl.assert_not_called()
                saved = driver._load_attempt_meta(att_id)
                self.assertIsNone(saved["task_id"])
                self.assertIsNone(saved.get("verified_tile_id"))
                self.assertEqual(saved["pre_click_card_ids"], fx["old_14_ids"])

    def test_renamed_video_download_rejects_offscreen_candidate_center_using_real_viewport_bounds(self) -> None:
        """Candidate click must check real window_bbox/doc_bbox bounds (never hardcoded 900):
        reject off-screen centers like y=1969, above doc top, or past right edge, while allowing
        the exact same y=1050 card when the real browser/document viewport is tall enough."""
        # 1) 验证真实 AT-SPI snapshot 采出 window_bbox 与 doc_bbox
        vp_desktop = _FakeAtspiDesktop(
            address_url=f"https://flow.google.com/project/{self.PROJECT_ID}",
            with_file_dialog=False,
            doc_bbox=(0, 80, 1280, 820),
            frame_bbox=(0, 0, 1280, 900),
            include_timeline=False,
        )
        rc, real_snap = vp_desktop.run("snapshot")
        self.assertEqual(rc, 0)
        self.assertEqual(real_snap.get("window_bbox"), [0, 0, 1280, 900])
        self.assertEqual(real_snap.get("doc_bbox"), [0, 80, 1280, 820])

        # 2) 动态视口边界：同一张 y=1050 卡片在 900 高窗口被拒，在 1400 高窗口正常通过
        offscreen_cases = (
            ("below_900_y1869", [20, 1869, 200, 200], [0, 0, 1280, 900], [0, 80, 1280, 820]),
            ("below_900_y1050", [20, 1050, 200, 120], [0, 0, 1280, 900], [0, 80, 1280, 820]),
            ("above_doc_top_y10", [20, 10, 200, 40], [0, 0, 1280, 900], [0, 80, 1280, 820]),
            ("right_of_window_x1220", [1220, 200, 200, 120], [0, 0, 1280, 900], [0, 80, 1280, 820]),
        )
        for label, card_bbox, win_bbox, doc_bbox in offscreen_cases:
            with self.subTest(offscreen=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=True)
                fx["new_video_card"]["bbox"] = list(card_bbox)
                grid_snap = {
                    **fx["grid_snap"],
                    "window_bbox": list(win_bbox),
                    "doc_bbox": list(doc_bbox),
                    "cards": [c for c in fx["grid_snap"]["cards"] if c["card_id"] != fx["old_video_id"]],
                }
                att_id = f"att-vp-neg-{label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=grid_snap),
                    mock.patch.object(driver, "_move_mouse") as move_mouse,
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "unknown")
                move_mouse.assert_not_called()
                click_box.assert_not_called()
                click_ctrl.assert_not_called()
                self.assertIsNone(driver._load_attempt_meta(att_id)["task_id"])

        # 同一张 y=1050（中心 y=1110）卡片在 1400 屏高窗口内应放行并完成取回
        with self.subTest(in_viewport="same_y1050_in_1400_window"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            fx = self._build_14_to_17_fixture(new_on_top=True)
            fx["new_video_card"]["bbox"] = [20, 1050, 200, 120]
            grid_snap = {
                **fx["grid_snap"],
                "window_bbox": [0, 0, 1280, 1400],
                "doc_bbox": [0, 80, 1280, 1320],
                "cards": [c for c in fx["grid_snap"]["cards"] if c["card_id"] != fx["old_video_id"]],
            }
            att_id = "att-vp-pos-1400"
            self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
            detail_closed, detail_menu, orig_item = self._detail_snaps(title=fx["new_title"])
            clicked_boxes: list[list[int]] = []

            def fake_click(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
                if ctrl["name"] == orig_item["name"]:
                    _make_mp4(driver._browser_downloads_dir / f"{att_id}.mp4", 15, height=720)

            snaps = iter([detail_closed, detail_menu])
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1},
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.LONG_PROMPT,
            )
            with (
                mock.patch.object(driver, "_navigate_to_channel", return_value=grid_snap),
                mock.patch.object(driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
                mock.patch.object(driver, "_move_mouse", return_value=None),
                mock.patch.object(driver, "_click_bbox", side_effect=lambda b, *, not_submitted: clicked_boxes.append(list(b))),
                mock.patch.object(driver, "_click_control", side_effect=fake_click),
                mock.patch.object(driver, "_return_from_asset_detail_to_project_grid", return_value=grid_snap),
                mock.patch.object(driver, "_read_balance_from_account_panel", return_value=(1140, grid_snap)),
                mock.patch.object(ui.time, "sleep"),
            ):
                res = driver.query(req)

            self.assertEqual(res.state, "succeeded")
            self.assertEqual(clicked_boxes, [[20, 1050, 200, 120]])

    def test_navigate_to_channel_auth_wall_heavy_marketing_home_and_logged_in_home_distinction(self) -> None:
        """Integrated navigation/query tests through the real AT-SPI helper:
        1) accounts.google.com on entry, after tab switch, or after new navigation returns AUTH_REQUIRED
           without opening extra tabs, switching away, touching login UI, or losing in-flight attempt meta;
        2) file dialog protection takes precedence over auth URL;
        3) signed-out marketing landing page (zh '使用 Google Flow 开启创作'/'使用 Google Flow 创建' & en
           'Create with Google Flow', including heavy >500-node DOM) returns AUTH_REQUIRED without looping;
        4) logged-in Flow home sharing the exact same 'AI Creative Studio' title (with composer or workspace)
           continues normally without false AUTH_REQUIRED."""
        def _bind_real_atspi(desktop: _FakeAtspiDesktop, on_tab_select: Any = None) -> Any:
            def _run(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
                rc, payload = desktop.run(*args)
                if rc != 0:
                    raise ui.UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
                if args and args[0] == "select_channel_tab" and payload.get("matched") and on_tab_select is not None:
                    on_tab_select()
                return payload
            return _run

        # 1) 当前已在 accounts.google.com：quote/submit(not_submitted=True) 与在途 query(not_submitted=False)
        #    及 flow_music 均直接给 AUTH_REQUIRED，绝不切标签、不新开标签、不操作 UI，且保留原单 meta 供登录后继续查询。
        with self.subTest(case="entry_google_auth_wall"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            fx = self._build_14_to_17_fixture(new_on_top=True)
            att_id = "att-auth-inflight"
            self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
            auth_desktop = _FakeAtspiDesktop(
                address_url="https://accounts.google.com/v3/signin/accountchooser",
                with_file_dialog=False,
                doc_title="Sign in - Google Accounts",
                frame_title="Sign in - Google Accounts - Chromium",
                doc_bbox=(0, 80, 1280, 820),
                frame_bbox=(0, 0, 1280, 900),
                include_timeline=False,
            )
            auth_desktop._extra_doc_children = [
                auth_desktop._node("static", "Signed out", text="Signed out"),
                auth_desktop._node("password text", "Enter your password", states=["enabled", "editable", "showing", "visible"]),
            ]
            auth_desktop._rebuild()
            # 确认 snapshot 在 Google 账号页直接短路，绝不读取/返回账号页凭据控件
            rc_auth, auth_snap = auth_desktop.run("snapshot")
            self.assertEqual((rc_auth, auth_snap["controls"], auth_snap["texts"]), (0, [], []))

            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=_bind_real_atspi(auth_desktop)),
                mock.patch.object(ui, "detect_browser") as mock_detect,
                mock.patch.object(ui.subprocess, "run") as mock_sub_run,
            ):
                for ch in ("flow_video", "flow_music"):
                    with self.assertRaises(UiDriverError) as err_pre:
                        driver._navigate_to_channel(ch, preserve_if_same_origin=True, not_submitted=True)
                    self.assertEqual((err_pre.exception.code, err_pre.exception.not_submitted), ("AUTH_REQUIRED", True))

                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.LONG_PROMPT,
                )
                with self.assertRaises(UiDriverError) as err_q:
                    driver.query(req)
                self.assertEqual((err_q.exception.code, err_q.exception.not_submitted), ("AUTH_REQUIRED", False))

            mock_detect.assert_not_called()
            mock_sub_run.assert_not_called()
            self.assertEqual(auth_desktop.action_log, [])
            saved = driver._load_attempt_meta(att_id)
            self.assertTrue(saved["submitted"])
            self.assertIsNone(saved["task_id"])
            self.assertIsNone(saved["staged_media_path"])
            self.assertEqual(saved["pre_click_card_ids"], fx["old_14_ids"])

        # 2) 文件对话框保护优先于 Google auth URL 判断
        with self.subTest(case="file_dialog_precedes_auth_url"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            dlg_auth_desktop = _FakeAtspiDesktop(
                address_url="https://accounts.google.com/v3/signin",
                with_file_dialog=True,
                doc_title="Sign in - Google Accounts",
                frame_title="Sign in - Google Accounts - Chromium",
                include_timeline=False,
            )
            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_run_atspi", side_effect=_bind_real_atspi(dlg_auth_desktop)),
                mock.patch.object(ui, "detect_browser") as mock_detect,
                mock.patch.object(ui.subprocess, "run") as mock_sub_run,
            ):
                with self.assertRaises(UiDriverError) as err_dlg:
                    driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
                self.assertEqual((err_dlg.exception.code, err_dlg.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                paused = driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=False)
                self.assertTrue(paused.get("file_dialogs"))
            mock_detect.assert_not_called()
            mock_sub_run.assert_not_called()

        # 3) 切已有标签落入 accounts.google.com、或新导航重定向到 accounts.google.com：立即 AUTH_REQUIRED，不循环新开标签
        with self.subTest(case="tab_switch_and_new_nav_to_google_auth"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            tab_desktop = _FakeAtspiDesktop(
                address_url="about:blank",
                with_file_dialog=False,
                doc_title="Blank",
                frame_title="Chromium",
                include_timeline=False,
            )
            tab_blank = tab_desktop._node("page tab", "New Tab", states=["enabled", "selected", "showing", "visible"])
            tab_flow = tab_desktop._node("page tab", "Google Flow - Tour", states=["enabled", "showing", "visible"])
            tab_desktop._tabs = [tab_blank, tab_flow]
            tab_desktop._rebuild()

            def _switch_to_auth() -> None:
                tab_desktop._address_url = "https://accounts.google.com/v3/signin/identifier"
                tab_desktop._doc_title = "Sign in - Google Accounts"
                tab_desktop._rebuild()

            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=_bind_real_atspi(tab_desktop, on_tab_select=_switch_to_auth)),
                mock.patch.object(ui, "detect_browser") as mock_detect,
                mock.patch.object(ui.subprocess, "run") as mock_sub_run,
                mock.patch.object(ui.time, "sleep"),
            ):
                with self.assertRaises(UiDriverError) as err_tab:
                    driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=False, expected_project_id=self.PROJECT_ID)
                self.assertEqual((err_tab.exception.code, err_tab.exception.not_submitted), ("AUTH_REQUIRED", False))
            mock_detect.assert_not_called()
            mock_sub_run.assert_not_called()

            # 无可用标签时通过 browser_bin 导航一次后落入 accounts.google.com：直接 AUTH_REQUIRED，不二次新开
            nav_desktop = _FakeAtspiDesktop(
                address_url="about:blank",
                with_file_dialog=False,
                doc_title="Blank",
                frame_title="Chromium",
                include_timeline=False,
            )

            def _launch_to_auth(*_args: Any, **_kwargs: Any) -> Any:
                nav_desktop._address_url = "https://accounts.google.com/v3/signin"
                nav_desktop._doc_title = "Sign in - Google Accounts"
                nav_desktop._rebuild()
                return mock.Mock(returncode=0)

            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=_bind_real_atspi(nav_desktop)),
                mock.patch.object(ui, "detect_browser", return_value="/usr/bin/chromium"),
                mock.patch.object(ui.subprocess, "run", side_effect=_launch_to_auth) as mock_launch,
                mock.patch.object(ui.time, "sleep"),
            ):
                with self.assertRaises(UiDriverError) as err_nav:
                    driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
                self.assertEqual((err_nav.exception.code, err_nav.exception.not_submitted), ("AUTH_REQUIRED", True))
            self.assertEqual(mock_launch.call_count, 1)
            self.assertEqual(nav_desktop.action_log, [])

        # 4) 官方未登录营销首页（含现场实测中文无障碍名「使用 Google Flow 开启创作」/文案「使用 Google Flow 创建」与英文 Create with Google Flow；
        #    覆盖 >500 节点重页短路与常规页两种路径）：均报 AUTH_REQUIRED，不循环新开标签、不点击营销 CTA
        marketing_cases = (
            ("zh_heavy_acc_name_and_visible_text", "使用 Google Flow 开启创作", "", "使用 Google Flow 创建", 520),
            ("zh_visible_label_only", "", "使用 Google Flow 创建", None, 10),
            ("en_heavy_create_with_google_flow", "Create with Google Flow", "Create with Google Flow", None, 520),
        )
        for label, cta_name, cta_text, cta_child_text, filler_count in marketing_cases:
            with self.subTest(marketing=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                fx = self._build_14_to_17_fixture(new_on_top=True)
                att_id = f"att-mkt-{label}"
                self._save_current_attempt(driver, attempt_id=att_id, old_14_ids=fx["old_14_ids"])
                mkt_desktop = _FakeAtspiDesktop(
                    address_url="https://flow.google.com/",
                    with_file_dialog=False,
                    doc_title="Flow - AI Creative Studio",
                    frame_title="Flow - AI Creative Studio - Chromium",
                    doc_bbox=(0, 80, 1280, 820),
                    frame_bbox=(0, 0, 1280, 900),
                    include_timeline=False,
                )
                cta_children = [mkt_desktop._node("static", cta_child_text, text=cta_child_text)] if cta_child_text else []
                mkt_desktop._extra_doc_children = [
                    mkt_desktop._node("button", cta_name, text=cta_text, children=cta_children),
                    *[mkt_desktop._node("static", f"Showcase item {i}") for i in range(filler_count)],
                ]
                mkt_desktop._rebuild()

                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=_bind_real_atspi(mkt_desktop)),
                    mock.patch.object(ui, "detect_browser") as mock_detect,
                    mock.patch.object(ui.subprocess, "run") as mock_sub_run,
                ):
                    with self.assertRaises(UiDriverError) as err_pre:
                        driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
                    self.assertEqual((err_pre.exception.code, err_pre.exception.not_submitted), ("AUTH_REQUIRED", True))

                    req = UiQueryRequest(
                        attempt_id=att_id,
                        channel="flow_video",
                        unit=VIDEO_CREDIT_UNIT,
                        model_id="omni-flash-1.2",
                        parameters={"durationSeconds": 15, "outputCount": 1},
                        task_id=None,
                        output_dir=driver._media_root / att_id / "raw",
                        meta={},
                        prompt=self.LONG_PROMPT,
                    )
                    with self.assertRaises(UiDriverError) as err_q:
                        driver.query(req)
                    self.assertEqual((err_q.exception.code, err_q.exception.not_submitted), ("AUTH_REQUIRED", False))

                mock_detect.assert_not_called()
                mock_sub_run.assert_not_called()
                self.assertEqual(mkt_desktop.action_log, [])
                self.assertTrue(driver._load_attempt_meta(att_id)["submitted"])

        # 5) 同标题 "Flow - AI Creative Studio" 的已登录主页（含真实创作框或项目工作台入口）：绝不误判为未登录营销页
        with self.subTest(case="logged_in_creative_studio_with_composer"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            home_composer = _FakeAtspiDesktop(
                address_url="https://flow.google.com/",
                with_file_dialog=False,
                doc_title="Flow - AI Creative Studio",
                frame_title="Flow - AI Creative Studio - Chromium",
                doc_bbox=(0, 80, 1280, 820),
                frame_bbox=(0, 0, 1280, 900),
                include_timeline=False,
            )
            home_composer._extra_doc_children = [
                home_composer._node(
                    "entry",
                    "请描述视频内容",
                    text="",
                    states=["enabled", "sensitive", "editable", "multi line", "showing", "visible"],
                    editable_text=True,
                ),
                *[home_composer._node("static", f"Gallery card {i}") for i in range(520)],
            ]
            home_composer._rebuild()
            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=_bind_real_atspi(home_composer)),
                mock.patch.object(ui, "detect_browser") as mock_detect,
                mock.patch.object(ui.subprocess, "run") as mock_sub_run,
            ):
                snap_home = driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
            self.assertEqual(snap_home["address_url"], "https://flow.google.com/")
            self.assertFalse(snap_home.get("marketing_landing"))
            mock_detect.assert_not_called()
            mock_sub_run.assert_not_called()

        with self.subTest(case="logged_in_creative_studio_with_new_project_switches_to_project_tab"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            home_projects = _FakeAtspiDesktop(
                address_url="https://flow.google.com/",
                with_file_dialog=False,
                doc_title="Flow - AI Creative Studio",
                frame_title="Flow - AI Creative Studio - Chromium",
                doc_bbox=(0, 80, 1280, 820),
                frame_bbox=(0, 0, 1280, 900),
                include_timeline=False,
            )
            tab_home = home_projects._node("page tab", "Flow - AI Creative Studio", states=["enabled", "selected", "showing", "visible"])
            tab_proj = home_projects._node("page tab", "Google Flow - Tour Project", states=["enabled", "showing", "visible"])
            home_projects._tabs = [tab_home, tab_proj]
            home_projects._extra_doc_children = [
                home_projects._node("button", "新建项目", text="新建项目"),
            ]
            home_projects._rebuild()

            def _switch_to_project() -> None:
                home_projects._address_url = f"https://flow.google.com/project/{self.PROJECT_ID}"
                home_projects._doc_title = "Google Flow - Tour Project"
                home_projects._extra_doc_children = [
                    home_projects._node(
                        "entry",
                        "请描述视频内容",
                        text="",
                        states=["enabled", "sensitive", "editable", "multi line", "showing", "visible"],
                        editable_text=True,
                    ),
                ]
                home_projects._rebuild()

            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=_bind_real_atspi(home_projects, on_tab_select=_switch_to_project)),
                mock.patch.object(ui, "detect_browser") as mock_detect,
                mock.patch.object(ui.subprocess, "run") as mock_sub_run,
                mock.patch.object(ui.time, "sleep"),
            ):
                snap_proj = driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
            self.assertEqual(snap_proj["address_url"], f"https://flow.google.com/project/{self.PROJECT_ID}")
            mock_detect.assert_not_called()
            mock_sub_run.assert_not_called()


class FlowUnboundFailedCardReuseVerifyTests(unittest.TestCase):
    """Live AT-SPI end-to-end & security-boundary tests for unbound Flow failed video tile verification."""

    PROJECT_ID = "proj-failed-verify-3"
    # 超过 512 字节也能在 prompt entry 子树内准确取文（不受 page texts 512 限制），另覆盖 298 字实测长度。
    SHOT3_PROMPT = (
        "Digital presenter speaking warmly in a modern sunlit studio, introducing the Frame video workflow "
        "with subtle hand gestures and natural eye contact toward the camera, crisp 16:9 composition, soft key light, "
        "shallow depth of field, steady medium shot, calm professional pacing throughout the 15s."
    )
    LONG_620_PROMPT = (
        "Digital presenter speaking calmly in a bright architectural gallery, walking slowly past glass partitions "
        "while describing multi-source video production with clear diction and composed posture. "
    ) * 4
    FAILED_AUTO_TITLE = "Digital presenter spea"

    def _new_driver(self, root: pathlib.Path) -> ui.OfficialFlowUiDriver:
        return ui.OfficialFlowUiDriver(
            state_dir=root / "state",
            media_root=root / "media",
            profile="cloud-1",
            channel_urls={
                "flow_video": "https://flow.google.com/",
                "flow_music": "https://www.flowmusic.app/",
            },
        )

    def _tile_id(self, title: str, occ: int = 1) -> str:
        return f"tile-{hashlib.sha256(title.encode('utf-8')).hexdigest()[:16]}-{occ}"

    def _make_project_desktop(
        self,
        *,
        prompt_to_restore: str,
        failed_title: str = FAILED_AUTO_TITLE,
        failed_lines: Sequence[str] = (
            "失败",
            "This result was blocked because it may include a prominent person. Send feedback if you think this may be an error.",
            "我们将退还本次生成的费用。退款可能需要几分钟才会到账。",
        ),
        restore_chips: int = 1,
        initial_draft_text: str = "",
        initial_chips: int = 0,
        reuse_actions: tuple[str, ...] = ("press", "showContextMenu"),
        clear_actions: tuple[str, ...] = ("press", "showContextMenu"),
        failed_position: str = "before_anchor",
        extra_new_card_before_anchor: bool = False,
        failed_has_thumbnail: bool = False,
        open_dialog: bool = False,
        open_menu: bool = False,
        global_prompt_decoy: str | None = None,
        on_after_reuse: Any = None,
        include_reuse_button: bool = True,
    ) -> tuple[_FakeAtspiDesktop, dict[str, Any]]:
        desktop = _FakeAtspiDesktop(
            address_url=f"https://flow.google.com/project/{self.PROJECT_ID}",
            with_file_dialog=False,
            doc_title="Google Flow - Tour Project",
            frame_title="Google Flow - Tour Project - Chromium",
            doc_bbox=(0, 80, 1280, 820),
            frame_bbox=(0, 0, 1280, 900),
            include_timeline=False,
        )
        old_titles = [f"Old project video shot {i}" for i in range(18)]
        old_ids = [self._tile_id(t, 1) for t in old_titles]
        state: dict[str, Any] = {
            "draft_text": initial_draft_text,
            "chips": initial_chips,
            "chips_missing_image": 0,
            "show_clear": bool(initial_draft_text or initial_chips),
            "extra_clear_buttons": 0,
            "hover_buttons_on_old_tile": 0,
            "remove_slot_button": False,
            "old_ids": old_ids,
            "failed_card_id": self._tile_id(failed_title, 1),
        }

        def rebuild_tree() -> None:
            def _make_reuse_cb() -> Any:
                def _cb(act_name: str) -> None:
                    if act_name != "press":
                        return
                    state["draft_text"] = prompt_to_restore
                    state["chips"] = restore_chips
                    state["show_clear"] = True
                    if on_after_reuse is not None:
                        on_after_reuse(state)
                    rebuild_tree()
                return _cb

            def _make_clear_cb() -> Any:
                def _cb(act_name: str) -> None:
                    if act_name != "press":
                        return
                    state["draft_text"] = ""
                    state["chips"] = 0
                    state["show_clear"] = False
                    rebuild_tree()
                return _cb

            card_children: list[Any] = []
            if failed_has_thumbnail:
                card_children.append(desktop._node("image", "生成的视频缩略图", bbox=(20, 140, 180, 100)))
            for line in failed_lines:
                card_children.append(desktop._node("static", line))
            card_children.append(
                desktop._node("link", "此处", text="此处", actions=("press", "showContextMenu"), bbox=(20, 260, 40, 20))
            )
            card_children.append(
                desktop._node("button", "重试", text="", actions=("press", "showContextMenu"), bbox=(60, 260, 32, 32))
            )
            if include_reuse_button:
                card_children.append(
                    desktop._node(
                        "button",
                        "重复使用提示",
                        text="\ufffc",
                        actions=reuse_actions,
                        on_named_action=_make_reuse_cb(),
                        bbox=(100, 260, 32, 32),
                    )
                )
            card_children.append(
                desktop._node("button", "删除", text="", actions=("press", "showContextMenu"), bbox=(140, 260, 32, 32))
            )
            failed_tile = desktop._node(
                "panel",
                failed_title,
                attrs={"tag": "flow-grid-tile-container"},
                children=[desktop._node("section", children=card_children)],
                bbox=(20, 120, 220, 200),
            )
            old_tiles = []
            for i in range(16):
                old_children: list[Any] = [
                    desktop._node("image", "生成的视频缩略图", bbox=(260, 120 + i * 20, 180, 100))
                ]
                if i == 0:
                    for hi in range(int(state["hover_buttons_on_old_tile"])):
                        old_children.append(
                            desktop._node(
                                "button",
                                "重复使用提示" if hi == 0 else f"悬停动作{hi}",
                                text="\ufffc",
                                actions=("press", "showContextMenu"),
                                bbox=(300 + hi * 36, 260, 32, 32),
                            )
                        )
                old_tiles.append(
                    desktop._node(
                        "panel",
                        old_titles[i],
                        attrs={"tag": "flow-grid-tile-container"},
                        children=old_children,
                        bbox=(260, 120 + i * 20, 220, 160),
                    )
                )
            if failed_position == "before_anchor":
                grid_tiles = [failed_tile, *old_tiles]
                if extra_new_card_before_anchor:
                    extra_tile = desktop._node(
                        "panel",
                        "Another simultaneous card",
                        attrs={"tag": "flow-grid-tile-container"},
                        children=[desktop._node("static", "生成中")],
                        bbox=(20, 340, 220, 160),
                    )
                    grid_tiles = [failed_tile, extra_tile, *old_tiles]
            else:
                grid_tiles = [*old_tiles, failed_tile]

            # 模拟真实 Chromium contenteditable: entry.text="\ufffc"，正文落在 child paragraph 中。
            if state["draft_text"]:
                entry_children = [
                    desktop._node(
                        "paragraph",
                        text=state["draft_text"],
                        states=["showing", "visible"],
                        children=[desktop._node("static", state["draft_text"], states=["showing", "visible"])],
                    )
                ]
                entry_text = "\ufffc"
            else:
                entry_children = []
                entry_text = ""

            prompt_entry = desktop._node(
                "entry",
                "请描述视频内容",
                text=entry_text,
                states=["enabled", "sensitive", "editable", "multi line", "showing", "visible"],
                editable_text=True,
                children=entry_children,
                bbox=(300, 740, 480, 40),
            )
            box_children: list[Any] = []
            for ci in range(int(state["chips"])):
                box_children.append(
                    desktop._node(
                        "button",
                        "素材",
                        text="\ufffc\ufffc",
                        actions=("press", "showContextMenu"),
                        children=[
                            desktop._node(
                                "section",
                                children=[desktop._node("image", "素材图片", bbox=(310 + ci * 56, 680, 50, 50))],
                            )
                        ],
                        bbox=(310 + ci * 56, 680, 50, 50),
                    )
                )
            for mi in range(int(state["chips_missing_image"])):
                box_children.append(
                    desktop._node(
                        "button",
                        "素材",
                        text="\ufffc",
                        actions=("press", "showContextMenu"),
                        children=[],
                        bbox=(310 + (int(state["chips"]) + mi) * 56, 680, 50, 50),
                    )
                )
            if state["remove_slot_button"]:
                box_children.append(
                    desktop._node(
                        "button",
                        "移除首帧",
                        text="移除首帧",
                        actions=("press", "showContextMenu"),
                        bbox=(460, 680, 80, 32),
                    )
                )
            if state["show_clear"]:
                for eci in range(1 + int(state["extra_clear_buttons"])):
                    box_children.append(
                        desktop._node(
                            "button",
                            "清除提示",
                            text="\ufffc",
                            actions=clear_actions,
                            on_named_action=_make_clear_cb(),
                            bbox=(720 + eci * 88, 680, 80, 32),
                        )
                    )
            box_children.extend([
                prompt_entry,
                desktop._node("button", "在提示框中添加素材", actions=("press", "showContextMenu"), bbox=(310, 790, 40, 40)),
                desktop._node("button", "开始生成", actions=("press", "showContextMenu"), bbox=(760, 790, 90, 36)),
            ])
            prompt_box = desktop._node(
                "section",
                attrs={"tag": "flow-base-prompt-box"},
                children=[desktop._node("section", children=box_children)],
                bbox=(280, 660, 600, 190),
            )
            extras: list[Any] = [
                desktop._node("section", attrs={"tag": "cdk-virtual-scroll-viewport"}, children=grid_tiles),
                prompt_box,
            ]
            if global_prompt_decoy:
                extras.append(desktop._node("static", global_prompt_decoy, text=global_prompt_decoy))
            if open_dialog:
                extras.append(desktop._node("dialog", "提示弹窗", states=["enabled", "showing", "visible"]))
            if open_menu:
                extras.append(
                    desktop._node(
                        "popup menu",
                        states=["enabled", "showing", "visible"],
                        children=[desktop._node("menu item", "选项 A")],
                    )
                )
            desktop._extra_doc_children = extras
            desktop._rebuild()

        rebuild_tree()
        state["rebuild"] = rebuild_tree
        return desktop, state

    def _save_submitted_attempt(
        self,
        driver: ui.OfficialFlowUiDriver,
        *,
        attempt_id: str,
        prompt: str,
        pre_click_card_ids: list[str],
        attached_images: list[dict[str, str]] | None = None,
    ) -> dict[str, Any]:
        meta: dict[str, Any] = {
            "attempt_id": attempt_id,
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "output_count": 1,
            "duration_seconds": 15,
            "submitted": True,
            "clicked_at_ns": 2_000_000_000,
            "credits_quoted": 10,
            "observed_balance_before": 1140,
            "project_id": self.PROJECT_ID,
            "expected_tile_id": ui._video_tile_id(prompt),
            "pre_click_card_ids": list(pre_click_card_ids),
            "pre_click_cards_observed": True,
            "prompt_snippet": prompt.strip()[:48],
            "task_id": None,
            "staged_media_path": None,
            "content_type": None,
        }
        if attached_images is not None:
            meta["attached_images"] = attached_images
        driver._save_attempt_meta(attempt_id, meta)
        return meta

    def _bind_atspi(
        self,
        desktop: _FakeAtspiDesktop,
        *,
        before_clear: Any = None,
        on_snapshot: Any = None,
        call_log: list[tuple[str, ...]] | None = None,
    ) -> Any:
        def _run(*args: str, not_submitted: bool, timeout_s: float | None = None) -> dict[str, Any]:
            if call_log is not None:
                call_log.append(tuple(args))
            if args and args[0] == "snapshot" and on_snapshot is not None:
                on_snapshot()
            if args and args[0] == "clear_reused_prompt" and before_clear is not None:
                before_clear()
            rc, payload = desktop.run(*args)
            if rc != 0:
                raise ui.UiDriverError("BROWSER_UNAVAILABLE", not_submitted=not_submitted)
            return payload
        return _run

    def test_unbound_prominent_person_and_generic_refund_verify_via_live_press_clear_persist_and_cancel_reuse(self) -> None:
        """End-to-end live AT-SPI verification for prominent person (POLICY_BLOCKED, incl. >512 chars) and
        generic refund (PROVIDER_REJECTED): exact `press` only, zero coordinate clicks, prompt-box-scoped
        `\ufffc` draft text check, atomic persistence, clean clear, and zero-UI repeat query/cancel."""
        cases = (
            (
                "prominent_person_298",
                self.SHOT3_PROMPT,
                (
                    "失败",
                    "This result was blocked because it may include a prominent person. Send feedback if you think this may be an error.",
                    "我们将退还本次生成的费用。退款可能需要几分钟才会到账。",
                ),
                1,
                "POLICY_BLOCKED",
            ),
            (
                "prominent_person_over_512",
                self.LONG_620_PROMPT,
                (
                    "失败",
                    "This result was blocked because it may include a prominent person. Send feedback if you think this may be an error.",
                    "我们将退还本次生成的费用。退款可能需要几分钟才会到账。",
                ),
                1,
                "POLICY_BLOCKED",
            ),
            (
                "generic_refund_provider_rejected",
                self.SHOT3_PROMPT,
                (
                    "失败",
                    "我们发现了一些异常活动。请注意，修改页面的浏览器扩展程序可能会导致问题。",
                    "我们将退还本次生成的费用。退款可能需要几分钟才会到账。",
                ),
                0,
                "PROVIDER_REJECTED",
            ),
        )
        for label, prompt, lines, ref_count, expected_code in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                desktop, state = self._make_project_desktop(
                    prompt_to_restore=prompt,
                    failed_lines=lines,
                    restore_chips=ref_count,
                )
                att_id = f"att-pos-{label}"
                imgs = [{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}] if ref_count else None
                self._save_submitted_attempt(
                    driver,
                    attempt_id=att_id,
                    prompt=prompt,
                    pre_click_card_ids=state["old_ids"],
                    attached_images=imgs,
                )
                params: dict[str, Any] = {"durationSeconds": 15, "outputCount": 1}
                if ref_count:
                    params["imageInputs"] = [{"role": "reference", "sha256": "a" * 64}]
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters=params,
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=prompt,
                )
                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_move_mouse") as move_mouse,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual((res.state, res.code, res.task_id), ("failed", expected_code, state["failed_card_id"]))
                self.assertIsNone(res.credits_spent)
                self.assertIs(res.not_submitted, False)
                # 零坐标点击，且仅对白名单按钮执行精确 press（绝不碰 showContextMenu/重试/删除/开始生成/此处）。
                click_box.assert_not_called()
                move_mouse.assert_not_called()
                click_ctrl.assert_not_called()
                self.assertEqual(desktop.action_log, [("press", "重复使用提示"), ("press", "清除提示")])
                # 页面恢复空白，无草稿、无芯片、无清除提示。
                rc_end, snap_end = desktop.run("snapshot")
                self.assertEqual(rc_end, 0)
                self.assertTrue(ui._inspect_prompt_box_state(snap_end)["is_blank"])
                # 原子落盘核实证据，不含原始提示正文。
                saved = driver._load_attempt_meta(att_id)
                self.assertEqual(saved["task_id"], state["failed_card_id"])
                vf = saved["verified_failure"]
                self.assertEqual(vf["code"], expected_code)
                self.assertEqual(vf["card_id"], state["failed_card_id"])
                self.assertEqual(vf["prompt_sha256"], hashlib.sha256(prompt.strip().encode("utf-8")).hexdigest())
                self.assertNotIn(prompt[:32], json.dumps(vf, ensure_ascii=False))

                # 后续 query 与 cancel 直接复用持久化核实证据，零浏览器/AT-SPI 调用、零点击。
                cancel_req = UiCancelRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    task_id=None,
                    meta={},
                )
                with (
                    mock.patch.object(driver, "_navigate_to_channel", side_effect=AssertionError("must not navigate")),
                    mock.patch.object(driver, "_run_atspi", side_effect=AssertionError("must not call AT-SPI")),
                ):
                    q2 = driver.query(req)
                    c1 = driver.cancel(cancel_req)
                self.assertEqual((q2.state, q2.code, q2.task_id, q2.credits_spent), ("failed", expected_code, state["failed_card_id"], None))
                self.assertEqual((c1.state, c1.code, c1.task_id, c1.credits_spent), ("failed", expected_code, state["failed_card_id"], None))

    def test_midflight_edit_mismatch_repeat_query_and_prompt_box_scope_guards(self) -> None:
        """Verify: (1) readback mismatch never binds, never clears unrecognized draft, and repeat query never
        re-clicks; (2) mid-flight user edit before clear preserves edited draft/chips; (3) global text decoy
        outside prompt box never passes verification."""
        # 1) 回读不符 + 重复查询防再点击
        with self.subTest(case="readback_mismatch_no_clear_no_repeat"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            desktop, state = self._make_project_desktop(prompt_to_restore="Completely unrelated other prompt text")
            att_id = "att-mismatch"
            self._save_submitted_attempt(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT3_PROMPT,
                pre_click_card_ids=state["old_ids"],
                attached_images=[{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}],
            )
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "a" * 64}]},
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.SHOT3_PROMPT,
            )
            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                mock.patch.object(ui.time, "sleep"),
            ):
                res1 = driver.query(req)
                # 即使外部清空草稿后再次查询，该卡已被登记在 probed_failed_card_ids，绝不二次点击。
                state["draft_text"] = ""
                state["chips"] = 0
                state["show_clear"] = False
                state["rebuild"]()
                res2 = driver.query(req)
            self.assertEqual((res1.state, res1.task_id), ("unknown", None))
            self.assertEqual((res2.state, res2.task_id), ("unknown", None))
            self.assertEqual(desktop.action_log, [("press", "重复使用提示")])
            saved = driver._load_attempt_meta(att_id)
            self.assertIsNone(saved["task_id"])
            self.assertNotIn("verified_failure", saved)
            self.assertIn(state["failed_card_id"], saved["probed_failed_card_ids"])

        # 2) 核实后、清理前用户中途修改草稿或新增芯片 -> live clear_reused_prompt 必须拒绝清空用户草稿
        for edit_kind in ("text_edited", "chip_added"):
            with self.subTest(case=f"midflight_{edit_kind}_refuses_clear"), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                desktop, state = self._make_project_desktop(prompt_to_restore=self.SHOT3_PROMPT, restore_chips=1)
                att_id = f"att-mid-{edit_kind}"
                self._save_submitted_attempt(
                    driver,
                    attempt_id=att_id,
                    prompt=self.SHOT3_PROMPT,
                    pre_click_card_ids=state["old_ids"],
                    attached_images=[{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}],
                )
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "a" * 64}]},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.SHOT3_PROMPT,
                )

                def _mutate_before_clear() -> None:
                    if edit_kind == "text_edited":
                        state["draft_text"] = self.SHOT3_PROMPT + " user edited"
                    else:
                        state["chips"] = 2
                    state["rebuild"]()

                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop, before_clear=_mutate_before_clear)),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)
                self.assertEqual((res.state, res.code), ("failed", "POLICY_BLOCKED"))
                self.assertEqual(desktop.action_log, [("press", "重复使用提示")])
                # 用户修改后的草稿/芯片原样保留。
                if edit_kind == "text_edited":
                    self.assertTrue(state["draft_text"].endswith("user edited"))
                else:
                    self.assertEqual(state["chips"], 2)

        # 3) 页面外部 texts 出现同句诱饵、但提示框 entry 本身未填入 -> 绝不误信全局 texts
        with self.subTest(case="global_text_decoy_outside_prompt_box_rejected"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            desktop, state = self._make_project_desktop(
                prompt_to_restore="",
                restore_chips=0,
                global_prompt_decoy=self.SHOT3_PROMPT,
            )
            att_id = "att-decoy"
            self._save_submitted_attempt(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT3_PROMPT,
                pre_click_card_ids=state["old_ids"],
            )
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1},
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.SHOT3_PROMPT,
            )
            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                mock.patch.object(ui.time, "sleep"),
            ):
                res = driver.query(req)
            self.assertEqual((res.state, res.task_id), ("unknown", None))
            self.assertEqual(desktop.action_log, [("press", "重复使用提示")])

    def test_negative_gates_reject_load_error_ambiguity_draft_dialog_non_press_and_fuzzy_blocked(self) -> None:
        """All unsafe / ambiguous / transient / fuzzy-wording states must remain unknown with zero actions."""
        # 模糊 "blocked" 普通提示或仅标题含词不得误判
        self.assertIsNone(ui._classify_failure_code(["A wooden gate blocked by snow in winter"]))
        self.assertIsNone(
            ui._classify_strong_failed_grid_tile(
                {
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "name": "Failed experiment blocked by storm",
                    "texts": ["Failed experiment blocked by storm"],
                }
            )
        )
        self.assertIsNone(
            ui._classify_strong_failed_grid_tile(
                {
                    "is_grid_tile": True,
                    "video_thumbnail": False,
                    "name": self.FAILED_AUTO_TITLE,
                    "texts": [self.FAILED_AUTO_TITLE, "失败", "视频加载失败。", "我们将退还本次生成的费用。"],
                }
            )
        )

        blocked_cases: tuple[tuple[str, dict[str, Any]], ...] = (
            ("existing_draft", {"initial_draft_text": "用户正在写草稿"}),
            ("existing_chip", {"initial_chips": 1}),
            ("open_dialog", {"open_dialog": True}),
            ("open_menu", {"open_menu": True}),
            ("after_old_anchor", {"failed_position": "after_anchor"}),
            ("two_new_cards_ambiguous", {"extra_new_card_before_anchor": True}),
            ("has_video_thumbnail", {"failed_has_thumbnail": True}),
            ("transient_load_error", {"failed_lines": ("视频加载失败。", "重试")}),
            ("in_progress_tile", {"failed_lines": ("失败", "生成中", "我们将退还本次生成的费用。")}),
            ("weak_failed_no_refund_or_policy", {"failed_lines": ("失败",)}),
            ("no_exact_press_action", {"reuse_actions": ("showContextMenu",)}),
            ("missing_reuse_button", {"include_reuse_button": False}),
        )
        for label, kwargs in blocked_cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                desktop, state = self._make_project_desktop(prompt_to_restore=self.SHOT3_PROMPT, **kwargs)
                att_id = f"att-neg-{label}"
                self._save_submitted_attempt(
                    driver,
                    attempt_id=att_id,
                    prompt=self.SHOT3_PROMPT,
                    pre_click_card_ids=state["old_ids"],
                )
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.SHOT3_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_move_mouse") as move_mouse,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                    mock.patch.object(ui.time, "sleep"),
                ):
                    if label == "has_video_thumbnail":
                        rc_th, snap_th = desktop.run("snapshot")
                        self.assertEqual(rc_th, 0)
                        self.assertIsNone(ui._classify_strong_failed_grid_tile(snap_th["cards"][0]))
                        meta_th = driver._load_attempt_meta(att_id)
                        failed_st, _ = driver._verify_unbound_failed_video_card(req, snap_th, meta_th)
                        self.assertIsNone(failed_st)
                        res = ui.UiTaskResult(state="unknown", task_id=None, not_submitted=False)
                    else:
                        res = driver.query(req)

                self.assertEqual((res.state, res.task_id), ("unknown", None))
                self.assertEqual(desktop.action_log, [])
                click_box.assert_not_called()
                move_mouse.assert_not_called()
                click_ctrl.assert_not_called()
                saved = driver._load_attempt_meta(att_id)
                self.assertIsNone(saved["task_id"])
                self.assertNotIn("verified_failure", saved)
                self.assertNotIn("probed_failed_card_ids", saved)

    def test_same_auto_title_precedent_top_failed_tile_2_with_hovered_old_d2_and_strict_negative_guards(self) -> None:
        """Exact production case: H (#0 failed tile-<hash>-2) shares the same 33-char Flow auto-title as
        earlier succeeded D2 (#1 tile-<hash>-1, video_thumbnail=True) whose hovered '重复使用提示' button is
        also visible on page (2 visible buttons total, 5-level ancestor nesting, 1st blank entry '可编辑文本'
        single-line + 2nd '请描述视频内容' multi-line). Must verify H via exact press, never touch D2, persist
        tile-<hash>-2 for query & cancel, keep success download guard unchanged, and reject unsafe same-title cases."""
        def _build_same_title_desktop(
            *,
            d2_has_thumbnail: bool = True,
            d2_failed: bool = False,
            d2_visible: bool = True,
            d2_hovered_reuse: bool = True,
            h_is_video_success: bool = False,
            prompt_to_restore: str = self.SHOT3_PROMPT,
        ) -> tuple[_FakeAtspiDesktop, dict[str, Any]]:
            desktop = _FakeAtspiDesktop(
                address_url=f"https://flow.google.com/project/{self.PROJECT_ID}",
                with_file_dialog=False,
                doc_title="Google Flow - Tour Project",
                frame_title="Google Flow - Tour Project - Chromium",
                doc_bbox=(0, 80, 1280, 820),
                frame_bbox=(0, 0, 1280, 900),
                include_timeline=False,
            )
            title = self.FAILED_AUTO_TITLE
            d2_id = self._tile_id(title, 1)
            h_id = self._tile_id(title, 2)
            other_old_titles = [f"Old project shot {i}" for i in range(17)]
            pre_18_ids = [d2_id, *[self._tile_id(t, 1) for t in other_old_titles]]
            state: dict[str, Any] = {
                "draft_text": "",
                "chips": 0,
                "show_clear": False,
                "d2_pressed": False,
                "pre_18_ids": pre_18_ids,
                "d2_id": d2_id,
                "h_id": h_id,
                "d2_reuse_idx": None,
            }

            def rebuild() -> None:
                def _h_reuse_cb(act_name: str) -> None:
                    if act_name != "press":
                        return
                    state["draft_text"] = prompt_to_restore
                    state["chips"] = 1
                    state["show_clear"] = True
                    rebuild()

                def _d2_reuse_cb(act_name: str) -> None:
                    state["d2_pressed"] = True

                def _clear_cb(act_name: str) -> None:
                    if act_name != "press":
                        return
                    state["draft_text"] = ""
                    state["chips"] = 0
                    state["show_clear"] = False
                    rebuild()

                if h_is_video_success:
                    h_inner = [desktop._node("image", "生成的视频缩略图", bbox=(20, 140, 180, 100))]
                else:
                    # 5 层祖先嵌套（与真实线上 AT-SPI 层级一致）：flow-grid-tile-container -> 4x section -> button
                    h_btns = [
                        desktop._node("link", "此处", text="此处", actions=("press", "showContextMenu"), bbox=(20, 260, 40, 20)),
                        desktop._node("button", "重试", text="", actions=("press", "showContextMenu"), bbox=(60, 260, 32, 32)),
                        desktop._node(
                            "button",
                            "重复使用提示",
                            text="\ufffc",
                            actions=("press", "showContextMenu"),
                            on_named_action=_h_reuse_cb,
                            bbox=(100, 260, 32, 32),
                        ),
                        desktop._node("button", "删除", text="", actions=("press", "showContextMenu"), bbox=(140, 260, 32, 32)),
                    ]
                    h_inner = [
                        desktop._node(
                            "section",
                            children=[
                                desktop._node(
                                    "section",
                                    children=[
                                        desktop._node("static", "失败"),
                                        desktop._node(
                                            "static",
                                            "This result was blocked because it may include a prominent person. Send feedback if you think this may be an error.",
                                        ),
                                        desktop._node("static", "我们将退还本次生成的费用。退款可能需要几分钟才会到账。"),
                                        desktop._node(
                                            "section",
                                            children=[desktop._node("section", children=h_btns)],
                                        ),
                                    ],
                                )
                            ],
                        )
                    ]
                h_tile = desktop._node(
                    "panel",
                    title,
                    attrs={"tag": "flow-grid-tile-container"},
                    children=h_inner,
                    bbox=(20, 120, 220, 200),
                )

                d2_children: list[Any] = []
                if d2_has_thumbnail:
                    d2_children.append(desktop._node("image", "生成的视频缩略图", bbox=(260, 140, 180, 100)))
                if d2_failed:
                    d2_children.extend([
                        desktop._node("static", "失败"),
                        desktop._node("static", "我们将退还本次生成的费用。退款可能需要几分钟才会到账。"),
                    ])
                if d2_hovered_reuse:
                    d2_children.append(
                        desktop._node(
                            "button",
                            "重复使用提示",
                            text="\ufffc",
                            actions=("press", "showContextMenu"),
                            on_named_action=_d2_reuse_cb,
                            bbox=(300, 260, 32, 32),
                        )
                    )
                d2_tile = desktop._node(
                    "panel",
                    title,
                    attrs={"tag": "flow-grid-tile-container"},
                    children=[desktop._node("section", children=d2_children)],
                    bbox=(260, 120, 220, 200),
                )

                other_tiles = [
                    desktop._node(
                        "panel",
                        other_old_titles[i],
                        attrs={"tag": "flow-grid-tile-container"},
                        children=[desktop._node("image", "生成的视频缩略图", bbox=(500, 120 + i * 20, 180, 100))],
                        bbox=(500, 120 + i * 20, 220, 160),
                    )
                    for i in range(15 if d2_visible else 16)
                ]
                grid_tiles = [h_tile, d2_tile, *other_tiles] if d2_visible else [h_tile, *other_tiles]

                # 真实线上两个空白 entry：第 1 个为顶部单行「可编辑文本」，第 2 个为提示框内 multi line「请描述视频内容」。
                header_title_entry = desktop._node(
                    "entry",
                    "可编辑文本",
                    text="",
                    states=["enabled", "sensitive", "editable", "single line", "showing", "visible"],
                    editable_text=True,
                    bbox=(120, 90, 200, 28),
                )
                if state["draft_text"]:
                    entry_children = [
                        desktop._node(
                            "paragraph",
                            text=state["draft_text"],
                            states=["showing", "visible"],
                            children=[desktop._node("static", state["draft_text"], states=["showing", "visible"])],
                        )
                    ]
                    entry_text = "\ufffc"
                else:
                    entry_children = []
                    entry_text = ""
                prompt_entry = desktop._node(
                    "entry",
                    "请描述视频内容",
                    text=entry_text,
                    states=["enabled", "sensitive", "editable", "multi line", "showing", "visible"],
                    editable_text=True,
                    children=entry_children,
                    bbox=(300, 740, 480, 40),
                )
                box_children: list[Any] = []
                for ci in range(int(state["chips"])):
                    box_children.append(
                        desktop._node(
                            "button",
                            "素材",
                            text="\ufffc\ufffc",
                            actions=("press", "showContextMenu"),
                            children=[desktop._node("section", children=[desktop._node("image", "素材图片", bbox=(310 + ci * 56, 680, 50, 50))])],
                            bbox=(310 + ci * 56, 680, 50, 50),
                        )
                    )
                if state["show_clear"]:
                    box_children.append(
                        desktop._node(
                            "button",
                            "清除提示",
                            text="\ufffc",
                            actions=("press", "showContextMenu"),
                            on_named_action=_clear_cb,
                            bbox=(720, 680, 80, 32),
                        )
                    )
                box_children.extend([
                    prompt_entry,
                    desktop._node("button", "开始生成", actions=("press", "showContextMenu"), bbox=(760, 790, 90, 36)),
                ])
                prompt_box = desktop._node(
                    "section",
                    attrs={"tag": "flow-base-prompt-box"},
                    children=[desktop._node("section", children=box_children)],
                    bbox=(280, 660, 600, 190),
                )
                desktop._extra_doc_children = [
                    header_title_entry,
                    desktop._node("section", attrs={"tag": "cdk-virtual-scroll-viewport"}, children=grid_tiles),
                    prompt_box,
                ]
                desktop._rebuild()

            rebuild()
            return desktop, state

        # 1) 线上实证正例：H (#0 tile-<hash>-2) + 同标题已成功 D2 (#1 tile-<hash>-1 且悬停出现第 2 个「重复使用提示」)
        with self.subTest(case="live_h_tile2_with_d2_tile1_and_two_reuse_buttons"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            desktop, state = _build_same_title_desktop()
            rc_pre, snap_pre = desktop.run("snapshot")
            self.assertEqual(rc_pre, 0)
            self.assertEqual(len(snap_pre["cards"]), 17)
            self.assertEqual(snap_pre["cards"][0]["card_id"], state["h_id"])
            self.assertEqual(snap_pre["cards"][1]["card_id"], state["d2_id"])
            # 确认全页可见 2 个「重复使用提示」按钮（H 与悬停的 D2 各 1 个）
            reuse_all = [c for c in snap_pre["controls"] if c.get("name") == "重复使用提示"]
            self.assertEqual(len(reuse_all), 2)
            d2_reuse_idx = [i for i in snap_pre["cards"][1]["control_indices"] if snap_pre["controls"][i]["name"] == "重复使用提示"][0]

            # AT-SPI 侧若传入 D2 的按钮索引必须直接拒绝，绝不触碰 D2
            rc_wrong, wrong_res = desktop.run(
                "reuse_failed_card_prompt",
                self.PROJECT_ID,
                state["h_id"],
                self.FAILED_AUTO_TITLE,
                str(d2_reuse_idx),
                "重复使用提示",
            )
            self.assertEqual(rc_wrong, 0)
            self.assertFalse(wrong_res["do_action"])
            self.assertFalse(wrong_res["action_attempted"])
            self.assertFalse(state["d2_pressed"])

            att_id = "att-h-tile2"
            self._save_submitted_attempt(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT3_PROMPT,
                pre_click_card_ids=state["pre_18_ids"],
                attached_images=[{"role": "reference", "sha256": "b" * 64, "filename": "00_reference_bbbbbbbb.jpg"}],
            )
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "b" * 64}]},
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.SHOT3_PROMPT,
            )
            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                mock.patch.object(driver, "_click_bbox") as click_box,
                mock.patch.object(driver, "_move_mouse") as move_mouse,
                mock.patch.object(driver, "_click_control") as click_ctrl,
                mock.patch.object(ui.time, "sleep"),
            ):
                res = driver.query(req)

            self.assertEqual((res.state, res.code, res.task_id), ("failed", "POLICY_BLOCKED", state["h_id"]))
            self.assertIsNone(res.credits_spent)
            self.assertFalse(state["d2_pressed"])
            self.assertEqual(desktop.action_log, [("press", "重复使用提示"), ("press", "清除提示")])
            click_box.assert_not_called()
            move_mouse.assert_not_called()
            click_ctrl.assert_not_called()
            # 落盘允许 tile-<hash>-2，且后续 query 与 cancel 直接复用不触碰浏览器
            saved = driver._load_attempt_meta(att_id)
            self.assertEqual(saved["task_id"], state["h_id"])
            self.assertEqual(saved["verified_failure"]["card_id"], state["h_id"])
            with (
                mock.patch.object(driver, "_navigate_to_channel", side_effect=AssertionError("must not navigate")),
                mock.patch.object(driver, "_run_atspi", side_effect=AssertionError("must not call AT-SPI")),
            ):
                q2 = driver.query(req)
                c1 = driver.cancel(
                    UiCancelRequest(attempt_id=att_id, channel="flow_video", unit=VIDEO_CREDIT_UNIT, task_id=None, meta={})
                )
            self.assertEqual((q2.state, q2.code, q2.task_id), ("failed", "POLICY_BLOCKED", state["h_id"]))
            self.assertEqual((c1.state, c1.code, c1.task_id), ("failed", "POLICY_BLOCKED", state["h_id"]))

        # 2) 同标题安全负例：旧同名卡失败/无缩略图/不在可见网格、同原始提示词冲突、以及弱证据同名成功卡（旧卡不可见）仍保持 0 点击严格拒绝
        neg_same_title = (
            ("older_d2_also_failed", {"d2_failed": True, "d2_has_thumbnail": True}, False),
            ("older_d2_missing_thumbnail", {"d2_has_thumbnail": False}, False),
            ("older_d2_scrolled_off_grid", {"d2_visible": False}, False),
            ("same_original_prompt_in_pre", {}, True),
            ("success_video_same_title_missing_older_blocked", {"h_is_video_success": True, "d2_visible": False}, False),
        )
        for label, build_kw, poison_expected_in_pre in neg_same_title:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                desktop, state = _build_same_title_desktop(**build_kw)
                pre_ids = list(state["pre_18_ids"])
                if poison_expected_in_pre:
                    pre_ids.append(ui._video_tile_id(self.SHOT3_PROMPT))
                att_id = f"att-same-neg-{label}"
                self._save_submitted_attempt(
                    driver,
                    attempt_id=att_id,
                    prompt=self.SHOT3_PROMPT,
                    pre_click_card_ids=pre_ids,
                )
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.SHOT3_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_move_mouse") as move_mouse,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)
                self.assertEqual((res.state, res.task_id), ("unknown", None))
                self.assertEqual(desktop.action_log, [])
                self.assertFalse(state["d2_pressed"])
                click_box.assert_not_called()
                move_mouse.assert_not_called()
                click_ctrl.assert_not_called()

    def test_wait_loop_waits_for_delayed_chip_image_and_stable_no_chip_window(self) -> None:
        """① Wait loop must not short-circuit on `bool(got_clears)`: waits when prompt arrives before
        chip/child image; if Flow truly omits chip backfill, accepts only after full wait window & stability."""
        # 1) 正文与“清除提示”先到、素材按钮随后挂载但子图未就绪、第 3 帧子图就绪 -> 不得提前短路，须等到 1 个完整芯片后再核实与清理
        with self.subTest(case="prompt_first_chip_child_image_later"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            post_reuse_polls = {"n": 0, "reused": False}

            def _after_reuse(st: dict[str, Any]) -> None:
                # 刚点完复用：正文和“清除提示”立即到位，但素材芯片尚未渲染
                st["chips"] = 0
                st["chips_missing_image"] = 0
                post_reuse_polls["reused"] = True

            desktop, state = self._make_project_desktop(
                prompt_to_restore=self.SHOT3_PROMPT,
                restore_chips=0,
                on_after_reuse=_after_reuse,
            )

            def _step_snapshot() -> None:
                if not post_reuse_polls["reused"]:
                    return
                post_reuse_polls["n"] += 1
                if post_reuse_polls["n"] == 1:
                    # 帧 1：正文精确 + 唯一清除提示，但 chip_count=0（旧版 or bool(got_clears) 会在此误短路）
                    return
                if post_reuse_polls["n"] == 2:
                    # 帧 2：素材按钮出现但子图“素材图片”尚未挂载（chip_named_count=1 != chip_count=0）
                    state["chips"] = 0
                    state["chips_missing_image"] = 1
                    state["rebuild"]()
                    return
                if post_reuse_polls["n"] == 3:
                    # 帧 3：子图“素材图片”挂载完成（chip_named_count=1 == chip_count=1 == expected_max_chips）
                    state["chips"] = 1
                    state["chips_missing_image"] = 0
                    state["rebuild"]()

            att_id = "att-wait-delayed-chip"
            self._save_submitted_attempt(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT3_PROMPT,
                pre_click_card_ids=state["old_ids"],
                attached_images=[{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}],
            )
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "a" * 64}]},
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.SHOT3_PROMPT,
            )
            calls: list[tuple[str, ...]] = []
            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(
                    driver,
                    "_run_atspi",
                    side_effect=self._bind_atspi(desktop, on_snapshot=_step_snapshot, call_log=calls),
                ),
                mock.patch.object(ui.time, "sleep"),
            ):
                res = driver.query(req)

            self.assertEqual((res.state, res.code, res.task_id), ("failed", "POLICY_BLOCKED", state["failed_card_id"]))
            self.assertGreaterEqual(post_reuse_polls["n"], 3)
            clear_calls = [c for c in calls if c and c[0] == "clear_reused_prompt"]
            self.assertEqual(len(clear_calls), 1)
            # 确认 clear_reused_prompt 传入的是等到子图挂载后的 1 个芯片，而非帧 1 的 0
            self.assertEqual(clear_calls[0][3], "1")
            self.assertEqual(desktop.action_log, [("press", "重复使用提示"), ("press", "清除提示")])
            rc_end, snap_end = desktop.run("snapshot")
            self.assertEqual(rc_end, 0)
            self.assertTrue(ui._inspect_prompt_box_state(snap_end)["is_blank"])

        # 2) 官方确未回填芯片：必须完整等待窗口且持续稳定后再落盘并按 0 芯片清理
        with self.subTest(case="official_no_chip_backfill_waits_full_window_and_stabilizes"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            desktop, state = self._make_project_desktop(prompt_to_restore=self.SHOT3_PROMPT, restore_chips=0)
            att_id = "att-wait-no-chip-stable"
            self._save_submitted_attempt(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT3_PROMPT,
                pre_click_card_ids=state["old_ids"],
                attached_images=[{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}],
            )
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "a" * 64}]},
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.SHOT3_PROMPT,
            )
            clock = {"t": 100.0}
            slept: list[float] = []
            calls2: list[tuple[str, ...]] = []

            def _fake_sleep(dt: float) -> None:
                slept.append(dt)
                clock["t"] = 100.0 + math.fsum(slept)

            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop, call_log=calls2)),
                mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock["t"]),
                mock.patch.object(ui.time, "sleep", side_effect=_fake_sleep),
            ):
                res = driver.query(req)

            self.assertEqual((res.state, res.code, res.task_id), ("failed", "POLICY_BLOCKED", state["failed_card_id"]))
            # 确认未提前短路：至少等满 3.0s 等待窗口
            self.assertGreaterEqual(math.fsum(slept), 3.0)
            clear_calls2 = [c for c in calls2 if c and c[0] == "clear_reused_prompt"]
            self.assertEqual(len(clear_calls2), 1)
            self.assertEqual(clear_calls2[0][3], "0")
            self.assertEqual(desktop.action_log, [("press", "重复使用提示"), ("press", "清除提示")])
            rc_end, snap_end = desktop.run("snapshot")
            self.assertEqual(rc_end, 0)
            self.assertTrue(ui._inspect_prompt_box_state(snap_end)["is_blank"])

        # 3) 临近超时最后一帧才刚出现 0 芯片正文（未满稳定帧与持续时间）-> 保守不采信也不清理
        with self.subTest(case="late_partial_arrival_before_deadline_not_stable_rejected"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            clock = {"t": 200.0}
            reused_flag = {"on": False}

            def _after_reuse_empty(st: dict[str, Any]) -> None:
                st["draft_text"] = ""
                st["chips"] = 0
                st["show_clear"] = False
                reused_flag["on"] = True

            desktop, state = self._make_project_desktop(
                prompt_to_restore=self.SHOT3_PROMPT,
                restore_chips=0,
                on_after_reuse=_after_reuse_empty,
            )

            def _late_snapshot() -> None:
                # 直到 203.0s 临界点才首次把 0 芯片正文塞进输入框，仅 1 帧，无稳定窗口
                if reused_flag["on"] and clock["t"] >= 203.0 and not state["draft_text"]:
                    state["draft_text"] = self.SHOT3_PROMPT
                    state["show_clear"] = True
                    state["rebuild"]()

            att_id = "att-wait-late-unstable"
            self._save_submitted_attempt(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT3_PROMPT,
                pre_click_card_ids=state["old_ids"],
                attached_images=[{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}],
            )
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "a" * 64}]},
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.SHOT3_PROMPT,
            )

            def _fake_sleep2(dt: float) -> None:
                clock["t"] += dt

            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop, on_snapshot=_late_snapshot)),
                mock.patch.object(ui.time, "monotonic", side_effect=lambda: clock["t"]),
                mock.patch.object(ui.time, "sleep", side_effect=_fake_sleep2),
            ):
                res = driver.query(req)

            self.assertEqual((res.state, res.task_id), ("unknown", None))
            self.assertEqual(desktop.action_log, [("press", "重复使用提示")])
            self.assertNotIn("verified_failure", driver._load_attempt_meta(att_id))

    def test_clear_reused_prompt_handles_cross_frame_index_drift_and_rejects_ambiguous_or_dirty(self) -> None:
        """② `clear_reused_prompt` resolves unique `clear_indices` in the live frame without stale global
        index: hover button add/remove above prompt box still verifies & clears, while multiple clear buttons,
        different draft, or unexpected remove-slot buttons are strictly rejected."""
        # 1) 上方旧卡悬停按钮增加（全局下标上移）或减少（全局下标下移）-> 仍能同帧精确核实并清空恢复空白
        for drift_case, initial_hover, mutated_hover in (
            ("hover_added_index_shifts_up", 0, 2),
            ("hover_removed_index_shifts_down", 2, 0),
        ):
            with self.subTest(case=drift_case), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                desktop, state = self._make_project_desktop(prompt_to_restore=self.SHOT3_PROMPT, restore_chips=1)
                state["hover_buttons_on_old_tile"] = initial_hover
                state["rebuild"]()
                att_id = f"att-drift-{drift_case}"
                self._save_submitted_attempt(
                    driver,
                    attempt_id=att_id,
                    prompt=self.SHOT3_PROMPT,
                    pre_click_card_ids=state["old_ids"],
                    attached_images=[{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}],
                )
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "a" * 64}]},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.SHOT3_PROMPT,
                )
                observed_indices: dict[str, int] = {}

                def _drift_before_clear(m_hover: int = mutated_hover) -> None:
                    rc_pre, snap_pre = desktop.run("snapshot")
                    self.assertEqual(rc_pre, 0)
                    clear_pre = ui._inspect_prompt_box_state(snap_pre)["clear_buttons"]
                    self.assertEqual(len(clear_pre), 1)
                    observed_indices["before"] = int(clear_pre[0]["index"])
                    state["hover_buttons_on_old_tile"] = m_hover
                    state["rebuild"]()
                    rc_post, snap_post = desktop.run("snapshot")
                    self.assertEqual(rc_post, 0)
                    clear_post = ui._inspect_prompt_box_state(snap_post)["clear_buttons"]
                    self.assertEqual(len(clear_post), 1)
                    observed_indices["after"] = int(clear_post[0]["index"])

                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop, before_clear=_drift_before_clear)),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual((res.state, res.code, res.task_id), ("failed", "POLICY_BLOCKED", state["failed_card_id"]))
                self.assertNotEqual(observed_indices["before"], observed_indices["after"])
                self.assertEqual(desktop.action_log, [("press", "重复使用提示"), ("press", "清除提示")])
                rc_end, snap_end = desktop.run("snapshot")
                self.assertEqual(rc_end, 0)
                self.assertTrue(ui._inspect_prompt_box_state(snap_end)["is_blank"])

        # 2) 多个清除提示按钮 / 不同草稿 / 出现移除槽位按钮 -> 同帧 clear_reused_prompt 严格拒绝、零点击
        for guard_case in ("duplicate_clear_buttons", "different_draft", "remove_slot_appeared"):
            with self.subTest(case=guard_case), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                desktop, state = self._make_project_desktop(prompt_to_restore=self.SHOT3_PROMPT, restore_chips=1)
                att_id = f"att-clear-guard-{guard_case}"
                self._save_submitted_attempt(
                    driver,
                    attempt_id=att_id,
                    prompt=self.SHOT3_PROMPT,
                    pre_click_card_ids=state["old_ids"],
                    attached_images=[{"role": "reference", "sha256": "a" * 64, "filename": "00_reference_aaaaaaaa.jpg"}],
                )
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": "a" * 64}]},
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.SHOT3_PROMPT,
                )

                def _poison_before_clear(kind: str = guard_case) -> None:
                    if kind == "duplicate_clear_buttons":
                        state["extra_clear_buttons"] = 1
                    elif kind == "different_draft":
                        state["draft_text"] = "User replaced prompt before clear"
                    elif kind == "remove_slot_appeared":
                        state["remove_slot_button"] = True
                    state["rebuild"]()

                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop, before_clear=_poison_before_clear)),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual((res.state, res.code), ("failed", "POLICY_BLOCKED"))
                # 只按过“重复使用提示”，绝不按“清除提示”
                self.assertEqual(desktop.action_log, [("press", "重复使用提示")])
                self.assertNotEqual(state["draft_text"], "")

    def test_pre_reuse_excludes_edit_extend_frame_slots_and_unsupported_inputs_while_allowing_reference(self) -> None:
        """③ Before clicking reuse, strictly exclude edit/extend, first_frame/last_frame, legacy flags,
        and mismatched/unsupported media inputs (zero clicks); normal reference-image attempts still match."""
        sha_a = "a" * 64
        sha_b = "b" * 64
        neg_cases: tuple[tuple[str, dict[str, Any], dict[str, Any]], ...] = (
            (
                "video_mode_edit_params_and_meta",
                {"durationSeconds": 10, "outputCount": 1, "videoMode": "edit", "sourceVideoSha256": sha_a},
                {"duration_seconds": 10, "video_mode": "edit", "source_video_sha256": sha_a, "source_duration_ms": 10_000},
            ),
            (
                "video_mode_extend_meta_only",
                {"durationSeconds": 15, "outputCount": 1},
                {"video_mode": "extend", "source_video_sha256": sha_b, "source_duration_ms": 15_000},
            ),
            (
                "first_frame_only",
                {"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "first_frame", "sha256": sha_a}]},
                {"attached_images": [{"role": "first_frame", "sha256": sha_a, "filename": "00_first_frame_aaaaaaaa.jpg"}]},
            ),
            (
                "first_and_last_frame",
                {
                    "durationSeconds": 15,
                    "outputCount": 1,
                    "imageInputs": [
                        {"role": "first_frame", "sha256": sha_a},
                        {"role": "last_frame", "sha256": sha_b},
                    ],
                },
                {
                    "attached_images": [
                        {"role": "first_frame", "sha256": sha_a, "filename": "00_first_frame_aaaaaaaa.jpg"},
                        {"role": "last_frame", "sha256": sha_b, "filename": "01_last_frame_bbbbbbbb.jpg"},
                    ],
                },
            ),
            (
                "first_frame_in_meta_only",
                {"durationSeconds": 15, "outputCount": 1},
                {"attached_images": [{"role": "first_frame", "sha256": sha_a, "filename": "00_first_frame_aaaaaaaa.jpg"}]},
            ),
            (
                "legacy_has_first_frame_flag",
                {"durationSeconds": 15, "outputCount": 1, "hasFirstFrame": True},
                {},
            ),
            (
                "legacy_reference_image_count_flag",
                {"durationSeconds": 15, "outputCount": 1, "referenceImageCount": 1},
                {},
            ),
            (
                "unsupported_image_role",
                {"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "style", "sha256": sha_a}]},
                {},
            ),
            (
                "req_reference_missing_meta_attached_images",
                {"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": sha_a}]},
                {},
            ),
            (
                "meta_reference_sha_mismatch",
                {"durationSeconds": 15, "outputCount": 1, "imageInputs": [{"role": "reference", "sha256": sha_a}]},
                {"attached_images": [{"role": "reference", "sha256": sha_b, "filename": "00_reference_bbbbbbbb.jpg"}]},
            ),
        )
        for label, params, meta_extra in neg_cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                desktop, state = self._make_project_desktop(prompt_to_restore=self.SHOT3_PROMPT, restore_chips=1)
                att_id = f"att-excl-{label}"
                meta = self._save_submitted_attempt(
                    driver,
                    attempt_id=att_id,
                    prompt=self.SHOT3_PROMPT,
                    pre_click_card_ids=state["old_ids"],
                )
                meta.update(meta_extra)
                driver._save_attempt_meta(att_id, meta)
                req = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_video",
                    unit=VIDEO_CREDIT_UNIT,
                    model_id="omni-flash-1.2",
                    parameters=params,
                    task_id=None,
                    output_dir=driver._media_root / att_id / "raw",
                    meta={},
                    prompt=self.SHOT3_PROMPT,
                )
                with (
                    mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                    mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                    mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual((res.state, res.task_id), ("unknown", None))
                self.assertEqual(desktop.action_log, [])
                saved = driver._load_attempt_meta(att_id)
                self.assertNotIn("verified_failure", saved)
                self.assertNotIn("probed_failed_card_ids", saved)

        # 正例：普通已挂多张 reference 图的本单命中、核实、落盘并完整清空恢复空白
        with self.subTest(case="normal_two_reference_images_hit_and_clear"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            desktop, state = self._make_project_desktop(prompt_to_restore=self.SHOT3_PROMPT, restore_chips=2)
            att_id = "att-ref-2-hit"
            self._save_submitted_attempt(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT3_PROMPT,
                pre_click_card_ids=state["old_ids"],
                attached_images=[
                    {"role": "reference", "sha256": sha_a, "filename": "00_reference_aaaaaaaa.jpg"},
                    {"role": "reference", "sha256": sha_b, "filename": "01_reference_bbbbbbbb.jpg"},
                ],
            )
            req = UiQueryRequest(
                attempt_id=att_id,
                channel="flow_video",
                unit=VIDEO_CREDIT_UNIT,
                model_id="omni-flash-1.2",
                parameters={
                    "durationSeconds": 15,
                    "outputCount": 1,
                    "imageInputs": [
                        {"role": "reference", "sha256": sha_a},
                        {"role": "reference", "sha256": sha_b},
                    ],
                },
                task_id=None,
                output_dir=driver._media_root / att_id / "raw",
                meta={},
                prompt=self.SHOT3_PROMPT,
            )
            with (
                mock.patch.object(driver, "_ensure_browser_alive", return_value=None),
                mock.patch.object(driver, "_inspect_x11_file_dialog", return_value={"found": False}),
                mock.patch.object(driver, "_run_atspi", side_effect=self._bind_atspi(desktop)),
                mock.patch.object(ui.time, "sleep"),
            ):
                res = driver.query(req)

            self.assertEqual((res.state, res.code, res.task_id), ("failed", "POLICY_BLOCKED", state["failed_card_id"]))
            self.assertEqual(desktop.action_log, [("press", "重复使用提示"), ("press", "清除提示")])
            rc_end, snap_end = desktop.run("snapshot")
            self.assertEqual(rc_end, 0)
            self.assertTrue(ui._inspect_prompt_box_state(snap_end)["is_blank"])


class FlowSameTitleSuccessRecoveryTests(unittest.TestCase):
    """强证据同自动标题多镜成功卡恢复、历史资产防复领、历史不完整 fail-closed 与详情页续查防绕过测试。"""

    PROJECT_ID = "proj-same-title-tour"
    SHARED_TITLE = "Digital presenter spea"
    SHOT2_PROMPT = (
        "Wide studio shot of the same presenter in a navy blazer introducing chapter two beside an interactive map wall, "
        "steady camera pan left, crisp voice narration and subtle room ambiance."
    )
    SHOT3_PROMPT = (
        "Medium close-up of the same presenter in a navy blazer closing chapter three with calm hand gestures, "
        "soft rim lighting, warm depth of field and clean studio audio."
    )
    UNIQUE_PROMPT = (
        "Drone tracking shot gliding over misty pine valley at sunrise with gentle river reflections and birdsong."
    )

    @staticmethod
    def _tile_id(title: str, suffix: int) -> str:
        return f"tile-{hashlib.sha256(title.encode('utf-8')).hexdigest()[:16]}-{suffix}"

    @staticmethod
    def _new_driver(root: pathlib.Path) -> ui.OfficialFlowUiDriver:
        return ui.OfficialFlowUiDriver(
            state_dir=root / "state",
            media_root=root / "media",
            channel_urls=ui.PRODUCTION_CHANNEL_URLS,
            download_timeout_s=1.0,
            hd_reload_wait_s=0.0,
            hd_fallback_wait_s=0.0,
        )

    def _card(
        self,
        title: str,
        suffix: int,
        *,
        y: int,
        video_thumbnail: bool = True,
        texts: Sequence[str] | None = None,
    ) -> dict[str, Any]:
        return {
            "card_id": self._tile_id(title, suffix),
            "name": title,
            "is_grid_tile": True,
            "video_thumbnail": video_thumbnail,
            "texts": list(texts) if texts is not None else [title],
            "control_indices": [],
            "bbox": [40, y, 220, 140],
        }

    def _grid_snap(self, cards: Sequence[dict[str, Any]]) -> dict[str, Any]:
        return {
            "ok": True,
            "address_url": f"https://flow.google.com/project/{self.PROJECT_ID}",
            "has_document": True,
            "doc_busy": False,
            "file_dialogs": [],
            "texts": ["1,140 个 Google Flow 点数"],
            "controls": [],
            "cards": list(cards),
            "history_texts": [],
            "doc_bbox": [0, 80, 1280, 820],
            "frame_bbox": [0, 0, 1280, 900],
        }

    def _detail_snaps(
        self,
        *,
        asset_id: str,
        title: str,
        prompt: str,
        duration_s: int = 15,
        include_title_entry: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any]]:
        title_entry = {
            "index": 0,
            "role": "entry",
            "name": "可编辑文本",
            "text": title,
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "bbox": [120, 90, 260, 28],
            "states": ["enabled", "sensitive", "editable", "single line", "showing", "visible"],
        }
        download_btn = {
            "index": 1,
            "role": "button",
            "name": "下载媒体内容",
            "text": "",
            "description": "",
            "in_grid": False,
            "in_menu": False,
            "bbox": [920, 90, 120, 34],
            "states": ["enabled", "sensitive", "showing", "visible"],
        }
        orig_item = _menu_item("720p 原始尺寸", index=2)
        hd_item = _menu_item("1080p 已高清重塑 · 0 点", index=3)
        base_controls = ([title_entry] if include_title_entry else []) + [download_btn]
        detail_closed = {
            "ok": True,
            "address_url": f"https://flow.google.com/project/{self.PROJECT_ID}/edit/{asset_id}",
            "has_document": True,
            "doc_busy": False,
            "file_dialogs": [],
            "texts": ["1,140 个 Google Flow 点数"],
            "controls": base_controls,
            "cards": [],
            "history_texts": [prompt],
            "video_duration_seconds": duration_s,
            "eight_seconds": duration_s == 8,
            "doc_bbox": [0, 80, 1280, 820],
            "frame_bbox": [0, 0, 1280, 900],
        }
        detail_menu = {**detail_closed, "controls": [*base_controls, orig_item, hd_item]}
        return detail_closed, detail_menu, orig_item, hd_item

    def _save_meta(
        self,
        driver: ui.OfficialFlowUiDriver,
        *,
        attempt_id: str,
        prompt: str,
        pre_click_card_ids: list[str],
        clicked_at_ns: int = 2_000_000_000,
        output_count: int = 1,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "attempt_id": attempt_id,
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "output_count": output_count,
            "submitted": True,
            "clicked_at_ns": clicked_at_ns,
            "project_id": self.PROJECT_ID,
            "task_id": None,
            "expected_tile_id": ui._video_tile_id(prompt),
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": list(pre_click_card_ids),
            "duration_seconds": 15,
            "hd_max_credits": 0,
            "credits_quoted": 60,
            "observed_balance_before": 1200,
            "staged_media_path": None,
        }
        if extra:
            payload.update(extra)
        driver._save_attempt_meta(attempt_id, payload)
        return payload

    def _make_req(
        self,
        driver: ui.OfficialFlowUiDriver,
        *,
        attempt_id: str,
        prompt: str,
        output_count: int = 1,
        task_id: str | None = None,
    ) -> UiQueryRequest:
        return UiQueryRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            unit=VIDEO_CREDIT_UNIT,
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15, "outputCount": output_count, "hdMaxCredits": 0},
            task_id=task_id,
            output_dir=driver._media_root / attempt_id / "raw",
            meta={},
            prompt=prompt,
        )

    def test_same_title_success_top_card_recovers_k2_k3_and_after_relogin(self) -> None:
        """强证据同名顶卡（k=2、k=3）经完整 prompt/时长/未领 asset 核实后成功下载；登录后不丢原单可继续恢复。"""
        for k, prompt in ((2, self.SHOT2_PROMPT), (3, self.SHOT3_PROMPT)):
            with self.subTest(k=k), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                older_same = [self._card(self.SHARED_TITLE, n, y=260 + (k - 1 - n) * 160) for n in range(k - 1, 0, -1)]
                other_old = self._card("Other intro shot", 1, y=260 + k * 160)
                pre_ids = [c["card_id"] for c in older_same] + [other_old["card_id"]]
                top_new = self._card(self.SHARED_TITLE, k, y=100)

                # 先写入早先已完成同项目记录（认领不同旧 asset ID），验证不会误伤新 asset。
                for idx in range(1, k):
                    self._save_meta(
                        driver,
                        attempt_id=f"att-old-{idx}",
                        prompt=f"Older unique prompt number {idx} for same presenter",
                        pre_click_card_ids=[other_old["card_id"]],
                        clicked_at_ns=1_000_000_000 + idx * 1000,
                        extra={
                            "task_id": self._tile_id(self.SHARED_TITLE, idx),
                            "verified_tile_id": self._tile_id(self.SHARED_TITLE, idx),
                            "verified_asset_id": f"asset-old-{idx}",
                        },
                    )

                att_id = f"att-same-k{k}"
                self._save_meta(driver, attempt_id=att_id, prompt=prompt, pre_click_card_ids=pre_ids)
                grid = self._grid_snap([top_new, *older_same, other_old])
                new_asset = f"asset-new-k{k}"
                detail_closed, detail_menu, _, hd_item = self._detail_snaps(
                    asset_id=new_asset, title=self.SHARED_TITLE, prompt=prompt, duration_s=15
                )

                # 先模拟会话掉登录：报 AUTH_REQUIRED 且保留原单不丢失、不点击网格。
                auth_snap = {
                    "ok": True,
                    "address_url": "https://accounts.google.com/v3/signin/identifier",
                    "has_document": True,
                    "doc_busy": False,
                    "file_dialogs": [],
                    "texts": ["Sign in"],
                    "controls": [],
                    "cards": [],
                    "history_texts": [],
                }
                req = self._make_req(driver, attempt_id=att_id, prompt=prompt)
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=auth_snap),
                    mock.patch.object(driver, "_click_bbox") as click_auth,
                ):
                    with self.assertRaises(UiDriverError) as auth_err:
                        driver.query(req)
                self.assertEqual((auth_err.exception.code, auth_err.exception.not_submitted), ("AUTH_REQUIRED", False))
                click_auth.assert_not_called()
                self.assertIsNone(driver._load_attempt_meta(att_id).get("verified_asset_id"))

                # 用户自行重新登录后，再次 query 原单 -> 核实完整 prompt/时长/未领 asset 后取回 1080p。
                clicked_boxes: list[list[int]] = []
                clicked_ctrls: list[str] = []

                def fake_click(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
                    clicked_ctrls.append(str(ctrl["name"]))
                    if ctrl["name"] == hd_item["name"]:
                        _make_mp4(driver._browser_downloads_dir / f"{att_id}.mp4", 15, height=1080)

                snaps = iter([detail_closed, detail_menu])
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=grid),
                    mock.patch.object(driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
                    mock.patch.object(driver, "_move_mouse", return_value=None),
                    mock.patch.object(driver, "_click_bbox", side_effect=lambda b, *, not_submitted: clicked_boxes.append(list(b))),
                    mock.patch.object(driver, "_click_control", side_effect=fake_click),
                    mock.patch.object(driver, "_return_from_asset_detail_to_project_grid", return_value=grid),
                    mock.patch.object(driver, "_read_balance_from_account_panel", return_value=(1140, grid)),
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)

                self.assertEqual(res.state, "succeeded")
                self.assertEqual(res.task_id, top_new["card_id"])
                self.assertEqual(res.download_option, "1080p_zero_credits")
                self.assertTrue(pathlib.Path(res.media_path).is_file())
                self.assertEqual(clicked_boxes, [top_new["bbox"]])
                self.assertEqual(clicked_ctrls, ["下载媒体内容", hd_item["name"]])
                saved = driver._load_attempt_meta(att_id)
                self.assertEqual(saved["verified_asset_id"], new_asset)
                self.assertEqual(saved["verified_tile_id"], top_new["card_id"])
                self.assertTrue(saved["verified_via_same_title_anchor"])
                self.assertEqual(saved["verified_title"], self.SHARED_TITLE)
                self.assertEqual(saved["pre_click_card_ids"], pre_ids)

    def test_same_title_success_negative_grid_and_detail_guards(self) -> None:
        """同名成功卡负例：缺旧卡/网格错位/多新卡/非顶卡/旧卡失败/非x1/详情错词错时长/历史已领资产均必须拒绝。"""
        d1 = self._card(self.SHARED_TITLE, 1, y=260)
        d2_new = self._card(self.SHARED_TITLE, 2, y=100)
        other_old = self._card("Other intro shot", 1, y=420)
        pre_ids = [d1["card_id"], other_old["card_id"]]

        grid_reject_cases: list[tuple[str, list[dict[str, Any]], list[str], int, list[str]]] = [
            ("missing_older_tile_virtual_grid_shift", [d2_new, other_old], pre_ids, 1, []),
            ("two_new_cards_above_anchor", [d2_new, self._card("Extra new card", 1, y=180), d1, other_old], pre_ids, 1, []),
            ("new_card_below_anchor", [other_old, d2_new, d1], pre_ids, 1, []),
            (
                "older_same_title_failed",
                [d2_new, self._card(self.SHARED_TITLE, 1, y=260, texts=[self.SHARED_TITLE, "失败"]), other_old],
                pre_ids,
                1,
                [],
            ),
            (
                "older_same_title_no_thumbnail",
                [d2_new, self._card(self.SHARED_TITLE, 1, y=260, video_thumbnail=False), other_old],
                pre_ids,
                1,
                [],
            ),
            ("multi_output_count_2", [d2_new, d1, other_old], pre_ids, 2, []),
            ("same_original_prompt_in_historical_prior", [d2_new, d1, other_old], pre_ids, 1, [ui._video_tile_id(self.SHOT2_PROMPT)]),
        ]
        for label, cards, cur_pre, out_cnt, hist_prior in grid_reject_cases:
            with self.subTest(grid_neg=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                if hist_prior:
                    self._save_meta(
                        driver,
                        attempt_id="att-earlier-prior",
                        prompt="Earlier unrelated prompt",
                        pre_click_card_ids=hist_prior,
                        clicked_at_ns=1_000_000_000,
                    )
                att_id = f"att-grid-neg-{label}"
                self._save_meta(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, pre_click_card_ids=cur_pre, output_count=out_cnt)
                req = self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, output_count=out_cnt)
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=self._grid_snap(cards)),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                ):
                    res = driver.query(req)
                self.assertEqual((res.state, res.task_id), ("unknown", None))
                click_box.assert_not_called()
                click_ctrl.assert_not_called()
                self.assertIsNone(driver._load_attempt_meta(att_id).get("verified_asset_id"))

        # 详情阶段负例：错 prompt、错时长、历史已认领 asset（含普通记录、缺失 channel 老记录、balance 记录）
        detail_reject_cases = (
            ("wrong_prompt", "Different prompt in detail history", 15, None),
            ("wrong_duration", self.SHOT2_PROMPT, 8, None),
            ("claimed_by_earlier_attempt", self.SHOT2_PROMPT, 15, {"verified_asset_id": "asset-dup"}),
            ("claimed_by_balance_record", self.SHOT2_PROMPT, 15, {"verified_download_balance": {"asset_id": "asset-dup"}}),
            ("claimed_by_legacy_no_channel", self.SHOT2_PROMPT, 15, {"channel": None, "submitted": False, "verified_asset_id": "asset-dup"}),
        )
        for label, detail_prompt, detail_dur, claim_extra in detail_reject_cases:
            with self.subTest(detail_neg=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                if claim_extra is not None:
                    self._save_meta(
                        driver,
                        attempt_id="att-prior-owner",
                        prompt="Earlier claimed shot prompt",
                        pre_click_card_ids=[other_old["card_id"]],
                        clicked_at_ns=1_000_000_000,
                        extra=claim_extra,
                    )
                att_id = f"att-detail-neg-{label}"
                self._save_meta(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, pre_click_card_ids=pre_ids)
                detail_closed, _, _, _ = self._detail_snaps(
                    asset_id="asset-dup", title=self.SHARED_TITLE, prompt=detail_prompt, duration_s=detail_dur
                )
                req = self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT)
                with (
                    mock.patch.object(driver, "_navigate_to_channel", return_value=self._grid_snap([d2_new, d1, other_old])),
                    mock.patch.object(driver, "_snapshot", return_value=detail_closed),
                    mock.patch.object(driver, "_move_mouse", return_value=None),
                    mock.patch.object(driver, "_click_bbox"),
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                    mock.patch.object(ui.time, "sleep"),
                ):
                    res = driver.query(req)
                self.assertEqual((res.state, res.task_id), ("unknown", None))
                click_ctrl.assert_not_called()
                saved = driver._load_attempt_meta(att_id)
                self.assertIsNone(saved.get("verified_asset_id"))
                self.assertIsNone(saved.get("verified_tile_id"))

    def test_incomplete_history_fail_closed_for_same_title_but_preserves_unique_title_and_large_history_cache(self) -> None:
        """历史存在不可核对/超上限记录时，同名放宽（含失败卡）必须 fail-closed，而原唯一标题仍可正常找回；
        同时超过旧 256 上限的完整历史（如 280 条）能精准拦住第 279 条已领资产，且二次扫描命中缓存。"""
        d1 = self._card(self.SHARED_TITLE, 1, y=260)
        d2_new = self._card(self.SHARED_TITLE, 2, y=100)
        other_old = self._card("Other intro shot", 1, y=420)
        pre_ids = [d1["card_id"], other_old["card_id"]]

        # 1) 无法充分核对历史时的各种异常：损坏 JSON、symlink、0 字节、缺 project_id 旧记录、缺 clicked_at_ns、超扫描上限 -> 同名放宽一律 0 点击拒绝
        incomplete_cases = ("corrupt_json", "symlink_entry", "zero_byte", "missing_project_id", "missing_clicked_at", "exceeds_scan_limit")
        for kind in incomplete_cases:
            with self.subTest(incomplete=kind), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                if kind == "corrupt_json":
                    (driver._attempts_dir / "aaaaaaaaaaaaaaaaaaaaaaaaaaaa.json").write_text("{broken", encoding="utf-8")
                elif kind == "symlink_entry":
                    ext = pathlib.Path(td) / "ext.json"
                    ext.write_text("{}", encoding="utf-8")
                    (driver._attempts_dir / "bbbbbbbbbbbbbbbbbbbbbbbbbbbb.json").symlink_to(ext)
                elif kind == "zero_byte":
                    (driver._attempts_dir / "cccccccccccccccccccccccccccc.json").write_text("", encoding="utf-8")
                elif kind == "missing_project_id":
                    self._save_meta(
                        driver,
                        attempt_id="att-old-noproj",
                        prompt="Old prompt without project",
                        pre_click_card_ids=[],
                        extra={"project_id": None, "verified_asset_id": "asset-other"},
                    )
                elif kind == "missing_clicked_at":
                    self._save_meta(
                        driver,
                        attempt_id="att-old-noclick",
                        prompt="Old prompt without clicked_at",
                        pre_click_card_ids=[],
                        extra={"clicked_at_ns": None},
                    )
                elif kind == "exceeds_scan_limit":
                    driver._MAX_HISTORY_ATTEMPT_FILES_SCAN = 2
                    for idx in range(3):
                        self._save_meta(
                            driver,
                            attempt_id=f"att-many-{idx}",
                            prompt=f"Unrelated music/other shot {idx}",
                            pre_click_card_ids=[],
                            extra={"project_id": f"other-proj-{idx}", "verified_asset_id": f"asset-o-{idx}"},
                        )

                att_id = f"att-same-inc-{kind}"
                self._save_meta(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, pre_click_card_ids=pre_ids)
                req = self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT)
                stderr_buf = io.StringIO()
                with (
                    mock.patch("sys.stderr", new=stderr_buf),
                    mock.patch.object(driver, "_navigate_to_channel", return_value=self._grid_snap([d2_new, d1, other_old])),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                ):
                    res = driver.query(req)
                self.assertEqual((res.state, res.task_id), ("unknown", None))
                click_box.assert_not_called()
                click_ctrl.assert_not_called()

        # 2) 超扫描上限或存在损坏历史文件时，原唯一标题（-1）仍保持正常找回
        with self.subTest(case="unique_title_preserved_when_history_truncated_or_corrupt"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            driver._MAX_HISTORY_ATTEMPT_FILES_SCAN = 1
            (driver._attempts_dir / "dddddddddddddddddddddddddddd.json").write_text("{broken", encoding="utf-8")
            for idx in range(3):
                self._save_meta(
                    driver,
                    attempt_id=f"att-other-{idx}",
                    prompt=f"Other prompt {idx}",
                    pre_click_card_ids=[],
                    extra={"project_id": f"other-proj-{idx}"},
                )
            uniq_title = "Misty pine valley sunrise"
            uniq_card = self._card(uniq_title, 1, y=100)
            att_u = "att-unique-ok"
            self._save_meta(driver, attempt_id=att_u, prompt=self.UNIQUE_PROMPT, pre_click_card_ids=[other_old["card_id"]])
            grid_u = self._grid_snap([uniq_card, other_old])
            detail_closed, detail_menu, _, hd_item = self._detail_snaps(
                asset_id="asset-uniq-1", title=uniq_title, prompt=self.UNIQUE_PROMPT, duration_s=15
            )
            snaps = iter([detail_closed, detail_menu])

            def click_u(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
                if ctrl["name"] == hd_item["name"]:
                    _make_mp4(driver._browser_downloads_dir / "uniq.mp4", 15, height=1080)

            with (
                mock.patch("sys.stderr", new=io.StringIO()),
                mock.patch.object(driver, "_navigate_to_channel", return_value=grid_u),
                mock.patch.object(driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
                mock.patch.object(driver, "_move_mouse", return_value=None),
                mock.patch.object(driver, "_click_bbox"),
                mock.patch.object(driver, "_click_control", side_effect=click_u),
                mock.patch.object(driver, "_return_from_asset_detail_to_project_grid", return_value=grid_u),
                mock.patch.object(driver, "_read_balance_from_account_panel", return_value=(1140, grid_u)),
                mock.patch.object(ui.time, "sleep"),
            ):
                res_u = driver.query(self._make_req(driver, attempt_id=att_u, prompt=self.UNIQUE_PROMPT))
            self.assertEqual(res_u.state, "succeeded")
            self.assertEqual(res_u.task_id, uniq_card["card_id"])

        # 3) 280 条历史（超过旧 256 截断线）：第 0 条最旧记录认领了 asset-very-old，同名放宽必须精准检出并拦截，且二次扫描命中缓存
        with self.subTest(case="over_256_history_detects_old_claimed_asset_and_uses_cache"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            oldest_path = driver._attempt_meta_path("att-oldest-claimed")
            self._save_meta(
                driver,
                attempt_id="att-oldest-claimed",
                prompt="Very old claimed shot",
                pre_click_card_ids=[other_old["card_id"]],
                clicked_at_ns=1_000_000_000,
                extra={"verified_asset_id": "asset-very-old"},
            )
            os.utime(oldest_path, ns=(1_000_000_000, 1_000_000_000))
            for idx in range(279):
                p = driver._attempt_meta_path(f"att-filler-{idx}")
                driver._save_attempt_meta(
                    f"att-filler-{idx}",
                    {"attempt_id": f"att-filler-{idx}", "channel": "flow_music", "submitted": True},
                )
                ts = 2_000_000_000 + idx * 1_000_000
                os.utime(p, ns=(ts, ts))

            att_id = "att-same-280"
            self._save_meta(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, pre_click_card_ids=pre_ids)
            detail_old, _, _, _ = self._detail_snaps(
                asset_id="asset-very-old", title=self.SHARED_TITLE, prompt=self.SHOT2_PROMPT, duration_s=15
            )
            with (
                mock.patch.object(driver, "_navigate_to_channel", return_value=self._grid_snap([d2_new, d1, other_old])),
                mock.patch.object(driver, "_snapshot", return_value=detail_old),
                mock.patch.object(driver, "_move_mouse", return_value=None),
                mock.patch.object(driver, "_click_bbox"),
                mock.patch.object(driver, "_click_control") as click_ctrl,
                mock.patch.object(ui.time, "sleep"),
            ):
                res_280 = driver.query(self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT))
            self.assertEqual((res_280.state, res_280.task_id), ("unknown", None))
            click_ctrl.assert_not_called()

            # 二次扫描应完全命中进程内摘要缓存，0 次 json.loads 重读磁盘历史
            with mock.patch.object(ui.json, "loads", side_effect=AssertionError("should hit history summary cache")):
                _, claimed2, complete2 = driver._scan_project_attempt_history(
                    project_id=self.PROJECT_ID,
                    current_attempt_id=att_id,
                    current_channel="flow_video",
                    current_clicked_at_ns=2_000_000_000,
                )
            self.assertTrue(complete2)
            self.assertIn("asset-very-old", claimed2)

    def test_already_in_detail_page_next_query_cannot_bypass_same_title_and_history_guards(self) -> None:
        """已进入详情页后的下一次 query 续查：合法完整条件可正常恢复下载，但绝不能绕过已认领资产、
        历史不完整、详情页标题篡改、缺失连续旧卡或非 x1 等同名条件。"""
        d1 = self._card(self.SHARED_TITLE, 1, y=260)
        d2_id = self._tile_id(self.SHARED_TITLE, 2)
        other_old = self._card("Other intro shot", 1, y=420)
        pre_ids = [d1["card_id"], other_old["card_id"]]

        def _seed_detail_bound(
            driver: ui.OfficialFlowUiDriver,
            att_id: str,
            *,
            asset_id: str = "asset-detail-k2",
            pre: list[str] | None = None,
            output_count: int = 1,
            extra: dict[str, Any] | None = None,
        ) -> None:
            merged_extra: dict[str, Any] = {
                "task_id": d2_id,
                "verified_tile_id": d2_id,
                "verified_asset_id": asset_id,
                "verified_via_same_title_anchor": True,
                "verified_title": self.SHARED_TITLE,
            }
            if extra:
                merged_extra.update(extra)
            self._save_meta(
                driver,
                attempt_id=att_id,
                prompt=self.SHOT2_PROMPT,
                pre_click_card_ids=pre_ids if pre is None else pre,
                output_count=output_count,
                extra=merged_extra,
            )

        # 1) 正常续查：已停在详情页、历史完整、资产未复领、标题/prompt/时长一致 -> 正常下载 1080p
        with self.subTest(detail_resume="valid_same_title_detail_resume"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            att_id = "att-resume-ok"
            _seed_detail_bound(driver, att_id)
            detail_closed, detail_menu, _, hd_item = self._detail_snaps(
                asset_id="asset-detail-k2", title=self.SHARED_TITLE, prompt=self.SHOT2_PROMPT, duration_s=15
            )

            def click_ok(ctrl: dict[str, Any], *, not_submitted: bool) -> None:
                if ctrl["name"] == hd_item["name"]:
                    _make_mp4(driver._browser_downloads_dir / "resume_ok.mp4", 15, height=1080)

            with (
                mock.patch.object(driver, "_navigate_to_channel", return_value=detail_closed),
                mock.patch.object(driver, "_snapshot", return_value=detail_menu),
                mock.patch.object(driver, "_click_control", side_effect=click_ok),
                mock.patch.object(driver, "_return_from_asset_detail_to_project_grid", return_value=detail_closed),
                mock.patch.object(driver, "_read_balance_from_account_panel", return_value=(1140, detail_closed)),
                mock.patch.object(ui.time, "sleep"),
            ):
                res = driver.query(self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, task_id=d2_id))
            self.assertEqual(res.state, "succeeded")
            self.assertEqual(res.download_option, "1080p_zero_credits")

        # 2) 已在详情页续查的 5 类防绕过负例：一律拒绝且 0 次下载点击
        bypass_cases = (
            "claimed_by_other_attempt",
            "corrupt_history_file",
            "truncated_history_scan",
            "detail_title_mismatch",
            "missing_contiguous_older_in_before",
            "legacy_meta_without_flag_still_enforced_by_tile2",
        )
        for label in bypass_cases:
            with self.subTest(detail_bypass_neg=label), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                att_id = f"att-resume-neg-{label}"
                detail_title = self.SHARED_TITLE
                if label == "claimed_by_other_attempt":
                    self._save_meta(
                        driver,
                        attempt_id="att-earlier-owner",
                        prompt="Older claimed shot",
                        pre_click_card_ids=[other_old["card_id"]],
                        clicked_at_ns=1_000_000_000,
                        extra={"verified_asset_id": "asset-detail-k2"},
                    )
                    _seed_detail_bound(driver, att_id)
                elif label == "corrupt_history_file":
                    (driver._attempts_dir / "eeeeeeeeeeeeeeeeeeeeeeeeeeee.json").write_text("{corrupt", encoding="utf-8")
                    _seed_detail_bound(driver, att_id)
                elif label == "truncated_history_scan":
                    driver._MAX_HISTORY_ATTEMPT_FILES_SCAN = 1
                    for idx in range(2):
                        driver._save_attempt_meta(
                            f"att-extra-{idx}",
                            {"attempt_id": f"att-extra-{idx}", "channel": "flow_music", "submitted": True},
                        )
                    _seed_detail_bound(driver, att_id)
                elif label == "detail_title_mismatch":
                    detail_title = "Completely different title"
                    _seed_detail_bound(driver, att_id)
                elif label == "missing_contiguous_older_in_before":
                    _seed_detail_bound(driver, att_id, pre=[other_old["card_id"]])
                elif label == "legacy_meta_without_flag_still_enforced_by_tile2":
                    # 即使旧 meta 没写 verified_via_same_title_anchor，只要 verified_tile_id 是 tile-<16hex>-2，仍强制拦截复领。
                    self._save_meta(
                        driver,
                        attempt_id="att-earlier-owner",
                        prompt="Older claimed shot",
                        pre_click_card_ids=[other_old["card_id"]],
                        clicked_at_ns=1_000_000_000,
                        extra={"verified_asset_id": "asset-detail-k2"},
                    )
                    _seed_detail_bound(
                        driver,
                        att_id,
                        extra={"verified_via_same_title_anchor": False, "verified_title": None},
                    )

                detail_closed, _, _, _ = self._detail_snaps(
                    asset_id="asset-detail-k2", title=detail_title, prompt=self.SHOT2_PROMPT, duration_s=15
                )
                with (
                    mock.patch("sys.stderr", new=io.StringIO()),
                    mock.patch.object(driver, "_navigate_to_channel", return_value=detail_closed),
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                    mock.patch.object(driver, "_click_bbox") as click_box,
                ):
                    res = driver.query(self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, task_id=d2_id))
                self.assertEqual(res.state, "unknown")
                click_ctrl.assert_not_called()
                click_box.assert_not_called()

        # 3) 已绑定同名卡从网格页重入：历史损坏或资产被其他尝试认领时，在网格阶段即 0 点击拒绝
        for reentry_neg in ("grid_reentry_corrupt_history", "grid_reentry_claimed_by_other"):
            with self.subTest(reentry_neg=reentry_neg), tempfile.TemporaryDirectory() as td:
                driver = self._new_driver(pathlib.Path(td))
                att_id = f"att-{reentry_neg}"
                if reentry_neg == "grid_reentry_corrupt_history":
                    (driver._attempts_dir / "ffffffffffffffffffffffffffff.json").write_text("{broken", encoding="utf-8")
                else:
                    self._save_meta(
                        driver,
                        attempt_id="att-other-claim",
                        prompt="Earlier claimed shot",
                        pre_click_card_ids=[other_old["card_id"]],
                        clicked_at_ns=1_000_000_000,
                        extra={"verified_asset_id": "asset-detail-k2"},
                    )
                _seed_detail_bound(driver, att_id)
                d2_card = self._card(self.SHARED_TITLE, 2, y=100)
                with (
                    mock.patch("sys.stderr", new=io.StringIO()),
                    mock.patch.object(driver, "_navigate_to_channel", return_value=self._grid_snap([d2_card, d1, other_old])),
                    mock.patch.object(driver, "_click_bbox") as click_box,
                    mock.patch.object(driver, "_click_control") as click_ctrl,
                ):
                    res = driver.query(self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, task_id=d2_id))
                self.assertEqual(res.state, "unknown")
                click_box.assert_not_called()
                click_ctrl.assert_not_called()

        # 4) 同名失败卡（tile-<hash>-2）遇历史损坏时同样 fail-closed，绝不触发「重复使用提示」
        with self.subTest(failed_same_title_neg="corrupt_history_blocks_same_title_failed_reuse"), tempfile.TemporaryDirectory() as td:
            driver = self._new_driver(pathlib.Path(td))
            (driver._attempts_dir / "1234567890abcdef1234567890ab.json").write_text("{broken", encoding="utf-8")
            att_id = "att-failed-same-corrupt"
            self._save_meta(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT, pre_click_card_ids=pre_ids)
            failed_top = {
                "card_id": d2_id,
                "name": self.SHARED_TITLE,
                "is_grid_tile": True,
                "video_thumbnail": False,
                "texts": [
                    self.SHARED_TITLE,
                    "失败",
                    "This result was blocked because it may include a prominent person.",
                    "我们将退还本次生成的费用。",
                ],
                "control_indices": [0],
                "bbox": [40, 100, 220, 140],
            }
            reuse_ctrl = {
                "index": 0,
                "role": "button",
                "name": "重复使用提示",
                "text": "\ufffc",
                "description": "",
                "in_grid": True,
                "in_menu": False,
                "bbox": [60, 180, 32, 32],
                "states": ["enabled", "sensitive", "showing", "visible"],
            }
            prompt_entry = {
                "index": 1,
                "role": "entry",
                "name": "请描述视频内容",
                "text": "",
                "description": "",
                "in_grid": False,
                "in_menu": False,
                "in_prompt_box": True,
                "has_draft": False,
                "bbox": [300, 740, 480, 40],
                "states": ["enabled", "sensitive", "editable", "multi line", "showing", "visible"],
            }
            failed_grid = {**self._grid_snap([failed_top, d1, other_old]), "controls": [reuse_ctrl, prompt_entry]}
            with (
                mock.patch("sys.stderr", new=io.StringIO()),
                mock.patch.object(driver, "_navigate_to_channel", return_value=failed_grid),
                mock.patch.object(driver, "_run_atspi") as run_atspi,
                mock.patch.object(driver, "_click_bbox") as click_box,
            ):
                res = driver.query(self._make_req(driver, attempt_id=att_id, prompt=self.SHOT2_PROMPT))
            self.assertEqual((res.state, res.task_id), ("unknown", None))
            run_atspi.assert_not_called()
            click_box.assert_not_called()


if __name__ == "__main__":
    unittest.main()
