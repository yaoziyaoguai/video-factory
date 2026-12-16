#!/usr/bin/env python3
"""Focused unit & end-to-end regressions for Flow Music Producer · Side chat generation."""

from __future__ import annotations

import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

from scripts import flow_browser_api as api
from scripts import flow_browser_ui as ui
from scripts.flow_browser_contract import (
    UiCancelRequest,
    UiDriverError,
    UiQueryRequest,
    UiQuoteRequest,
    UiSubmitRequest,
)
from scripts.ultra_media_common import TaskLedger


def _ctrl(
    role: str,
    name: str,
    *,
    index: int,
    text: str = "",
    description: str = "",
    states: list[str] | None = None,
    bbox: list[int] | None = None,
) -> dict:
    return {
        "index": index,
        "role": role,
        "name": name,
        "text": text,
        "description": description,
        "states": ["enabled", "sensitive"] if states is None else states,
        "bbox": [100, 100, 120, 32] if bbox is None else bbox,
    }


def _write_audio(path: pathlib.Path, fmt: str, duration_s: int = 4) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if not shutil.which("ffmpeg"):
        raise unittest.SkipTest("ffmpeg is required for real audio QC validation")
    args = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency=440:sample_rate=48000:duration={duration_s}",
        "-ac",
        "2",
    ]
    if fmt == "wav":
        args += ["-ar", "48000", "-c:a", "pcm_s16le", str(path)]
    else:
        args += ["-ar", "48000", "-c:a", "libmp3lame", "-b:a", "192k", str(path)]
    subprocess.run(args, check=True)


def _blank_side_chat_snap(
    *,
    url: str = "flowmusic.app/session?side=1",
    entry_text: str = "",
    send_enabled: bool = False,
    extra_controls: list[dict] | None = None,
    extra_texts: list[str] | None = None,
    with_bottom_player: bool = True,
) -> dict:
    controls = [
        _ctrl("button", "Settings menu", index=1),
        _ctrl("button", "New side chat", index=2),
        _ctrl(
            "entry",
            "Chat message",
            index=10,
            text=entry_text,
            states=["editable", "enabled", "sensitive", "multi line"],
        ),
        _ctrl("button", "Add audio or image", index=11),
        _ctrl(
            "button",
            "Send message",
            index=12,
            text="Send message",
            states=["enabled", "sensitive"] if send_enabled else ["disabled"],
        ),
    ]
    if with_bottom_player:
        # 底部常驻旧播放器始终存在，绝不能被误判为会话旧曲或本次新曲。
        controls.extend(
            [
                _ctrl("button", "Play Legacy Bottom Track", index=80),
                _ctrl("toggle button", "Like Legacy Bottom Track", index=81),
                _ctrl("button", "More options for Legacy Bottom Track", index=82),
            ]
        )
    if extra_controls:
        controls.extend(extra_controls)
    texts = [
        "MEMBER",
        "Producer · Side chat",
        "Producer",
        "Producer is AI and can make mistakes.",
        *(extra_texts or []),
    ]
    return {
        "address_url": url,
        "has_document": True,
        "doc_busy": False,
        "texts": texts,
        "controls": controls,
        "cards": [],
    }


def _track_row_controls(title: str, *, start_index: int = 20, playing: bool = True) -> list[dict]:
    play_label = f"{'Pause' if playing else 'Play'} {title}"
    return [
        _ctrl("button", play_label, index=start_index),
        _ctrl("toggle button", play_label, index=start_index + 1),
        _ctrl("link", title, index=start_index + 2, text=title),
        _ctrl("button", f"Remix {title}", index=start_index + 3),
        _ctrl("toggle button", f"Like {title}", index=start_index + 4),
        _ctrl("button", f"More options for {title}", index=start_index + 5),
    ]


def _old_session_with_draft_snap(session_id: str = "old-01") -> dict:
    return {
        "address_url": f"https://www.flowmusic.app/session/{session_id}",
        "has_document": True,
        "doc_busy": False,
        "texts": [
            "MEMBER",
            "Producer · Side chat",
            "Producer",
            "Producer is AI and can make mistakes.",
            "Mistline 0837",
        ],
        "controls": [
            _ctrl("button", "Settings menu", index=1),
            _ctrl("button", "New side chat", index=2),
            _ctrl("button", "Open style", index=3),
            _ctrl("button", "Remove style", index=4),
            _ctrl("button", "Remove lyrics", index=5),
            *_track_row_controls("Mistline 0837", start_index=20, playing=False),
            _ctrl("entry", "Chat message", index=40, text="old draft text", states=["editable", "enabled", "sensitive", "multi line"]),
            _ctrl("button", "Send message", index=41, text="Send message"),
            _ctrl("button", "Pause Mistline 0837", index=80),
            _ctrl("button", "More options for Mistline 0837", index=82),
        ],
        "cards": [],
    }


def _completed_session_snap(
    session_id: str,
    title: str,
    chat_prompt: str,
    *,
    playing: bool = True,
    include_bottom_duplicate: bool = True,
    include_old_track: str | None = None,
) -> dict:
    controls = [
        _ctrl("button", "Settings menu", index=1),
        _ctrl("button", "New side chat", index=2),
        _ctrl("button", "Dynamic Playlist Name", index=3),
    ]
    if include_old_track:
        controls.extend(_track_row_controls(include_old_track, start_index=10, playing=False))
    controls.extend(_track_row_controls(title, start_index=25, playing=playing))
    controls.extend(
        [
            _ctrl("button", "React", index=35),
            _ctrl("button", "Reply to message", index=36),
            _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
            _ctrl("button", "Add audio or image", index=41),
            # 刚出曲后的会话右下角是 Make another with your last prompt，没有 Send message！
            _ctrl("button", "Make another with your last prompt", index=42),
        ]
    )
    if include_bottom_duplicate:
        # 底部常驻播放器同步播放新曲，出现重名 More options for <title>
        controls.extend(
            [
                _ctrl("button", f"Pause {title}", index=80),
                _ctrl("toggle button", f"Like {title}", index=81),
                _ctrl("button", f"More options for {title}", index=82),
            ]
        )
    return {
        "address_url": f"flowmusic.app/session/{session_id}?side=1",
        "has_document": True,
        "doc_busy": False,
        "texts": [
            "MEMBER",
            "Producer · Side chat",
            "Producer",
            "Producer is AI and can make mistakes.",
            chat_prompt,
            title,
            f"More options for {title}",
        ],
        "controls": controls,
        "cards": [],
    }


def _settings_balance_snap(url: str, credits: int) -> dict:
    return {
        "address_url": url,
        "has_document": True,
        "doc_busy": False,
        "texts": ["MEMBER", f"{credits} credits"],
        "controls": [
            _ctrl("link", f"{credits} credits", index=90),
        ],
        "cards": [],
    }


class FlowMusicSideChatTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
            download_timeout_s=5.0,
            page_ready_timeout_s=3.0,
        )

    def test_parse_flow_music_url_security_and_side_param(self) -> None:
        # 合法空白 Side chat 入口（必须带 side=1）与具名会话
        self.assertEqual(ui._parse_flow_music_url("flowmusic.app/session?side=1"), (True, None, None))
        self.assertEqual(ui._parse_flow_music_url("https://www.flowmusic.app/session?side=1"), (True, None, None))
        self.assertEqual(ui._parse_flow_music_url("https://flowmusic.app/session?foo=1&side=1"), (True, None, None))
        self.assertEqual(
            ui._parse_flow_music_url("flowmusic.app/session/abc-123?side=1"),
            (True, "flowmusic.app/session/abc-123", "abc-123"),
        )
        self.assertEqual(
            ui._parse_flow_music_url("https://www.flowmusic.app/session/s_99"),
            (True, "www.flowmusic.app/session/s_99", "s_99"),
        )

        # 必须拒绝 http、用户口令、任意端口、错域、无 side=1 普通会话与异常 URL
        rejected = [
            "",
            None,
            "http://flowmusic.app/session?side=1",
            "http://www.flowmusic.app/session/abc-123",
            "https://user:pass@flowmusic.app/session?side=1",
            "https://user@www.flowmusic.app/session/abc",
            "https://flowmusic.app:8443/session?side=1",
            "flowmusic.app:443/session?side=1",
            "https://evil-flowmusic.app/session?side=1",
            "https://flowmusic.app.attacker.test/session?side=1",
            "flowmusic.app/session",
            "https://www.flowmusic.app/session",
            "flowmusic.app/session?side=0",
            "flowmusic.app/session?side=2",
            "flowmusic.app/session?side=1&side=2",
            "javascript:alert(1)",
            "http:flowmusic.app/session?side=1",
            "https://flowmusic.app/session/abc?side=1\nnext",
            "https://flowmusic.app/session/abc\\bad",
            "https://flowmusic.app/pricing?side=1",
        ]
        for raw in rejected:
            with self.subTest(raw=raw):
                self.assertEqual(ui._parse_flow_music_url(raw), (False, None, None))

    def test_build_music_side_chat_prompt_preserves_fields_and_no_fake_lyria(self) -> None:
        title = "Frame 0123456789abcdef"
        prompt = ui._build_music_side_chat_prompt(
            "Warm felt piano with soft vinyl crackle",
            title=title,
            parameters={"format": "mp3", "instrumental": True, "durationSeconds": 30},
        )
        self.assertIn(f'titled "{title}"', prompt)
        self.assertIn("ONE original instrumental music cue", prompt)
        self.assertIn("Target duration: 30 seconds.", prompt)
        self.assertIn("Instrumental only", prompt)
        self.assertIn("Warm felt piano with soft vinyl crackle", prompt)
        self.assertIn("Please create a playable track here in this chat.", prompt)
        self.assertNotIn("lyria", prompt.lower())

        vocal_prompt = ui._build_music_side_chat_prompt(
            "Bright acoustic chorus",
            title=title,
            parameters={"format": "wav", "instrumental": False, "durationSeconds": 15},
        )
        self.assertIn("ONE original vocal music cue", vocal_prompt)
        self.assertIn("Target duration: 15 seconds.", vocal_prompt)

    def test_track_row_matching_rejects_bottom_player_old_cards_and_accepts_pause_auto_play(self) -> None:
        title = "Frame aabbccddeeff0011"
        snap = _completed_session_snap(
            "s-match",
            title,
            f'Please generate "{title}"',
            playing=True,
            include_bottom_duplicate=True,
            include_old_track="Mistline 0837",
        )
        more = ui._find_music_side_chat_track_more_button(snap, title)
        self.assertIsNotNone(more)
        # 命中会话行 index=30，而不是底部常驻播放器重名 index=82，也不是旧卡 index=15
        self.assertEqual(more["index"], 30)

        # 未自动播放（Play 态）同样准确命中
        snap_play = _completed_session_snap("s-match", title, f'Please generate "{title}"', playing=False)
        self.assertEqual(ui._find_music_side_chat_track_more_button(snap_play, title)["index"], 30)

        # 只有底部播放器（没有会话行 link->Remix->Like->More 四连）必须拒绝
        bottom_only = _blank_side_chat_snap(
            url="flowmusic.app/session/s-match?side=1",
            extra_controls=[
                _ctrl("button", f"Pause {title}", index=80),
                _ctrl("toggle button", f"Like {title}", index=81),
                _ctrl("button", f"More options for {title}", index=82),
            ],
        )
        self.assertIsNone(ui._find_music_side_chat_track_more_button(bottom_only, title))

        # 同名两行歧义（同在会话聊天区、Chat message 之前）必须拒绝盲点
        dup_snap = {
            **snap,
            "controls": [*snap["controls"], *_track_row_controls(title, start_index=31, playing=False)],
        }
        self.assertIsNone(ui._find_music_side_chat_track_more_button(dup_snap, title))

        # 伪造在 Chat message 之后（底栏区域）的歌曲行四连也绝不能被收集为会话歌曲行
        after_chat_only = _blank_side_chat_snap(
            url="flowmusic.app/session/s-match?side=1",
            extra_controls=_track_row_controls(title, start_index=55, playing=True),
        )
        self.assertIsNone(ui._find_music_side_chat_track_more_button(after_chat_only, title))

    def test_e2e_side_chat_two_consecutive_tracks_mp3_and_wav_with_real_audio_qc(self) -> None:
        # 连续生成两首：
        # 第 1 首：从旧会话（带草稿/旧卡/底部旧播放器）无侵入核价 -> New side chat -> 空白新会话发 MP3 -> 弹出菜单只剩 menu item -> 实测 MP3 质检
        # 第 2 首：停在第 1 首刚出曲会话（右下角是 Make another、无 Send message！）-> 仍可核价 -> New side chat -> 发 WAV -> 实测 WAV 质检
        old_snap = _old_session_with_draft_snap("old-99")
        blank_empty = _blank_side_chat_snap()
        first_hex = bytes.fromhex("1122334455667788")
        second_hex = bytes.fromhex("8877665544332211")
        title1 = "Frame 1122334455667788"
        title2 = "Frame 8877665544332211"

        q1 = UiQuoteRequest(
            channel="flow_music",
            model_id="flow-lyria",
            prompt="Warm cafe acoustic guitar",
            parameters={"format": "mp3", "instrumental": True, "durationSeconds": 30},
            output_count=1,
        )
        # 1) 旧会话无侵入核价：只点 Settings menu 读余额 30650 + Esc，绝不点 New side chat 或 Remove style/lyrics
        bal_30650 = _settings_balance_snap(old_snap["address_url"], 30650)
        q1_snaps = iter([bal_30650, old_snap])
        clicked_q1: list[str] = []
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=old_snap),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(q1_snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=lambda c, **kw: clicked_q1.append(str(c["name"]))),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            quote1 = self.driver.quote(q1)
        self.assertIsNone(quote1.credits)
        self.assertEqual(quote1.observed_balance, 30650)
        self.assertEqual(quote1.output_count, 1)
        self.assertEqual(clicked_q1, ["Settings menu"])

        # 2) 第 1 首 submit：读余额 -> New side chat -> 填完整指令 -> 先落盘防重再点 Send message -> 跳到新会话 new-s1 绑定
        pasted: list[str] = []
        clicked_s1: list[tuple[str, int]] = []
        meta_persisted_before_send = False
        prompt1 = ui._build_music_side_chat_prompt(q1.prompt, title=title1, parameters=q1.parameters)
        blank_filled_1 = _blank_side_chat_snap(entry_text=prompt1, send_enabled=True)
        in_progress_s1 = _blank_side_chat_snap(
            url="flowmusic.app/session/new-s1?side=1",
            extra_texts=[prompt1],
            extra_controls=[_ctrl("button", "Stop generating", index=60)],
        )

        def fake_click_s1(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            nonlocal meta_persisted_before_send
            clicked_s1.append((str(ctrl["name"]), int(ctrl["index"])))
            if ctrl["name"] == "Send message":
                saved = self.driver._load_attempt_meta("chat-att-1")
                meta_persisted_before_send = bool(saved and saved.get("submitted") is True and saved.get("music_title") == title1)

        s1_seq = [bal_30650, old_snap, blank_empty, blank_empty, blank_filled_1, in_progress_s1]
        s1_pos = [0]

        def next_s1_snap(*, not_submitted: bool, timeout_s: float | None = None) -> dict:
            idx = min(s1_pos[0], len(s1_seq) - 1)
            s1_pos[0] += 1
            return s1_seq[idx]

        clock_val = [0.0]

        def fake_mono() -> float:
            clock_val[0] += 0.6
            return clock_val[0]

        s1_req = UiSubmitRequest(
            attempt_id="chat-att-1",
            channel="flow_music",
            model_id="flow-lyria",
            prompt=q1.prompt,
            parameters=q1.parameters,
            output_count=1,
            quote_id="q-chat-1",
            max_credits=None,
            unit="flow_music_credits",
            image_paths=(),
            output_dir=self.root / "media" / "chat-att-1" / "raw",
        )
        with (
            mock.patch.object(ui.os, "urandom", return_value=first_hex),
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=old_snap),
            mock.patch.object(self.driver, "_snapshot", side_effect=next_s1_snap),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "focused": True, "has_draft": False, "name": "Chat message", "bbox": [100, 100, 300, 40]}),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(self.driver, "_paste_text", side_effect=lambda t, **kw: pasted.append(t)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_click_s1),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
            mock.patch.object(ui.time, "monotonic", side_effect=fake_mono),
        ):
            sub1 = self.driver.submit(s1_req)
        self.assertTrue(meta_persisted_before_send, "必须在点击 Send message 前持久化防重元数据")
        self.assertEqual(sub1.state, "submitted")
        self.assertEqual(sub1.task_id, "music-chat-new-s1")
        self.assertIsNone(sub1.credits_quoted)
        self.assertEqual(sub1.observed_balance_before, 30650)
        self.assertEqual(pasted, [prompt1])
        self.assertEqual([name for name, _ in clicked_s1], ["Settings menu", "New side chat", "Send message"])

        # 3) 第 1 首 query（含弹出菜单覆盖主体只剩 menu item + 子菜单混有 Download video/Get stems/M4A + 同名底部播放器 + 实测 MP3 质检）
        done_s1 = _completed_session_snap("new-s1", title1, prompt1, playing=True, include_bottom_duplicate=True)
        # 真机实证：展开菜单后页面主体被覆盖，controls 只剩 menu item，texts 保留精确 More options for <title>
        menu_lvl1 = {
            "address_url": done_s1["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title1}", "Download", "Download video", "Get stems"],
            "controls": [
                _ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"]),
                _ctrl("menu item", "Download video", index=101),
                _ctrl("menu item", "Get stems", index=102),
            ],
            "cards": [],
        }
        menu_lvl2 = {
            "address_url": done_s1["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title1}", "MP3", "WAV", "M4A"],
            "controls": [
                _ctrl("menu item", "MP3", index=110),
                _ctrl("menu item", "WAV", index=111),
                _ctrl("menu item", "M4A", index=112),
            ],
            "cards": [],
        }
        bal_30640 = _settings_balance_snap(done_s1["address_url"], 30640)
        clicked_dl1: list[tuple[str, int]] = []

        def fake_dl1_click(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            clicked_dl1.append((str(ctrl["name"]), int(ctrl["index"])))
            if ctrl["name"] == "MP3":
                _write_audio(self.driver._browser_downloads_dir / "track1.mp3", "mp3", duration_s=4)

        dl1_snaps = iter([menu_lvl1, menu_lvl2, done_s1, bal_30640, done_s1])
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=done_s1),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(dl1_snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_dl1_click),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            # 重入 submit 同 attempt_id 必须自动转只读 query，绝不重发
            res1 = self.driver.submit(s1_req)
        self.assertEqual(res1.state, "succeeded")
        self.assertEqual(res1.content_type, "audio/mpeg")
        self.assertTrue(pathlib.Path(res1.media_path).is_file())
        self.assertEqual(res1.observed_balance_before, 30650)
        self.assertEqual(res1.observed_balance_after, 30640)
        # 确认点击的是会话行 index=30（绝不是底部播放器 index=82），随后精确点 Download -> MP3 -> Settings menu
        self.assertEqual(
            clicked_dl1,
            [(f"More options for {title1}", 30), ("Download", 100), ("MP3", 110), ("Settings menu", 1)],
        )

        # 4) 连续第 2 首（当前页面正是 done_s1：无 Send message，右下角是 Make another with your last prompt！）
        q2 = UiQuoteRequest(
            channel="flow_music",
            model_id="flow-lyria",
            prompt="Minimal ambient synth pad",
            parameters={"format": "wav", "instrumental": True, "durationSeconds": 20},
            output_count=1,
        )
        q2_snaps = iter([bal_30640, done_s1])
        clicked_q2: list[str] = []
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=done_s1),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(q2_snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=lambda c, **kw: clicked_q2.append(str(c["name"]))),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            quote2 = self.driver.quote(q2)
        self.assertIsNone(quote2.credits)
        self.assertEqual(quote2.observed_balance, 30640)
        self.assertEqual(clicked_q2, ["Settings menu"])
        self.assertNotIn("Make another with your last prompt", clicked_q2)

        prompt2 = ui._build_music_side_chat_prompt(q2.prompt, title=title2, parameters=q2.parameters)
        blank_filled_2 = _blank_side_chat_snap(entry_text=prompt2, send_enabled=True)
        done_s2 = _completed_session_snap("new-s2", title2, prompt2, playing=True, include_bottom_duplicate=True)
        menu2_lvl1 = {
            **menu_lvl1,
            "address_url": done_s2["address_url"],
            "texts": [f"More options for {title2}", "Download", "Download video", "Get stems"],
        }
        menu2_lvl2 = {
            **menu_lvl2,
            "address_url": done_s2["address_url"],
            "texts": [f"More options for {title2}", "MP3", "WAV", "M4A"],
        }
        bal_30630 = _settings_balance_snap(done_s2["address_url"], 30630)
        clicked_s2: list[str] = []

        def fake_s2_click(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            clicked_s2.append(str(ctrl["name"]))
            if ctrl["name"] == "WAV":
                _write_audio(self.driver._browser_downloads_dir / "track2.wav", "wav", duration_s=4)

        s2_snaps = iter([bal_30640, done_s1, blank_empty, blank_empty, blank_filled_2, done_s2, menu2_lvl1, menu2_lvl2, done_s2, bal_30630, done_s2])
        s2_req = UiSubmitRequest(
            attempt_id="chat-att-2",
            channel="flow_music",
            model_id="flow-lyria",
            prompt=q2.prompt,
            parameters=q2.parameters,
            output_count=1,
            quote_id="q-chat-2",
            max_credits=None,
            unit="flow_music_credits",
            image_paths=(),
            output_dir=self.root / "media" / "chat-att-2" / "raw",
        )
        with (
            mock.patch.object(ui.os, "urandom", return_value=second_hex),
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=done_s1),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(s2_snaps)),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "focused": True, "has_draft": False, "name": "Chat message", "bbox": [100, 100, 300, 40]}),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(self.driver, "_paste_text"),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_s2_click),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            res2 = self.driver.submit(s2_req)
        self.assertEqual(res2.state, "succeeded")
        self.assertEqual(res2.content_type, "audio/wav")
        self.assertEqual(res2.task_id, "music-chat-new-s2")
        self.assertEqual(res2.observed_balance_after, 30630)
        self.assertNotIn("Make another with your last prompt", clicked_s2)
        self.assertIn("WAV", clicked_s2)
        self.assertNotIn("M4A", clicked_s2)
        self.assertNotIn("Download video", clicked_s2)
        self.assertNotIn("Get stems", clicked_s2)

    def test_side_chat_guards_drafts_paywall_balance_menu_hijack_and_corrupt_audio(self) -> None:
        q_req = UiQuoteRequest(
            channel="flow_music",
            model_id="flow-lyria",
            prompt="Quiet strings",
            parameters={"format": "mp3", "instrumental": True},
            output_count=1,
        )
        # 1) 空白 URL 上存在未保存草稿或附件或已启用的 Send message -> 零点击 CAPABILITY_UNAVAILABLE
        dirty_blank_cases = [
            ("non_empty_entry", _blank_side_chat_snap(entry_text="unsaved draft")),
            ("attached_audio", _blank_side_chat_snap(extra_controls=[_ctrl("button", "Remove audio", index=15)])),
            ("send_already_enabled", _blank_side_chat_snap(send_enabled=True)),
        ]
        for label, snap in dirty_blank_cases:
            with (
                self.subTest(dirty=label),
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap),
                mock.patch.object(self.driver, "_click_control") as click,
            ):
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(q_req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                click.assert_not_called()

        # 2) 余额不足 / 现金升级门 / 无法读余额 / output_count != 1 / 未知扣点传了 max_credits
        clean = _blank_side_chat_snap()
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=clean),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(0, clean)),
        ):
            with self.assertRaises(UiDriverError) as err:
                self.driver.quote(q_req)
            self.assertEqual((err.exception.code, err.exception.not_submitted), ("INSUFFICIENT_CREDITS", True))

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=clean),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(None, clean)),
        ):
            with self.assertRaises(UiDriverError) as err:
                self.driver.quote(q_req)
            self.assertEqual((err.exception.code, err.exception.not_submitted), ("QUOTE_UNAVAILABLE", True))

        upgrade_snap = _blank_side_chat_snap(extra_texts=["Upgrade your plan to continue"])
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=upgrade_snap):
            with self.assertRaises(UiDriverError) as err:
                self.driver.quote(q_req)
            self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=clean):
            with self.assertRaises(UiDriverError) as err:
                self.driver.quote(UiQuoteRequest("flow_music", "flow-lyria", "Strings", {"format": "mp3"}, output_count=2))
            self.assertEqual((err.exception.code, err.exception.not_submitted), ("QUOTE_UNAVAILABLE", True))

        # 3) 弹出菜单 texts 指向他曲或含未归属扣费时必须 Esc 拒点
        title = "Frame fedcba9876543210"
        done_snap = _completed_session_snap("s-hijack", title, f'Please generate "{title}"')
        wrong_owner_menu = {
            "address_url": done_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": ["More options for Other Song", "Download"],
            "controls": [_ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"])],
            "cards": [],
        }
        snaps_hijack = iter([wrong_owner_menu, done_snap])
        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps_hijack)),
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(self.driver, "_press_escape") as esc,
            mock.patch.object(ui.time, "sleep"),
        ):
            choice, _ = self.driver._music_side_chat_take_download(done_snap, title, "mp3")
        self.assertIsNone(choice)
        esc.assert_called_once()

        # 4) 损坏音频文件必须被 verify_mix_ready_audio 拦截并清理
        menu_ok_1 = {
            "address_url": done_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "Download"],
            "controls": [_ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"])],
            "cards": [],
        }
        menu_ok_2 = {
            "address_url": done_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "MP3"],
            "controls": [_ctrl("menu item", "MP3", index=110)],
            "cards": [],
        }
        meta = {
            "attempt_id": "bad-audio-1",
            "channel": "flow_music",
            "model_id": "flow-lyria",
            "music_mode": "side_chat",
            "music_title": title,
            "music_chat_prompt": f'Please generate "{title}"',
            "music_session_id": "s-hijack",
            "music_page": "flowmusic.app/session/s-hijack",
            "requested_format": "mp3",
            "submitted": True,
            "observed_balance_before": 30650,
            "credits_quoted": None,
            "pre_click_texts": [],
            "task_id": "music-chat-s-hijack",
        }
        self.driver._save_attempt_meta("bad-audio-1", dict(meta))
        q_bad = UiQueryRequest(
            attempt_id="bad-audio-1",
            channel="flow_music",
            unit="flow_music_credits",
            model_id="flow-lyria",
            parameters={"format": "mp3"},
            task_id="music-chat-s-hijack",
            output_dir=self.root / "media" / "bad-audio-1" / "raw",
            meta={},
        )
        snaps_bad = iter([menu_ok_1, menu_ok_2])

        def write_corrupt(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            if ctrl["name"] == "MP3":
                (self.driver._browser_downloads_dir / "corrupt.mp3").write_bytes(b"NOT_A_VALID_MP3_FILE")

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=done_snap),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps_bad)),
            mock.patch.object(self.driver, "_click_control", side_effect=write_corrupt),
            mock.patch.object(ui.time, "sleep"),
        ):
            with self.assertRaises(UiDriverError) as err:
                self.driver.query(q_bad)
        self.assertEqual((err.exception.code, err.exception.not_submitted), ("MEDIA_UNAVAILABLE", False))
        self.assertFalse((q_bad.output_dir / "receipt_bad-audio-1.mp3").exists())

    def test_timeout_recovery_delayed_session_bind_wrong_session_guard_and_cancel(self) -> None:
        title = "Frame 1020304050607080"
        prompt = ui._build_music_side_chat_prompt("Calm lo-fi beat", title=title, parameters={"format": "mp3", "instrumental": True, "durationSeconds": 25})
        # 模拟 submit 发出点击后 3s 超时尚未跳出新 session_id（meta 已落盘防重）
        meta = {
            "attempt_id": "recover-1",
            "channel": "flow_music",
            "model_id": "flow-lyria",
            "music_mode": "side_chat",
            "music_title": title,
            "music_chat_prompt": prompt,
            "music_session_id": None,
            "music_page": None,
            "music_prev_session_id": "old-prev",
            "requested_format": "mp3",
            "submitted": True,
            "observed_balance_before": 30650,
            "credits_quoted": None,
            "pre_click_texts": ["MEMBER", "Producer · Side chat"],
            "task_id": None,
        }
        self.driver._save_attempt_meta("recover-1", dict(meta))
        q_req = UiQueryRequest(
            attempt_id="recover-1",
            channel="flow_music",
            unit="flow_music_credits",
            model_id="flow-lyria",
            parameters={"format": "mp3"},
            task_id=None,
            output_dir=self.root / "media" / "recover-1" / "raw",
            meta={},
        )

        # 1) 停在旧会话 old-prev -> 绝不误绑，返回 unknown
        old_snap = _old_session_with_draft_snap("old-prev")
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=old_snap):
            r_old = self.driver.query(q_req)
        self.assertEqual(r_old.state, "unknown")
        self.assertIsNone(self.driver._load_attempt_meta("recover-1")["music_session_id"])

        # 2) 页面到达新会话 new-rec?side=1 且存有本单输入文本（仍在生成）-> 自动补绑并落盘，返回 submitted
        in_prog = _blank_side_chat_snap(
            url="flowmusic.app/session/new-rec?side=1",
            extra_texts=[prompt],
            extra_controls=[_ctrl("button", "Stop generating", index=60)],
        )
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=in_prog):
            r_prog = self.driver.query(q_req)
        self.assertEqual(r_prog.state, "submitted")
        self.assertEqual(r_prog.task_id, "music-chat-new-rec")
        self.assertEqual(self.driver._load_attempt_meta("recover-1")["music_session_id"], "new-rec")

        # 3) 生成中调用 cancel -> 绝不点危险按钮，返回 CANCEL_UNSAFE
        c_req = UiCancelRequest(
            attempt_id="recover-1",
            channel="flow_music",
            unit="flow_music_credits",
            task_id="music-chat-new-rec",
            meta={"parameters": {"format": "mp3"}},
        )
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=in_prog), mock.patch.object(
            self.driver, "_click_control"
        ) as click_cancel:
            c_res = self.driver.cancel(c_req)
        self.assertEqual((c_res.state, c_res.code), ("submitted", "CANCEL_UNSAFE"))
        click_cancel.assert_not_called()

        # 4) 超时后浏览器被切到别的会话 other-99 -> query 自动切回原绑定会话 new-rec 并完成下载+质检（绝不重发！）
        other_snap = _old_session_with_draft_snap("other-99")
        done_rec = _completed_session_snap("new-rec", title, prompt, playing=True)
        menu_1 = {
            "address_url": done_rec["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "Download"],
            "controls": [_ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"])],
            "cards": [],
        }
        menu_2 = {
            "address_url": done_rec["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "MP3"],
            "controls": [_ctrl("menu item", "MP3", index=110)],
            "cards": [],
        }
        bal_after = _settings_balance_snap(done_rec["address_url"], 30645)
        rec_snaps = iter([menu_1, menu_2, done_rec, bal_after, done_rec])
        nav_called: list[str] = []

        def fake_open_session(cur_snap: dict, *, session_id: str, not_submitted: bool) -> dict:
            nav_called.append(session_id)
            return done_rec

        def fake_rec_click(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            if ctrl["name"] == "MP3":
                _write_audio(self.driver._browser_downloads_dir / "rec.mp3", "mp3", duration_s=4)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=other_snap),
            mock.patch.object(self.driver, "_open_music_session_url", side_effect=fake_open_session),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(rec_snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_rec_click),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_done = self.driver.query(q_req)
        self.assertEqual(nav_called, ["new-rec"])
        self.assertEqual(r_done.state, "succeeded")
        self.assertEqual(r_done.observed_balance_after, 30645)
        self.assertTrue(pathlib.Path(r_done.media_path).is_file())

    def test_side_chat_api_service_unknown_credits_protocol_roundtrip(self) -> None:
        ledger = TaskLedger(self.root / "api" / "tasks.db")
        media_root = self.root / "api" / "media"
        service = api.FlowBrowserApiService(ledger=ledger, driver=self.driver, media_root=media_root)

        blank = _blank_side_chat_snap()
        bal_before = _settings_balance_snap(blank["address_url"], 30650)
        fixed_hex = bytes.fromhex("abcdef0123456789")
        title = "Frame abcdef0123456789"
        params = {"format": "mp3", "instrumental": True, "durationSeconds": 20}
        chat_prompt = ui._build_music_side_chat_prompt("Gentle morning piano", title=title, parameters=params)
        blank_filled = _blank_side_chat_snap(entry_text=chat_prompt, send_enabled=True)
        done_snap = _completed_session_snap("api-s1", title, chat_prompt)
        menu_1 = {
            "address_url": done_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "Download"],
            "controls": [_ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"])],
            "cards": [],
        }
        menu_2 = {
            "address_url": done_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "MP3"],
            "controls": [_ctrl("menu item", "MP3", index=110)],
            "cards": [],
        }
        bal_after = _settings_balance_snap(done_snap["address_url"], 30640)

        snaps = iter([
            bal_before, blank,  # quote
            bal_before, blank, blank, blank_filled, done_snap, menu_1, menu_2, done_snap, bal_after, done_snap,  # submit
        ])

        def fake_click(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            if ctrl["name"] == "MP3":
                _write_audio(self.driver._browser_downloads_dir / "api_track.mp3", "mp3", duration_s=4)

        with (
            mock.patch.object(ui.os, "urandom", return_value=fixed_hex),
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=blank),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "focused": True, "has_draft": False, "name": "Chat message", "bbox": [100, 100, 300, 40]}),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(self.driver, "_paste_text"),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_click),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            q_status, q_body = service.handle_quote(
                {
                    "channel": "flow_music",
                    "modelId": "flow-lyria",
                    "prompt": "Gentle morning piano",
                    "parameters": params,
                    "outputCount": 1,
                }
            )
            self.assertEqual(q_status, 200)
            self.assertIsNone(q_body["credits"])
            self.assertEqual(q_body["observedBalance"], 30650)

            c_status, c_body = service.handle_create_task(
                {
                    "attemptId": "api-music-1",
                    "channel": "flow_music",
                    "unit": "flow_music_credits",
                    "modelId": "flow-lyria",
                    "prompt": "Gentle morning piano",
                    "parameters": params,
                    "outputCount": 1,
                    "quoteId": q_body["quoteId"],
                    "maxCredits": None,
                }
            )
            self.assertEqual(c_status, 200)
            self.assertEqual(c_body["state"], "succeeded")
            self.assertEqual(c_body["observedBalanceBefore"], 30650)
            self.assertEqual(c_body["observedBalanceAfter"], 30640)

    def test_atspi_walk_samples_music_chat_digests_without_raw_text_or_leaking_to_video(self) -> None:
        # 直接执行嵌入式 _ATSPI_HELPER_SCRIPT 的 collect()/walk()，验证 >512 字符消息仅在官方音乐聊天页的非可编辑正文产出摘要。
        class _FakeExtents:
            def __init__(self, bbox: tuple[int, int, int, int]) -> None:
                self.x, self.y, self.width, self.height = bbox

        class _FakeComp:
            def __init__(self, bbox: tuple[int, int, int, int]) -> None:
                self._bbox = bbox

            def getExtents(self, _coord: int) -> _FakeExtents:
                return _FakeExtents(self._bbox)

        class _FakeText:
            def __init__(self, value: str) -> None:
                self._value = value
                self.characterCount = len(value)

            def getText(self, start: int, end: int) -> str:
                return self._value[start:end]

        class _FakeState:
            def __init__(self, states: list[str]) -> None:
                self._states = states

            def getStates(self) -> list[str]:
                return list(self._states)

        class _FakeAcc:
            def __init__(
                self,
                role: str,
                name: str = "",
                *,
                text: str = "",
                states: list[str] | None = None,
                children: list[_FakeAcc] | None = None,
                attrs: list[str] | None = None,
                bbox: tuple[int, int, int, int] = (10, 10, 100, 30),
            ) -> None:
                self._role = role
                self.name = name
                self.description = ""
                self._text = text
                self._states = list(states or [])
                self._children = list(children or [])
                self.childCount = len(self._children)
                self._attrs = list(attrs or [])
                self._bbox = bbox
                self.parent = None
                for ch in self._children:
                    ch.parent = self

            def getRoleName(self) -> str:
                return self._role

            def getState(self) -> _FakeState:
                return _FakeState(self._states)

            def getChildAtIndex(self, idx: int) -> _FakeAcc:
                return self._children[idx]

            def queryText(self) -> _FakeText:
                if self._text or self._role in ("entry", "paragraph", "static", "text"):
                    return _FakeText(self._text)
                raise NotImplementedError

            def queryComponent(self) -> _FakeComp:
                return _FakeComp(self._bbox)

            def getAttributes(self) -> list[str]:
                return list(self._attrs)

        def run_collect(frame: _FakeAcc) -> dict:
            app = _FakeAcc("application", "Chromium", children=[frame])
            desktop = _FakeAcc("desktop", "", children=[app])

            fake_pyatspi = types.ModuleType("pyatspi")
            fake_pyatspi.DESKTOP_COORDS = 0
            fake_pyatspi.stateToString = lambda s: str(s)
            fake_pyatspi.Registry = types.SimpleNamespace(getDesktop=lambda _i: desktop)

            fake_glib = types.SimpleNamespace(Error=RuntimeError)
            fake_gi = types.ModuleType("gi")
            fake_gi_repo = types.ModuleType("gi.repository")
            fake_gi_repo.GLib = fake_glib
            fake_gi.repository = fake_gi_repo

            ns: dict = {"__name__": "_atspi_test_module"}
            with mock.patch.dict(
                sys.modules,
                {"pyatspi": fake_pyatspi, "gi": fake_gi, "gi.repository": fake_gi_repo},
            ):
                exec(compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec"), ns)
                return ns["collect"]()

        title = "Frame 1234567890abcdef"
        body = (
            "Warm cinematic felt piano over gentle misty pine forest rain, slow evolving cello harmonic swells, "
            "soft analog tape warmth, delicate acoustic percussion brushes, calm dawn sunrise bridge atmosphere, "
            "clean transparent stereo mix with natural acoustic room resonance and zero harsh high frequencies "
            "tailored for a peaceful 15-second film opening."
        )
        prompt_528 = ui._build_music_side_chat_prompt(
            body,
            title=title,
            parameters={"format": "mp3", "instrumental": True, "durationSeconds": 15},
        )
        self.assertGreater(len(prompt_528), 512)
        unsent_draft_528 = prompt_528.replace("Warm cinematic", "Unsent draft!!")

        leading_17 = [_FakeAcc("button", f"Nav {i}", states=["enabled", "sensitive"]) for i in range(17)]
        doc_music = _FakeAcc(
            "document web",
            "Producer · Side chat",
            states=["showing", "visible"],
            children=[
                *leading_17,
                _FakeAcc("static", prompt_528, states=["showing"]),
                _FakeAcc("button", "Copy message", states=["enabled", "sensitive"]),
                _FakeAcc("button", "Pause Morning Bridge Crossing", states=["enabled", "sensitive"]),
                _FakeAcc("link", "Morning Bridge Crossing", states=["enabled", "sensitive"]),
                _FakeAcc(
                    "entry",
                    "Chat message",
                    text=unsent_draft_528,
                    states=["editable", "enabled", "sensitive", "multi line"],
                    children=[_FakeAcc("static", unsent_draft_528, states=["showing"])],
                ),
            ],
        )
        music_frame = _FakeAcc(
            "frame",
            "Flow Music - Chromium",
            states=["active"],
            children=[
                _FakeAcc("entry", "Address and search bar", text="flowmusic.app/session/live-528?side=1"),
                doc_music,
            ],
        )
        snap_music = run_collect(music_frame)
        self.assertTrue(all(len(t) <= 512 for t in snap_music["texts"]))
        self.assertNotIn(prompt_528, snap_music["texts"])
        self.assertEqual(snap_music["controls"][17]["name"], "Copy message")

        expected_digest = ui._music_message_sha256(prompt_528)
        draft_digest = ui._music_message_sha256(unsent_draft_528)
        matched = [d for d in snap_music["music_chat_digests"] if d["sha256"] == expected_digest]
        self.assertEqual(matched, [{"sha256": expected_digest, "control_cursor": 17, "role": "static"}])
        # 可编辑输入框及其子节点草稿绝不进入摘要列表，摘要结构也绝不包含原文。
        self.assertFalse(any(d["sha256"] == draft_digest for d in snap_music["music_chat_digests"]))
        digests_json = json.dumps(snap_music["music_chat_digests"])
        self.assertNotIn(title, digests_json)
        self.assertNotIn("felt piano", digests_json)

        # 多段落消息（含换行分两段 <p>，容器内无控件）也能产出规范化全文摘要。
        para1 = f'Please generate the finished audio now for ONE original instrumental music cue titled "{title}". Target duration: 15 seconds.'
        para2 = "Warm felt piano and gentle strings across a misty mountain bridge at sunrise. Please create a playable track here in this chat."
        multi_para_prompt = f"{para1}\n{para2}"
        doc_multi = _FakeAcc(
            "document web",
            "Producer · Side chat",
            states=["showing", "visible"],
            children=[
                *[_FakeAcc("button", f"Nav {i}", states=["enabled", "sensitive"]) for i in range(5)],
                _FakeAcc(
                    "section",
                    "",
                    children=[
                        _FakeAcc("paragraph", "", text=para1, states=["showing"]),
                        _FakeAcc("paragraph", "", text=para2, states=["showing"]),
                    ],
                ),
                _FakeAcc("button", "Copy message", states=["enabled", "sensitive"]),
            ],
        )
        snap_multi = run_collect(
            _FakeAcc(
                "frame",
                "Flow Music - Chromium",
                states=["active"],
                children=[
                    _FakeAcc("entry", "Address and search bar", text="https://flowmusic.app/session/multi-p?side=1"),
                    doc_multi,
                ],
            )
        )
        multi_digest = ui._music_message_sha256(multi_para_prompt)
        self.assertTrue(
            any(d["sha256"] == multi_digest and d["control_cursor"] == 5 for d in snap_multi["music_chat_digests"])
        )

        # 非官方音乐聊天页（如 Flow 视频页、http 非加密页）绝不采集 music_chat_digests。
        for other_url in (
            "flow.google.com/project/proj-1",
            "http://flowmusic.app/session/live-528?side=1",
        ):
            with self.subTest(url=other_url):
                other_frame = _FakeAcc(
                    "frame",
                    "Flow - Chromium",
                    states=["active"],
                    children=[
                        _FakeAcc("entry", "Address and search bar", text=other_url),
                        _FakeAcc(
                            "document web",
                            "Flow",
                            states=["showing", "visible"],
                            children=[_FakeAcc("static", prompt_528, states=["showing"])],
                        ),
                    ],
                )
                snap_other = run_collect(other_frame)
                self.assertEqual(snap_other["music_chat_digests"], [])

    def test_real_device_rescue_long_prompt_over_512_and_official_rename_morning_bridge_crossing(self) -> None:
        # 复现真机故障：528+ 字符完整指令超出 AT-SPI texts 512 上限，且官方将随机 Frame 标题改名为 Morning Bridge Crossing，
        # 首次已发但未绑定 music_session_id；经 GET 只读救回后自动绑定 session_id、锁定改名曲并完成下载+实测音频质检，绝不重发。
        orig_title = "Frame 9988776655443322"
        renamed_title = "Morning Bridge Crossing"
        long_body = (
            "A serene 20-second orchestral acoustic piece capturing morning mist drifting across an old stone bridge "
            "over a quiet river valley, warm felt piano arpeggios, soft solo cello melody, subtle harp harmonics, "
            "gentle breathing room and organic stereo acoustics with no percussion clutter and no abrupt fade-out."
        )
        prompt_528 = ui._build_music_side_chat_prompt(
            long_body,
            title=orig_title,
            parameters={"format": "mp3", "instrumental": True, "durationSeconds": 20},
        )
        self.assertGreater(len(prompt_528), 512)
        expected_sha = ui._music_message_sha256(prompt_528)

        # 模拟已发但意外断连 / 超时后尚未绑 sid 的落盘状态
        meta = {
            "attempt_id": "live-rescue-528",
            "channel": "flow_music",
            "model_id": "flow-lyria",
            "music_mode": "side_chat",
            "music_title": orig_title,
            "music_chat_prompt": prompt_528,
            "music_session_id": None,
            "music_page": None,
            "music_prev_session_id": "old-prev-session",
            "requested_format": "mp3",
            "submitted": True,
            "observed_balance_before": 30650,
            "credits_quoted": None,
            "pre_click_texts": [
                "MEMBER",
                "Producer · Side chat",
                "Play Legacy Bottom Track",
                "More options for Legacy Bottom Track",
            ],
            "task_id": None,
        }
        self.driver._save_attempt_meta("live-rescue-528", dict(meta))
        q_req = UiQueryRequest(
            attempt_id="live-rescue-528",
            channel="flow_music",
            unit="flow_music_credits",
            model_id="flow-lyria",
            parameters={"format": "mp3"},
            task_id=None,
            output_dir=self.root / "media" / "live-rescue-528" / "raw",
            meta={},
        )

        # 1) 仍处于生成中（无曲行、无 Reply/Make another，但 >512 正文摘要唯一命中于 cursor=17 且紧邻 Copy message[17]）-> 自动绑定并返回 submitted
        leading_17 = [_ctrl("button", f"Sidebar {i}", index=i) for i in range(17)]
        leading_17[1] = _ctrl("button", "Settings menu", index=1)
        leading_17[2] = _ctrl("button", "New side chat", index=2)
        in_prog_528 = {
            "address_url": "flowmusic.app/session/live-sid-01?side=1",
            "has_document": True,
            "doc_busy": False,
            "texts": ["MEMBER", "Producer · Side chat", "Producer", "Producer is AI and can make mistakes."],
            "music_chat_digests": [{"sha256": expected_sha, "control_cursor": 17, "role": "static"}],
            "controls": [
                *leading_17,
                _ctrl("button", "Copy message", index=17),
                _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
            ],
            "cards": [],
        }
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=in_prog_528),
            mock.patch.object(self.driver, "_click_control") as click_prog,
        ):
            r_prog = self.driver.query(q_req)
        self.assertEqual(r_prog.state, "submitted")
        self.assertEqual(r_prog.task_id, "music-chat-live-sid-01")
        click_prog.assert_not_called()

        # 2) 重置为未绑 sid，模拟直接对已完成且改名后的真机页面执行 GET 救回（texts 不含 >512 原文，也不含 orig_title！）
        self.driver._save_attempt_meta("live-rescue-528", dict(meta))
        done_renamed = {
            "address_url": "flowmusic.app/session/live-sid-01?side=1",
            "has_document": True,
            "doc_busy": False,
            "texts": [
                "MEMBER",
                "Producer · Side chat",
                "Producer",
                "Producer is AI and can make mistakes.",
                renamed_title,
                f"More options for {renamed_title}",
            ],
            "music_chat_digests": [{"sha256": expected_sha, "control_cursor": 17, "role": "static"}],
            "controls": [
                *leading_17,
                _ctrl("button", "Copy message", index=17),
                *_track_row_controls(renamed_title, start_index=20, playing=True),
                _ctrl("button", "React", index=30),
                _ctrl("button", "Reply to message", index=31),
                _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                _ctrl("button", "Add audio or image", index=41),
                _ctrl("button", "Make another with your last prompt", index=42),
                # 底部常驻播放器同步播放改名曲并含同名 More options（index=82）
                _ctrl("button", f"Pause {renamed_title}", index=80),
                _ctrl("toggle button", f"Like {renamed_title}", index=81),
                _ctrl("button", f"More options for {renamed_title}", index=82),
            ],
            "cards": [],
        }
        menu_1 = {
            "address_url": done_renamed["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {renamed_title}", "Download", "Download video", "Get stems"],
            "music_chat_digests": [],
            "controls": [
                _ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"]),
                _ctrl("menu item", "Download video", index=101),
                _ctrl("menu item", "Get stems", index=102),
            ],
            "cards": [],
        }
        menu_2 = {
            "address_url": done_renamed["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {renamed_title}", "MP3", "WAV", "M4A"],
            "music_chat_digests": [],
            "controls": [
                _ctrl("menu item", "MP3", index=110),
                _ctrl("menu item", "WAV", index=111),
                _ctrl("menu item", "M4A", index=112),
            ],
            "cards": [],
        }
        bal_after = _settings_balance_snap(done_renamed["address_url"], 30640)
        snaps_rescue = iter([menu_1, menu_2, done_renamed, bal_after, done_renamed])
        clicked_rescue: list[tuple[str, int]] = []

        def fake_rescue_click(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            clicked_rescue.append((str(ctrl["name"]), int(ctrl["index"])))
            if ctrl["name"] == "MP3":
                _write_audio(self.driver._browser_downloads_dir / "morning_bridge_crossing.mp3", "mp3", duration_s=4)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=done_renamed),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps_rescue)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_rescue_click),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_ok = self.driver.query(q_req)

        self.assertEqual(r_ok.state, "succeeded")
        self.assertEqual(r_ok.task_id, "music-chat-live-sid-01")
        self.assertEqual(r_ok.content_type, "audio/mpeg")
        self.assertEqual(r_ok.observed_balance_after, 30640)
        self.assertTrue(pathlib.Path(r_ok.media_path).is_file())
        saved_meta = self.driver._load_attempt_meta("live-rescue-528")
        self.assertEqual(saved_meta["music_session_id"], "live-sid-01")
        self.assertEqual(saved_meta["music_page"], "flowmusic.app/session/live-sid-01")
        self.assertEqual(saved_meta["music_resolved_title"], renamed_title)
        # 精确点击会话行 More options(index=25) -> Download -> MP3，绝不点底栏(82)、Send message 或 Make another
        self.assertEqual(
            clicked_rescue,
            [(f"More options for {renamed_title}", 25), ("Download", 100), ("MP3", 110), ("Settings menu", 1)],
        )

        # 3) 首次提交直接返回改名且曲名偶含普通英文敏感词（如 "Delete the Rain"）时，More options 仍可安全打开，而真正危险的 menu item Delete 依然禁止点击
        tricky_title = "Delete the Rain"
        self.driver._save_attempt_meta(
            "live-rescue-tricky",
            {
                **meta,
                "attempt_id": "live-rescue-tricky",
                "requested_format": "wav",
            },
        )
        done_tricky = {
            **done_renamed,
            "address_url": "flowmusic.app/session/live-sid-02?side=1",
            "texts": ["MEMBER", "Producer · Side chat", tricky_title, f"More options for {tricky_title}"],
            "controls": [
                *leading_17,
                _ctrl("button", "Copy message", index=17),
                *_track_row_controls(tricky_title, start_index=20, playing=True),
                _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
            ],
        }
        tricky_m1 = {
            **menu_1,
            "address_url": done_tricky["address_url"],
            "texts": [f"More options for {tricky_title}", "Download", "Delete"],
            "controls": [
                _ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"]),
                _ctrl("menu item", "Delete", index=105),
            ],
        }
        tricky_m2 = {
            **menu_2,
            "address_url": done_tricky["address_url"],
            "texts": [f"More options for {tricky_title}", "MP3", "WAV"],
        }
        snaps_tricky = iter([tricky_m1, tricky_m2, done_tricky, _settings_balance_snap(done_tricky["address_url"], 30630), done_tricky])

        def fake_tricky_click(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            if ctrl["name"] == "WAV":
                _write_audio(self.driver._browser_downloads_dir / "delete_the_rain.wav", "wav", duration_s=4)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=done_tricky),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps_tricky)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_tricky_click),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_tricky = self.driver.query(
                UiQueryRequest(
                    attempt_id="live-rescue-tricky",
                    channel="flow_music",
                    unit="flow_music_credits",
                    model_id="flow-lyria",
                    parameters={"format": "wav"},
                    task_id=None,
                    output_dir=self.root / "media" / "live-rescue-tricky" / "raw",
                    meta={},
                )
            )
        self.assertEqual(r_tricky.state, "succeeded")
        self.assertEqual(r_tricky.content_type, "audio/wav")
        with self.assertRaises(UiDriverError):
            ui._assert_safe_music_side_chat_click(_ctrl("menu item", "Delete", index=105), not_submitted=False)

    def test_renamed_track_and_digest_strict_negative_guards(self) -> None:
        # 严格负向边界：多曲、多消息、非同一正文（仅含标题串）、无 Copy message 改名、曲卡在消息前、底栏冒充、
        # 回复文字纯 link、撞旧底栏曲名、旧 session_id、游标跨区、改名后漂移、菜单归属不符，全部拒绝且零误点。
        orig_title = "Frame 554433221100aabb"
        prompt = ui._build_music_side_chat_prompt(
            "Quiet evening acoustic guitar and soft warm rain " * 10,
            title=orig_title,
            parameters={"format": "mp3", "instrumental": True, "durationSeconds": 20},
        )
        self.assertGreater(len(prompt), 512)
        expected_sha = ui._music_message_sha256(prompt)
        wrong_sha = ui._music_message_sha256(prompt + " extra")

        base_meta = {
            "attempt_id": "neg-guard",
            "channel": "flow_music",
            "model_id": "flow-lyria",
            "music_mode": "side_chat",
            "music_title": orig_title,
            "music_chat_prompt": prompt,
            "music_session_id": None,
            "music_page": None,
            "music_prev_session_id": "prev-old",
            "requested_format": "mp3",
            "submitted": True,
            "observed_balance_before": 30650,
            "credits_quoted": None,
            "pre_click_texts": [
                "MEMBER",
                "Producer · Side chat",
                "Play Legacy Bottom Track",
                "More options for Legacy Bottom Track",
            ],
            "task_id": None,
        }

        def make_snap(
            *,
            sid: str = "new-guard-1",
            digests: list[dict] | None = None,
            controls: list[dict] | None = None,
            extra_texts: list[str] | None = None,
        ) -> dict:
            base_ctrls = [
                _ctrl("button", "Settings menu", index=1),
                _ctrl("button", "New side chat", index=2),
            ]
            if controls is None:
                controls = [
                    _ctrl("button", "Copy message", index=17),
                    *_track_row_controls("Morning Bridge Crossing", start_index=20, playing=True),
                    _ctrl("button", "Reply to message", index=31),
                    _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                ]
            return {
                "address_url": f"flowmusic.app/session/{sid}?side=1",
                "has_document": True,
                "doc_busy": False,
                "texts": ["MEMBER", "Producer · Side chat", *(extra_texts or [])],
                "music_chat_digests": [{"sha256": expected_sha, "control_cursor": 17, "role": "static"}] if digests is None else digests,
                "controls": [*base_ctrls, *controls],
                "cards": [],
            }

        negative_cases: list[tuple[str, dict, dict]] = [
            # 1) 只在 texts 匹配到随机标题字符串，但正文 SHA-256 不匹配 -> 绝不绑定也不下载
            (
                "title_substring_only_wrong_body",
                base_meta,
                make_snap(
                    digests=[{"sha256": wrong_sha, "control_cursor": 17, "role": "static"}],
                    extra_texts=[f"Reference note mentioning {orig_title}"],
                ),
            ),
            # 2) 多曲会话（聊天区内 2 条歌曲行）-> 拒绝歧义
            (
                "multi_track_rows",
                base_meta,
                make_snap(
                    controls=[
                        _ctrl("button", "Copy message", index=17),
                        *_track_row_controls("Morning Bridge Crossing", start_index=20, playing=True),
                        *_track_row_controls("Second Track Cue", start_index=30, playing=False),
                        _ctrl("button", "Reply to message", index=38),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
            # 3) 多消息会话（2 个 Copy message）-> 拒绝
            (
                "multi_copy_message",
                base_meta,
                make_snap(
                    controls=[
                        _ctrl("button", "Copy message", index=10),
                        _ctrl("button", "Copy message", index=17),
                        *_track_row_controls("Morning Bridge Crossing", start_index=20, playing=True),
                        _ctrl("button", "Reply to message", index=31),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
            # 4) 缺少 Copy message 时严禁改名认领
            (
                "missing_copy_message_renamed",
                base_meta,
                make_snap(
                    controls=[
                        *_track_row_controls("Morning Bridge Crossing", start_index=20, playing=True),
                        _ctrl("button", "Reply to message", index=31),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
            # 5) 歌曲行位于 Copy message / 用户消息之前（旧卡）-> 拒绝
            (
                "track_before_user_message",
                base_meta,
                make_snap(
                    digests=[{"sha256": expected_sha, "control_cursor": 30, "role": "static"}],
                    controls=[
                        *_track_row_controls("Morning Bridge Crossing", start_index=10, playing=True),
                        _ctrl("button", "Copy message", index=30),
                        _ctrl("button", "Reply to message", index=35),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
            # 6) 歌曲行位于 Chat message 之后（底栏冒充）-> 拒绝
            (
                "track_after_chat_entry",
                base_meta,
                make_snap(
                    controls=[
                        _ctrl("button", "Copy message", index=17),
                        _ctrl("button", "Reply to message", index=31),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                        *_track_row_controls("Morning Bridge Crossing", start_index=50, playing=True),
                    ],
                ),
            ),
            # 7) 回复文字中的普通 link（缺少 Play/Remix/Like/More 歌曲行结构）-> 拒绝
            (
                "reply_text_plain_link",
                base_meta,
                make_snap(
                    controls=[
                        _ctrl("button", "Copy message", index=17),
                        _ctrl("link", "Morning Bridge Crossing", index=22),
                        _ctrl("button", "Reply to message", index=31),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
            # 8) 歌曲行缺少紧前 Play/Pause 播放控件时不允许改名认领
            (
                "renamed_without_play_control",
                base_meta,
                make_snap(
                    controls=[
                        _ctrl("button", "Copy message", index=17),
                        _ctrl("link", "Morning Bridge Crossing", index=22, text="Morning Bridge Crossing"),
                        _ctrl("button", "Remix Morning Bridge Crossing", index=23),
                        _ctrl("toggle button", "Like Morning Bridge Crossing", index=24),
                        _ctrl("button", "More options for Morning Bridge Crossing", index=25),
                        _ctrl("button", "Reply to message", index=31),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
            # 9) 改名标题命中发前底栏已有旧曲名 -> 拒绝
            (
                "renamed_collides_with_pre_click_bottom_track",
                base_meta,
                make_snap(
                    controls=[
                        _ctrl("button", "Copy message", index=17),
                        *_track_row_controls("Legacy Bottom Track", start_index=20, playing=True),
                        _ctrl("button", "Reply to message", index=31),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
            # 10) 会话 ID 与旧会话一致 -> 绝不绑定也不认领
            (
                "same_as_prev_session_id",
                base_meta,
                make_snap(sid="prev-old"),
            ),
            # 11) 摘要位置与 Copy message 间距过大（跨其他控件）-> 拒绝改名
            (
                "digest_far_from_copy_message",
                base_meta,
                make_snap(
                    digests=[{"sha256": expected_sha, "control_cursor": 5, "role": "static"}],
                ),
            ),
            # 12) 已锁定改名曲名后若页面漂移为另一首曲名 -> 拒绝
            (
                "locked_resolved_title_drift",
                {
                    **base_meta,
                    "music_session_id": "new-guard-1",
                    "music_page": "flowmusic.app/session/new-guard-1",
                    "music_resolved_title": "Morning Bridge Crossing",
                },
                make_snap(
                    controls=[
                        _ctrl("button", "Copy message", index=17),
                        *_track_row_controls("Unexpected Other Track", start_index=20, playing=True),
                        _ctrl("button", "Reply to message", index=31),
                        _ctrl("entry", "Chat message", index=40, text="", states=["editable", "enabled", "sensitive", "multi line"]),
                    ],
                ),
            ),
        ]

        for label, case_meta, snap in negative_cases:
            att_id = f"neg-{label}"
            with self.subTest(case=label):
                self.driver._save_attempt_meta(att_id, {**case_meta, "attempt_id": att_id})
                q_neg = UiQueryRequest(
                    attempt_id=att_id,
                    channel="flow_music",
                    unit="flow_music_credits",
                    model_id="flow-lyria",
                    parameters={"format": "mp3"},
                    task_id=None,
                    output_dir=self.root / "media" / att_id / "raw",
                    meta={},
                )
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap),
                    mock.patch.object(self.driver, "_click_control") as click_mock,
                ):
                    res = self.driver.query(q_neg)
                self.assertEqual(res.state, "unknown")
                click_mock.assert_not_called()
                if label in ("title_substring_only_wrong_body", "same_as_prev_session_id"):
                    self.assertIsNone(self.driver._load_attempt_meta(att_id)["music_session_id"])

        # 13) 改名曲展开菜单后 texts 归属指向他曲 -> 必须按 Esc 并返回 unknown，绝不点击 Download/MP3
        att_menu = "neg-renamed-menu-mismatch"
        self.driver._save_attempt_meta(att_menu, {**base_meta, "attempt_id": att_menu})
        ok_renamed_snap = make_snap()
        wrong_menu_snap = {
            "address_url": ok_renamed_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": ["More options for Someone Else Track", "Download"],
            "music_chat_digests": [],
            "controls": [_ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"])],
            "cards": [],
        }
        menu_snaps = iter([wrong_menu_snap, ok_renamed_snap])
        clicked_menu: list[str] = []
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=ok_renamed_snap),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(menu_snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=lambda c, **kw: clicked_menu.append(str(c["name"]))),
            mock.patch.object(self.driver, "_press_escape") as esc_mock,
            mock.patch.object(ui.time, "sleep"),
        ):
            r_mismatch = self.driver.query(
                UiQueryRequest(
                    attempt_id=att_menu,
                    channel="flow_music",
                    unit="flow_music_credits",
                    model_id="flow-lyria",
                    parameters={"format": "mp3"},
                    task_id=None,
                    output_dir=self.root / "media" / att_menu / "raw",
                    meta={},
                )
            )
        self.assertEqual(r_mismatch.state, "unknown")
        self.assertEqual(clicked_menu, ["More options for Morning Bridge Crossing"])
        esc_mock.assert_called_once()

    def test_ffprobe_bounded_timeout_preserves_staged_wav_and_recovers_on_requery_without_resubmit(self) -> None:
        # 1) ultra_media_common.verify_media_file 默认 probe_timeout_s=None（不改变 Colab/其他调用）；
        #    Flow 路径显式传 30s 有界超时，TimeoutExpired -> MediaProbeTimeoutError（与 MediaValidationError 严格区分）。
        sample_wav = self.root / "sample_probe.wav"
        _write_audio(sample_wav, "wav", duration_s=2)

        from scripts import ultra_media_common as umc

        real_run = subprocess.run
        seen_timeouts: list[float | None] = []

        def spy_run(*args, **kwargs):
            cmd = args[0] if args else kwargs.get("args")
            if isinstance(cmd, list) and cmd and "ffprobe" in str(cmd[0]):
                seen_timeouts.append(kwargs.get("timeout"))
            return real_run(*args, **kwargs)

        with mock.patch.object(umc.subprocess, "run", side_effect=spy_run):
            umc.verify_media_file(sample_wav, "audio")
            umc.verify_media_file(sample_wav, "audio", probe_timeout_s=ui.FLOW_FFPROBE_TIMEOUT_S)
        self.assertEqual(seen_timeouts, [None, 30.0])

        def timeout_run(*args, **kwargs):
            raise subprocess.TimeoutExpired(cmd=args[0], timeout=kwargs.get("timeout", 30.0))

        with mock.patch.object(umc.subprocess, "run", side_effect=timeout_run):
            with self.assertRaises(umc.MediaProbeTimeoutError) as t_err:
                umc.verify_media_file(sample_wav, "audio", probe_timeout_s=30.0)
        self.assertNotIsInstance(t_err.exception, umc.MediaValidationError)

        # 2) 端到端 FlowBrowserApiService + OfficialFlowUiDriver：
        #    WAV 落盘后在 driver ffprobe 质检阶段超时 -> 释放锁、置 unknown（绝不判 failed、绝不删文件），
        #    后续同单 GET 直接重查受控目录内已落盘的原 WAV 并通过质检入库，零浏览器导航/点击/重发。
        shared_media_root = (self.root / "media").resolve()
        ledger = TaskLedger(self.root / "api_timeout" / "tasks.db")
        service = api.FlowBrowserApiService(ledger=ledger, driver=self.driver, media_root=shared_media_root)

        blank = _blank_side_chat_snap()
        bal_before = _settings_balance_snap(blank["address_url"], 30650)
        fixed_hex = bytes.fromhex("1234567890abcdef")
        title = "Frame 1234567890abcdef"
        params = {"format": "wav", "instrumental": True, "durationSeconds": 15}
        chat_prompt = ui._build_music_side_chat_prompt("Warm cello dawn motif", title=title, parameters=params)
        blank_filled = _blank_side_chat_snap(entry_text=chat_prompt, send_enabled=True)
        done_snap = _completed_session_snap("wav-timeout-s1", title, chat_prompt)
        menu_1 = {
            "address_url": done_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "Download"],
            "controls": [_ctrl("menu item", "Download", index=100, states=["enabled", "sensitive", "expandable"])],
            "cards": [],
        }
        menu_2 = {
            "address_url": done_snap["address_url"],
            "has_document": True,
            "doc_busy": False,
            "texts": [f"More options for {title}", "WAV"],
            "controls": [_ctrl("menu item", "WAV", index=110)],
            "cards": [],
        }
        snaps_submit = iter([
            bal_before, blank,  # quote
            bal_before, blank, blank, blank_filled, done_snap, menu_1, menu_2,  # submit -> download -> ffprobe timeout
        ])
        send_clicks: list[str] = []

        def click_write_wav(ctrl: dict, *, not_submitted: bool, submitting: bool = False) -> None:
            send_clicks.append(str(ctrl["name"]))
            if ctrl["name"] == "WAV":
                _write_audio(self.driver._browser_downloads_dir / "timeout_cue.wav", "wav", duration_s=3)

        probe_timeouts_seen: list[float | None] = []

        def first_probe_times_out(path: pathlib.Path, *, probe_timeout_s: float | None = None) -> dict:
            probe_timeouts_seen.append(probe_timeout_s)
            raise ui.MediaProbeTimeoutError(f"ffprobe timed out after {probe_timeout_s}s")

        with (
            mock.patch.object(ui.os, "urandom", return_value=fixed_hex),
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=blank),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps_submit)),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "focused": True, "has_draft": False, "name": "Chat message", "bbox": [100, 100, 300, 40]}),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(self.driver, "_paste_text"),
            mock.patch.object(self.driver, "_click_control", side_effect=click_write_wav),
            mock.patch.object(self.driver, "_press_escape"),
            mock.patch.object(ui, "verify_mix_ready_audio", side_effect=first_probe_times_out),
            mock.patch.object(ui.time, "sleep"),
        ):
            q_status, q_body = service.handle_quote(
                {
                    "channel": "flow_music",
                    "modelId": "flow-lyria",
                    "prompt": "Warm cello dawn motif",
                    "parameters": params,
                    "outputCount": 1,
                }
            )
            self.assertEqual(q_status, 200)
            c_status, c_body = service.handle_create_task(
                {
                    "attemptId": "wav-probe-timeout-1",
                    "channel": "flow_music",
                    "unit": "flow_music_credits",
                    "modelId": "flow-lyria",
                    "prompt": "Warm cello dawn motif",
                    "parameters": params,
                    "outputCount": 1,
                    "quoteId": q_body["quoteId"],
                    "maxCredits": None,
                }
            )

        self.assertEqual(probe_timeouts_seen, [30.0])
        self.assertEqual(c_status, 202)
        self.assertEqual(c_body["state"], "unknown")
        self.assertEqual(c_body["code"], "MEDIA_UNAVAILABLE")
        self.assertIs(c_body["notSubmitted"], False)

        staged_wav = shared_media_root / "wav-probe-timeout-1" / "raw" / "receipt_wav-probe-timeout-1.wav"
        self.assertTrue(staged_wav.is_file(), "ffprobe 超时绝不能删除已落盘的暂存 WAV")
        meta_after_timeout = self.driver._load_attempt_meta("wav-probe-timeout-1")
        self.assertIsNone(meta_after_timeout["staged_media_path"])
        self.assertEqual(meta_after_timeout["pending_probe_media_path"], str(staged_wav))
        self.assertEqual(meta_after_timeout["pending_probe_content_type"], "audio/wav")
        self.assertEqual(meta_after_timeout["pending_probe_sha256"], umc.sha256_file(staged_wav))

        # 2a) 若二次 GET 复查仍超时 -> 保持 unknown、仍不删文件、零浏览器交互
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("must not touch browser")),
            mock.patch.object(self.driver, "_click_control", side_effect=AssertionError("must not click browser")),
            mock.patch.object(ui, "verify_mix_ready_audio", side_effect=first_probe_times_out),
        ):
            g_status_still, g_body_still = service.handle_get_task("wav-probe-timeout-1")
        self.assertEqual((g_status_still, g_body_still["state"]), (200, "unknown"))
        self.assertTrue(staged_wav.is_file())

        # 2b) 若后续 GET 复查时先在 API 侧 _ingest_verified_media 发生 ffprobe 超时（driver 已通过并晋升 staged_media_path）->
        #     API 必须降为 unknown 而绝不判永久 failed，也不删文件；再查一次即入库 succeeded！
        api_probe_timeouts: list[float | None] = []

        def api_timeout_once(path: pathlib.Path, expected_kind: str, *, probe_timeout_s: float | None = None) -> dict:
            api_probe_timeouts.append(probe_timeout_s)
            raise api.MediaProbeTimeoutError(f"api ffprobe timed out after {probe_timeout_s}s")

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("must not touch browser")),
            mock.patch.object(self.driver, "_click_control", side_effect=AssertionError("must not click browser")),
            mock.patch.object(api, "verify_media_file", side_effect=api_timeout_once),
        ):
            g_status_api_to, g_body_api_to = service.handle_get_task("wav-probe-timeout-1")
        self.assertEqual(api_probe_timeouts, [30.0])
        self.assertEqual((g_status_api_to, g_body_api_to["state"]), (200, "unknown"))
        self.assertEqual(g_body_api_to["code"], "MEDIA_UNAVAILABLE")
        self.assertTrue(staged_wav.is_file())
        meta_promoted = self.driver._load_attempt_meta("wav-probe-timeout-1")
        self.assertEqual(meta_promoted["staged_media_path"], str(staged_wav))
        self.assertNotIn("pending_probe_media_path", meta_promoted)

        # 2c) 再次 GET（恢复正常 ffprobe）：零浏览器交互、零重发，完成 WAV 入库并可通过 resolve_verified_media 取出
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("must not touch browser")),
            mock.patch.object(self.driver, "_click_control", side_effect=AssertionError("must not click browser")),
        ):
            g_status_ok, g_body_ok = service.handle_get_task("wav-probe-timeout-1")
        self.assertEqual((g_status_ok, g_body_ok["state"]), (200, "succeeded"))
        self.assertEqual(send_clicks.count("Send message"), 1)
        media_path, content_type, digest, size_bytes = service.resolve_verified_media("wav-probe-timeout-1")
        self.assertEqual(content_type, "audio/wav")
        self.assertTrue(media_path.is_file())
        self.assertEqual(digest, umc.sha256_file(staged_wav))
        self.assertGreater(size_bytes, 1000)

        # 3) 对比：复查时若文件确实损坏（MediaValidationError，非超时）必须清理坏文件并撤回待检登记
        corrupt_att = "wav-corrupt-after-timeout"
        corrupt_raw = shared_media_root / corrupt_att / "raw"
        corrupt_raw.mkdir(parents=True, exist_ok=True)
        corrupt_file = corrupt_raw / f"receipt_{corrupt_att}.wav"
        corrupt_file.write_bytes(b"RIFF" + b"\x00" * 64)
        self.driver._save_attempt_meta(
            corrupt_att,
            {
                "attempt_id": corrupt_att,
                "channel": "flow_music",
                "model_id": "flow-lyria",
                "music_mode": "side_chat",
                "music_title": title,
                "requested_format": "wav",
                "submitted": True,
                "staged_media_path": None,
                "pending_probe_media_path": str(corrupt_file),
                "pending_probe_content_type": "audio/wav",
                "pending_probe_sha256": umc.sha256_file(corrupt_file),
            },
        )
        with self.assertRaises(UiDriverError) as bad_err:
            self.driver.query(
                UiQueryRequest(
                    attempt_id=corrupt_att,
                    channel="flow_music",
                    unit="flow_music_credits",
                    model_id="flow-lyria",
                    parameters={"format": "wav"},
                    task_id=None,
                    output_dir=corrupt_raw,
                    meta={},
                )
            )
        self.assertEqual((bad_err.exception.code, bad_err.exception.not_submitted), ("MEDIA_UNAVAILABLE", False))
        self.assertFalse(corrupt_file.exists(), "真损坏文件在复查失败时必须删除")
        self.assertNotIn("pending_probe_media_path", self.driver._load_attempt_meta(corrupt_att))

    def test_pending_probe_recovery_strict_ownership_path_format_and_tamper_guards(self) -> None:
        # 严格校验归属/路径/格式/摘要/非链接，绝不能任意接盘未登记、越界、篡改或错格式文件。
        from scripts import ultra_media_common as umc

        valid_wav = self.root / "outside_valid.wav"
        _write_audio(valid_wav, "wav", duration_s=2)
        valid_bytes = valid_wav.read_bytes()
        valid_sha = umc.sha256_file(valid_wav)

        def make_meta(att_id: str, **overrides) -> dict:
            base = {
                "attempt_id": att_id,
                "channel": "flow_music",
                "model_id": "flow-lyria",
                "music_mode": "side_chat",
                "music_title": "Frame aabbccddeeff1122",
                "music_chat_prompt": 'Please generate "Frame aabbccddeeff1122"',
                "music_session_id": "s-own-1",
                "music_page": "flowmusic.app/session/s-own-1",
                "requested_format": "wav",
                "submitted": True,
                "staged_media_path": None,
                "task_id": "music-chat-s-own-1",
            }
            base.update(overrides)
            return base

        # 1) 未登记 pending_probe_* 时，即使受控目录内被放入同名有效 WAV 也绝不任意接盘
        stray_att = "stray-unowned-1"
        stray_raw = self.driver._media_root / stray_att / "raw"
        stray_raw.mkdir(parents=True, exist_ok=True)
        (stray_raw / f"receipt_{stray_att}.wav").write_bytes(valid_bytes)
        self.driver._save_attempt_meta(stray_att, make_meta(stray_att))
        with mock.patch.object(
            self.driver,
            "_navigate_to_channel",
            return_value=_blank_side_chat_snap(url="flowmusic.app/session/s-own-1?side=1"),
        ):
            r_stray = self.driver.query(
                UiQueryRequest(
                    attempt_id=stray_att,
                    channel="flow_music",
                    unit="flow_music_credits",
                    model_id="flow-lyria",
                    parameters={"format": "wav"},
                    task_id="music-chat-s-own-1",
                    output_dir=stray_raw,
                    meta={},
                )
            )
        self.assertEqual(r_stray.state, "unknown")

        # 2) 越界路径 / 错文件名 / 错格式 / 错内容类型 / 符号链接 / 硬链接 / 摘要被篡改 / 错 task_id / 残缺登记 -> 全部拒绝且零浏览器操作
        guard_cases: list[tuple[str, dict, dict]] = []

        # 2a) 路径逃逸到媒体根目录之外
        guard_cases.append((
            "path_escape_outside",
            {"pending_probe_media_path": str(valid_wav), "pending_probe_content_type": "audio/wav", "pending_probe_sha256": valid_sha},
            {"format": "wav"},
        ))
        # 2b) 指向另一任务的受控目录文件
        other_raw = self.driver._media_root / "other-att-99" / "raw"
        other_raw.mkdir(parents=True, exist_ok=True)
        other_file = other_raw / "receipt_other-att-99.wav"
        other_file.write_bytes(valid_bytes)
        guard_cases.append((
            "cross_attempt_file",
            {"pending_probe_media_path": str(other_file), "pending_probe_content_type": "audio/wav", "pending_probe_sha256": valid_sha},
            {"format": "wav"},
        ))
        # 2c) 请求格式不匹配（原单 wav，查询 mp3）
        fmt_raw = self.driver._media_root / "guard-fmt-mismatch" / "raw"
        fmt_raw.mkdir(parents=True, exist_ok=True)
        fmt_file = fmt_raw / "receipt_guard-fmt-mismatch.wav"
        fmt_file.write_bytes(valid_bytes)
        guard_cases.append((
            "fmt_mismatch",
            {"pending_probe_media_path": str(fmt_file), "pending_probe_content_type": "audio/wav", "pending_probe_sha256": valid_sha},
            {"format": "mp3"},
        ))
        # 2d) 符号链接替身
        sym_raw = self.driver._media_root / "guard-symlink" / "raw"
        sym_raw.mkdir(parents=True, exist_ok=True)
        sym_file = sym_raw / "receipt_guard-symlink.wav"
        sym_file.symlink_to(valid_wav)
        guard_cases.append((
            "symlink",
            {"pending_probe_media_path": str(sym_file), "pending_probe_content_type": "audio/wav", "pending_probe_sha256": valid_sha},
            {"format": "wav"},
        ))
        # 2e) 硬链接替身（nlink > 1）
        hl_raw = self.driver._media_root / "guard-hardlink" / "raw"
        hl_raw.mkdir(parents=True, exist_ok=True)
        hl_file = hl_raw / "receipt_guard-hardlink.wav"
        hl_file.write_bytes(valid_bytes)
        (hl_raw / "alias.wav").hardlink_to(hl_file)
        guard_cases.append((
            "hardlink",
            {"pending_probe_media_path": str(hl_file), "pending_probe_content_type": "audio/wav", "pending_probe_sha256": valid_sha},
            {"format": "wav"},
        ))
        # 2f) 落盘文件摘要被篡改
        tamper_raw = self.driver._media_root / "guard-tamper" / "raw"
        tamper_raw.mkdir(parents=True, exist_ok=True)
        tamper_file = tamper_raw / "receipt_guard-tamper.wav"
        tamper_file.write_bytes(valid_bytes)
        guard_cases.append((
            "tamper",
            {"pending_probe_media_path": str(tamper_file), "pending_probe_content_type": "audio/wav", "pending_probe_sha256": "0" * 64},
            {"format": "wav"},
        ))
        # 2g) 残缺登记（只剩 sha256 缺路径）不能降级绕过
        guard_cases.append((
            "partial_meta",
            {"pending_probe_sha256": valid_sha},
            {"format": "wav"},
        ))

        for name, overrides, q_params in guard_cases:
            att_id = f"guard-{name}" if not name.startswith("guard-") else name
            if name in ("fmt_mismatch", "symlink", "hardlink", "tamper"):
                att_id = f"guard-{name.replace('_', '-')}"
            raw_dir = self.driver._media_root / att_id / "raw"
            raw_dir.mkdir(parents=True, exist_ok=True)
            with self.subTest(guard=name):
                self.driver._save_attempt_meta(att_id, make_meta(att_id, **overrides))
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("must fail closed before browser")),
                    mock.patch.object(self.driver, "_click_control", side_effect=AssertionError("must not click")),
                ):
                    with self.assertRaises(UiDriverError) as g_err:
                        self.driver.query(
                            UiQueryRequest(
                                attempt_id=att_id,
                                channel="flow_music",
                                unit="flow_music_credits",
                                model_id="flow-lyria",
                                parameters=q_params,
                                task_id="music-chat-s-own-1",
                                output_dir=raw_dir,
                                meta={},
                            )
                        )
                self.assertEqual((g_err.exception.code, g_err.exception.state), ("MEDIA_UNAVAILABLE", "unknown"))
        self.assertTrue(valid_wav.is_file(), "拒绝越界文件时绝不能删除外部文件")

    def test_open_music_session_url_reuses_clean_tab_in_place_protects_drafts_and_blocks_wrong_origin(self) -> None:
        # 1) 跨会话重复查询：优先复用当前前台干净的官方音乐聊天标签原地定位目标 session，反复查询绝不调 browser_bin 增开新标签！
        title_a = "Frame 1111222233334444"
        prompt_a = ui._build_music_side_chat_prompt("Morning acoustic guitar", title=title_a, parameters={"format": "mp3", "instrumental": True})
        title_b = "Frame 5555666677778888"
        prompt_b = ui._build_music_side_chat_prompt("Evening piano rain", title=title_b, parameters={"format": "mp3", "instrumental": True})

        clean_other_b = _completed_session_snap("sess-B", title_b, prompt_b, playing=False)
        clean_target_a = _completed_session_snap("sess-A", title_a, prompt_a, playing=False)

        in_place_urls: list[str] = []
        pressed_keys: list[str] = []
        atspi_cmds: list[tuple] = []

        def fake_atspi_in_place(cmd: str, *args, not_submitted: bool = True, timeout_s: float | None = None) -> dict:
            atspi_cmds.append((cmd, *args))
            if cmd == "focus_address":
                return {"ok": True, "focused": True, "bbox": [120, 48, 600, 32]}
            return {"ok": True, "matched": False}

        with (
            mock.patch.object(ui, "detect_browser", side_effect=AssertionError("must NEVER spawn new browser_bin tab")),
            mock.patch.object(ui.subprocess, "run", side_effect=AssertionError("must NEVER invoke subprocess browser_bin")),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_atspi_in_place),
            mock.patch.object(self.driver, "_paste_text", side_effect=lambda u, **kw: in_place_urls.append(u)),
            mock.patch.object(self.driver, "_press_key", side_effect=lambda k, **kw: pressed_keys.append(k)),
            mock.patch.object(self.driver, "_snapshot", side_effect=[clean_target_a, clean_other_b, clean_target_a]),
            mock.patch.object(ui.time, "sleep"),
        ):
            # 反复跨会话查询 3 次：每次都在同一干净标签内原地地址栏定位，0 次 browser_bin 新开标签
            r1 = self.driver._open_music_session_url(clean_other_b, session_id="sess-A", not_submitted=False)
            r2 = self.driver._open_music_session_url(clean_target_a, session_id="sess-B", not_submitted=False)
            r3 = self.driver._open_music_session_url(clean_other_b, session_id="sess-A", not_submitted=False)

        self.assertEqual(ui._music_session_id(r1), "sess-A")
        self.assertEqual(ui._music_session_id(r2), "sess-B")
        self.assertEqual(ui._music_session_id(r3), "sess-A")
        self.assertEqual(
            in_place_urls,
            [
                "https://www.flowmusic.app/session/sess-A?side=1",
                "https://www.flowmusic.app/session/sess-B?side=1",
                "https://www.flowmusic.app/session/sess-A?side=1",
            ],
        )
        self.assertEqual(pressed_keys, ["Return", "Return", "Return"])

        # 2) 前台在非音乐标签（如 Flow 视频页）：精准切回已有 flow_music 标签；若已是目标会话则零导航，若是另一干净会话则原地定位，零新标签
        video_snap = {
            "address_url": "flow.google.com/project/p-vid-1",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Flow"],
            "controls": [],
            "cards": [],
        }
        with (
            mock.patch.object(ui, "detect_browser", side_effect=AssertionError("must NEVER spawn new tab")),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "matched": True, "do_action": True, "bbox": [10, 10, 120, 28]}),
            mock.patch.object(self.driver, "_paste_text", side_effect=AssertionError("already on target session, no paste needed")),
            mock.patch.object(self.driver, "_snapshot", return_value=clean_target_a),
            mock.patch.object(ui.time, "sleep"),
        ):
            r_existing = self.driver._open_music_session_url(video_snap, session_id="sess-A", not_submitted=False)
        self.assertEqual(ui._music_session_id(r_existing), "sess-A")

        # 已有音乐标签不存在时也不新开标签，安全返回原快照
        with (
            mock.patch.object(ui, "detect_browser", side_effect=AssertionError("must NEVER spawn new tab")),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "matched": False}),
            mock.patch.object(self.driver, "_paste_text", side_effect=AssertionError("must not paste on video tab")),
        ):
            r_no_tab = self.driver._open_music_session_url(video_snap, session_id="sess-A", not_submitted=False)
        self.assertIs(r_no_tab, video_snap)

        # 3) 保护用户草稿/附件/生成中状态：前台有草稿、附件、弹出菜单或生成中 -> 不导航、不覆盖、不新开标签，安全等待（返回 unknown）
        dirty_cases = [
            ("text_draft", _old_session_with_draft_snap("sess-B")),
            (
                "has_draft_flag",
                {
                    **clean_other_b,
                    "controls": [
                        (
                            {**c, "has_draft": True}
                            if c.get("role") == "entry" and c.get("name") == "Chat message"
                            else c
                        )
                        for c in clean_other_b["controls"]
                    ],
                },
            ),
            (
                "audio_attachment",
                {
                    **clean_other_b,
                    "controls": [*clean_other_b["controls"], _ctrl("button", "Remove audio", index=45)],
                },
            ),
            (
                "in_progress_generation",
                {
                    **clean_other_b,
                    "controls": [*clean_other_b["controls"], _ctrl("button", "Stop generating", index=46)],
                },
            ),
            (
                "open_popup_menu",
                {
                    **clean_other_b,
                    "controls": [*clean_other_b["controls"], _ctrl("menu item", "Download", index=90)],
                },
            ),
        ]
        self.driver._save_attempt_meta(
            "cross-draft-guard",
            {
                "attempt_id": "cross-draft-guard",
                "channel": "flow_music",
                "model_id": "flow-lyria",
                "music_mode": "side_chat",
                "music_title": title_a,
                "music_chat_prompt": prompt_a,
                "music_session_id": "sess-A",
                "music_page": "flowmusic.app/session/sess-A",
                "requested_format": "mp3",
                "submitted": True,
                "staged_media_path": None,
                "task_id": "music-chat-sess-A",
            },
        )
        q_cross = UiQueryRequest(
            attempt_id="cross-draft-guard",
            channel="flow_music",
            unit="flow_music_credits",
            model_id="flow-lyria",
            parameters={"format": "mp3"},
            task_id="music-chat-sess-A",
            output_dir=self.driver._media_root / "cross-draft-guard" / "raw",
            meta={},
        )
        for label, dirty_snap in dirty_cases:
            with (
                self.subTest(dirty=label),
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=dirty_snap),
                mock.patch.object(ui, "detect_browser", side_effect=AssertionError("must NEVER spawn new tab")),
                mock.patch.object(self.driver, "_run_atspi", side_effect=AssertionError("must NOT focus address or switch tab")),
                mock.patch.object(self.driver, "_paste_text", side_effect=AssertionError("must NOT overwrite draft")),
                mock.patch.object(self.driver, "_click_control", side_effect=AssertionError("must NOT click")),
            ):
                r_dirty = self.driver.query(q_cross)
            self.assertEqual(r_dirty.state, "unknown")

        # 4) 错误来源（http / 伪造域名 / 非常规端口）即使携带同曲名和同摘要也绝不点击、绝不认领，返回 unknown
        for bad_origin_url in (
            "http://flowmusic.app/session/sess-A?side=1",
            "https://evil-flowmusic.app/session/sess-A?side=1",
            "https://flowmusic.app:8443/session/sess-A?side=1",
        ):
            spoofed_snap = {
                **clean_target_a,
                "address_url": bad_origin_url,
                "music_chat_digests": [
                    {"sha256": ui._music_message_sha256(prompt_a), "control_cursor": 17, "role": "static"}
                ],
                "controls": [
                    _ctrl("button", "Copy message", index=17),
                    *clean_target_a["controls"],
                ],
            }
            with (
                self.subTest(bad_origin=bad_origin_url),
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=spoofed_snap),
                mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "matched": False}),
                mock.patch.object(ui, "detect_browser", side_effect=AssertionError("must NEVER spawn new tab")),
                mock.patch.object(self.driver, "_paste_text", side_effect=AssertionError("must NOT paste on bad origin")),
                mock.patch.object(self.driver, "_click_control", side_effect=AssertionError("must NOT click bad origin")),
            ):
                r_bad = self.driver.query(q_cross)
            self.assertEqual(r_bad.state, "unknown")


if __name__ == "__main__":
    unittest.main()
