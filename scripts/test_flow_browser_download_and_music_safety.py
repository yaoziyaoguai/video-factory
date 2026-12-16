#!/usr/bin/env python3
"""Focused regressions for Flow video download safety, audit persistence, and Flow Music Side chat guard."""

from __future__ import annotations

import hashlib
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

from scripts import flow_browser_api as api
from scripts import flow_browser_ui as ui
from scripts.flow_browser_contract import (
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
) -> dict:
    return {
        "index": index,
        "role": "menu item",
        "name": name,
        "text": name if text is None else text,
        "description": description,
        "in_menu": True,
        "in_grid": False,
        "states": ["enabled", "sensitive"] if states is None else states,
        "menu_texts": [] if menu_texts is None else menu_texts,
        "menu_extra_texts": [] if menu_extra_texts is None else menu_extra_texts,
    }


def _write_mp4(path: pathlib.Path, duration_s: int, height: int = 720) -> None:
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
                f"color=c=blue:s={width}x{height}:r=24:d={duration_s}",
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


class FlowDownloadAndMusicSafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
        )

    def test_video_download_option_policy_free_unknown_and_paid_matrix(self) -> None:
        orig = _menu_item("720p 原始尺寸", index=1)
        four_k = _menu_item("4K 已高清重塑 · 消耗 50 个点数", index=3)

        # 1) 未知价格 / 明确付费 / 模糊误导文案的 1080p 一律不点，回退原生 720p
        rejected_hd_cases = [
            _menu_item("1080p 已高清重塑", index=2),
            _menu_item("1080p Upscaled", index=2),
            _menu_item("1080p 已高清重塑", index=2, text="\ufffc", menu_texts=["1080p", "已高清重塑"]),
            _menu_item("1080p 已高清重塑 · 消耗 5 个点数", index=2),
            _menu_item("1080p 已高清重塑", index=2, description="5 credits"),
            _menu_item("1080p 已高清重塑", index=2, description="0.5 点"),
            _menu_item("1080p 已高清重塑", index=2, description="免费试用"),
            _menu_item("1080p Upscaled", index=2, description="Included in Pro"),
            _menu_item("1080p 已高清重塑", index=2, menu_texts=["1080p", "已高清重塑", "免费", "Costs 5 credits"]),
            # menu_extra_texts 仅作负向否决，绝不能替复核子树作证免费
            _menu_item("1080p 已高清重塑", index=2, text="\ufffc", menu_texts=["1080p", "已高清重塑"], menu_extra_texts=["0 点"]),
            # 禁用态无价 1080p 也不触发 pending_hd 轮询
            _menu_item("1080p 已高清重塑", index=2, states=["showing"]),
        ]
        for hd in rejected_hd_cases:
            with self.subTest(rejected_hd=hd):
                choice, pending_hd = ui._video_download_options([orig, hd, four_k])
                self.assertIsNotNone(choice)
                self.assertEqual(choice["name"], "720p 原始尺寸")
                self.assertEqual(choice["download_option"], "720p_original")
                self.assertFalse(pending_hd)

        # 2) 仅存在无价 1080p（无合法 720p）时必须拒绝点击
        self.assertEqual(ui._video_download_options([_menu_item("1080p 已高清重塑", index=2), four_k]), (None, False))

        # 3) 明确 0 点 / 免费 / 已含可直接下载的 1080p 优先放行并准确分类
        accepted_hd_cases = [
            (_menu_item("1080p 已高清重塑 · 0 点", index=2), "1080p_zero_credits"),
            (_menu_item("1080p Upscaled · 0 credits", index=2), "1080p_zero_credits"),
            (_menu_item("1080p 已高清重塑", index=2, description="消耗 0 个点数"), "1080p_zero_credits"),
            (_menu_item("1080p 已高清重塑", index=2, text="\ufffc", menu_texts=["1080p", "已高清重塑", "0 点"]), "1080p_zero_credits"),
            (_menu_item("1080p 已高清重塑 (免费)", index=2), "1080p_free"),
            (_menu_item("1080p Upscaled", index=2, description="Free"), "1080p_free"),
            (_menu_item("1080p 已高清重塑", index=2, description="已包含"), "1080p_included"),
            (_menu_item("1080p 已高清重塑（可直接下载）", index=2), "1080p_included"),
            (_menu_item("1080p Upscaled", index=2, text="\ufffc", menu_texts=["1080p", "Upscaled", "Already included"]), "1080p_included"),
        ]
        for hd, expected_code in accepted_hd_cases:
            with self.subTest(accepted_hd=hd["name"], desc=hd["description"]):
                choice, pending_hd = ui._video_download_options([orig, hd, four_k])
                self.assertIsNotNone(choice)
                self.assertEqual(choice["name"], hd["name"])
                self.assertEqual(choice["download_option"], expected_code)
                self.assertFalse(pending_hd)

    def test_video_download_records_option_pre_click_balance_and_blocks_refetch_reclick(self) -> None:
        prompt = "Morning coffee steam drifting over ceramic cup"
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        project = "https://flow.google.com/project/coffee"
        editor = "flow.google.com/project/coffee/edit/asset1"
        title = "Morning coffee clip"
        tile_id = "tile-" + hashlib.sha256(title.encode()).hexdigest()[:16] + "-1"

        def btn(label: str, index: int, role: str = "button") -> dict:
            return {"index": index, "role": role, "name": label, "text": label, "description": "", "states": ["enabled", "sensitive"]}

        card = {"name": title, "is_grid_tile": True, "card_id": tile_id, "video_thumbnail": True, "bbox": [40, 60, 300, 180]}
        acct_btn = btn("账号详情", 1)
        close_acct = btn("关闭账号面板", 2)
        grid = {"address_url": project, "has_document": True, "doc_busy": False, "texts": ["Flow"], "controls": [acct_btn], "cards": [card]}
        acct_before_dl = {**grid, "texts": ["账号详情", "9,940 个 Google Flow 点数"], "controls": [close_acct]}
        acct_after_dl = {**grid, "texts": ["账号详情", "9,935 个 Google Flow 点数"], "controls": [close_acct]}
        title_entry = {"index": 3, "role": "entry", "name": "可编辑文本", "text": title, "states": ["enabled", "editable"]}
        dl_btn = btn("下载媒体内容", 4)
        back_btn = btn("返回按钮，用于前往上一页", 5)
        detail = {
            "address_url": f"https://{editor}",
            "has_document": True,
            "doc_busy": False,
            "texts": [],
            "history_texts": [prompt],
            "video_duration_seconds": 15,
            "controls": [title_entry, dl_btn, back_btn],
            "cards": [],
        }
        orig_item = _menu_item("720p 原始尺寸", index=6)
        unpriced_hd = _menu_item("1080p 已高清重塑", index=7)
        menu = {**detail, "controls": [title_entry, back_btn, orig_item, unpriced_hd]}

        meta = {
            "attempt_id": "coffee-1",
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "submitted": True,
            "project_id": "coffee",
            "duration_seconds": 15,
            "task_id": bound,
            "expected_tile_id": bound,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
            "credits_quoted": 60,
            "observed_balance_before": 10000,
        }
        self.driver._save_attempt_meta("coffee-1", dict(meta))
        req = UiQueryRequest(
            attempt_id="coffee-1",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15},
            task_id=bound,
            output_dir=self.driver._media_root / "coffee-1" / "raw",
            meta={},
            prompt=prompt,
        )

        clicked: list[str] = []

        def fake_click(ctrl: dict, *, not_submitted: bool) -> None:
            clicked.append(str(ctrl["name"]))
            if ctrl["name"] == "720p 原始尺寸":
                _write_mp4(self.driver._browser_downloads_dir / "coffee.mp4", 15, height=720)

        snaps = iter([acct_before_dl, grid, detail, menu, detail, grid, grid, acct_after_dl, grid])
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=grid),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted, timeout_s=None: next(snaps)),
            mock.patch.object(self.driver, "_move_mouse"),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_click),
            mock.patch.object(ui.time, "sleep"),
        ):
            res = self.driver.query(req)

        # 绝不点击无价 1080p，记录点击前/后余额，不猜测 credits_spent，保持实测 720p 尺寸
        self.assertEqual(res.state, "succeeded")
        self.assertNotIn("1080p 已高清重塑", clicked)
        self.assertIn("720p 原始尺寸", clicked)
        self.assertEqual(res.download_option, "720p_original")
        self.assertEqual(res.observed_balance_before, 10000)
        self.assertEqual(res.download_balance_before, 9940)
        self.assertEqual(res.observed_balance_after, 9935)
        self.assertIsNone(res.credits_spent)

        saved = self.driver._load_attempt_meta("coffee-1")
        self.assertEqual(saved["download_option"]["code"], "720p_original")
        self.assertEqual(saved["download_option"]["name"], "720p 原始尺寸")
        self.assertEqual(saved["download_balance_before"], 9940)
        self.assertEqual(saved["observed_balance_after"], 9935)
        if shutil.which("ffprobe"):
            self.assertEqual(saved["download_facts"], {"width": 1280, "height": 720, "duration_ms": 15000})

        # 1) 正常 refetch：直接返回缓存成品与审计字段，零浏览器点击
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("should not touch browser")),
            mock.patch.object(self.driver, "_click_control") as click_again,
        ):
            replay = self.driver.query(req)
        self.assertEqual((replay.state, replay.download_option, replay.download_balance_before), ("succeeded", "720p_original", 9940))
        click_again.assert_not_called()

        # 2) staged 文件缺失时的 refetch（即便浏览器仍在详情页）：必须拒绝二次点击下载
        pathlib.Path(saved["staged_media_path"]).unlink()
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=detail),
            mock.patch.object(self.driver, "_click_control") as click_missing,
        ):
            with self.assertRaises(UiDriverError) as err:
                self.driver.query(req)
        self.assertEqual((err.exception.code, err.exception.not_submitted), ("MEDIA_UNAVAILABLE", False))
        click_missing.assert_not_called()

    def test_video_download_unknown_pre_click_balance_stays_none_and_unpriced_only_refuses_click(self) -> None:
        prompt = "Quiet harbor dawn"
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        editor = "flow.google.com/project/harbor/edit/asset2"
        meta = {
            "attempt_id": "harbor-1",
            "channel": "flow_video",
            "model_id": "omni-flash-1.2",
            "submitted": True,
            "project_id": "harbor",
            "verified_asset_id": "asset2",
            "verified_tile_id": "tile-harbor-1",
            "duration_seconds": 15,
            "task_id": bound,
            "expected_tile_id": bound,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
            "credits_quoted": 60,
            "observed_balance_before": 10000,
        }
        self.driver._save_attempt_meta("harbor-1", dict(meta))
        req = UiQueryRequest(
            attempt_id="harbor-1",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={"durationSeconds": 15},
            task_id=bound,
            output_dir=self.driver._media_root / "harbor-1" / "raw",
            meta={},
            prompt=prompt,
        )
        # 1) 菜单仅有无价 1080p 时必须零点击返回 unknown，不写 pending 标记
        only_unpriced = {
            "address_url": f"https://{editor}",
            "has_document": True,
            "doc_busy": False,
            "texts": [],
            "history_texts": [prompt],
            "video_duration_seconds": 15,
            "controls": [_menu_item("1080p 已高清重塑", index=2)],
            "cards": [],
        }
        with mock.patch.object(self.driver, "_navigate_to_channel", return_value=only_unpriced), mock.patch.object(
            self.driver, "_click_control"
        ) as click:
            res_unknown = self.driver.query(req)
        self.assertEqual(res_unknown.state, "unknown")
        click.assert_not_called()
        self.assertFalse(self.driver._pending_video_path.exists())

        # 2) 无可取得余额时下载原生 720p：download_balance_before 保持 None（不拿 observed_balance_before 顶替）
        with_orig = {**only_unpriced, "controls": [_menu_item("720p 原始尺寸", index=1), _menu_item("1080p 已高清重塑", index=2)]}

        def dl_720(ctrl: dict, *, not_submitted: bool) -> None:
            self.assertEqual(ctrl["name"], "720p 原始尺寸")
            _write_mp4(self.driver._browser_downloads_dir / "harbor.mp4", 15, height=720)

        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=with_orig),
            mock.patch.object(self.driver, "_snapshot", return_value={**only_unpriced, "controls": []}),
            mock.patch.object(self.driver, "_click_control", side_effect=dl_720),
        ):
            res_ok = self.driver.query(req)
        self.assertEqual(res_ok.state, "succeeded")
        self.assertEqual(res_ok.download_option, "720p_original")
        self.assertEqual(res_ok.observed_balance_before, 10000)
        self.assertIsNone(res_ok.download_balance_before)
        self.assertIsNone(res_ok.observed_balance_after)
        self.assertIsNone(res_ok.credits_spent)

    def test_flow_browser_api_service_passthrough_and_validation(self) -> None:
        ledger = TaskLedger(self.root / "api" / "tasks.db")
        media_root = self.root / "api" / "media"

        class StubDriver:
            def __init__(self, result: UiTaskResult) -> None:
                self._result = result

            def quote(self, req: UiQuoteRequest) -> UiQuoteResult:
                return UiQuoteResult(
                    channel=req.channel,
                    credits=60 if req.channel == "flow_video" else 5,
                    unit="flow_video_credits" if req.channel == "flow_video" else "flow_music_credits",
                    output_count=1,
                    parameters=dict(req.parameters),
                    observed_balance=1000,
                )

            def submit(self, req: UiSubmitRequest) -> UiTaskResult:
                return UiTaskResult(state="submitted", task_id="task-1", credits_quoted=60, observed_balance_before=1000, not_submitted=False)

            def query(self, req: UiQueryRequest) -> UiTaskResult:
                return self._result

            def cancel(self, req) -> UiTaskResult:
                return self._result

        raw_file = media_root / "att-1" / "raw" / "receipt_att-1.mp4"
        _write_mp4(raw_file, 15, height=720)
        driver = StubDriver(
            UiTaskResult(
                state="succeeded",
                task_id="task-1",
                credits_quoted=60,
                credits_spent=999,  # 禁止对外透传猜测扣费
                observed_balance_before=1000,
                download_balance_before=940,
                observed_balance_after=935,
                download_option="720p_original",
                media_path=raw_file,
                content_type="video/mp4",
                not_submitted=False,
            )
        )
        service = api.FlowBrowserApiService(ledger=ledger, driver=driver, media_root=media_root)
        _, q = service.handle_quote(
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "Coffee cup",
                "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none"},
                "outputCount": 1,
            }
        )
        service.handle_create_task(
            {
                "attemptId": "att-1",
                "channel": "flow_video",
                "unit": "flow_video_credits",
                "modelId": "omni-flash-1.2",
                "prompt": "Coffee cup",
                "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none"},
                "outputCount": 1,
                "quoteId": q["quoteId"],
                "maxCredits": 60,
            }
        )
        status, reply = service.handle_get_task("att-1")
        self.assertEqual(status, 200)
        self.assertEqual(reply["state"], "succeeded")
        self.assertEqual(reply["downloadOption"], "720p_original")
        self.assertEqual(reply["observedBalanceBefore"], 1000)
        self.assertEqual(reply["downloadBalanceBefore"], 940)
        self.assertEqual(reply["observedBalanceAfter"], 935)
        self.assertEqual(reply["observedBalanceDelta"], -65)
        self.assertNotIn("creditsSpent", reply)

        # 非法枚举或 music 通道的 downloadOption 必须被丢弃，绝不外泄任意字符串
        self.assertIsNone(api._normalize_download_option("1080p 已高清重塑", channel="flow_video"))
        self.assertIsNone(api._normalize_download_option("1080p_authorized_upscale", channel="flow_video"))
        self.assertIsNone(api._normalize_download_option("720p_original", channel="flow_music"))

    def test_flow_music_side_chat_and_mounted_draft_zero_misclicks_and_producer_preserved(self) -> None:
        side_chat_controls = [
            {"index": 1, "role": "button", "name": "Side chat options", "text": "", "description": "", "states": ["enabled", "sensitive"]},
            {"index": 2, "role": "button", "name": "New side chat", "text": "", "description": "", "states": ["enabled", "sensitive"]},
            {"index": 3, "role": "button", "name": "Remove style", "text": "", "description": "", "states": ["enabled", "sensitive"]},
            {"index": 4, "role": "button", "name": "Remove lyrics", "text": "", "description": "", "states": ["enabled", "sensitive"]},
            {"index": 5, "role": "button", "name": "Open style", "text": "", "description": "", "states": ["enabled", "sensitive"]},
            {"index": 6, "role": "button", "name": "Send message", "text": "Send message", "description": "", "states": ["enabled", "sensitive"]},
            {"index": 7, "role": "button", "name": "Settings menu", "text": "", "description": "", "states": ["enabled", "sensitive"]},
        ]
        # 1) _find_settings_trigger_button 绝不能把 Side chat options 当成设置按钮
        self.assertEqual(ui._find_settings_trigger_button(side_chat_controls), (None, False))

        side_chat_snap = {
            "address_url": "https://www.flowmusic.app/session/side-chat-1",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Google Flow Music", "Side chat", "Warm cafe jazz"],
            "controls": side_chat_controls,
        }
        rename_delete_open = {
            **side_chat_snap,
            "controls": [
                *side_chat_controls,
                {"index": 8, "role": "menu item", "name": "Rename", "text": "Rename", "states": ["enabled", "sensitive"]},
                {"index": 9, "role": "menu item", "name": "Delete", "text": "Delete", "states": ["enabled", "sensitive"]},
            ],
        }
        producer_with_draft = {
            "address_url": "https://www.flowmusic.app/session/prod-draft",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Google Flow Music", "Compose"],
            "controls": [
                {"index": 1, "role": "button", "name": "Chat settings", "text": "", "states": ["enabled", "sensitive"]},
                {"index": 2, "role": "button", "name": "Toggle compose panel", "text": "", "states": ["enabled", "sensitive"]},
                {"index": 3, "role": "button", "name": "Remove style", "text": "", "states": ["enabled", "sensitive"]},
                {"index": 4, "role": "entry", "name": "Sound description", "text": "", "states": ["editable", "enabled", "sensitive"]},
            ],
        }
        q_req = UiQuoteRequest(
            channel="flow_music",
            model_id="flow-lyria",
            prompt="Gentle acoustic guitar for coffee brewing",
            parameters={"format": "mp3", "instrumental": True},
            output_count=1,
        )
        s_req = UiSubmitRequest(
            attempt_id="music-side-1",
            channel="flow_music",
            model_id="flow-lyria",
            prompt="Gentle acoustic guitar for coffee brewing",
            parameters={"format": "mp3", "instrumental": True},
            output_count=1,
            quote_id="qt-1",
            max_credits=5,
            unit="flow_music_credits",
            image_paths=(),
            output_dir=self.root / "media" / "music-side-1" / "raw",
        )

        # 2) Side chat / Rename+Delete 展开态 / Producer 挂载 Remove style 草稿：quote 与 submit 全程零点击、零 Esc、零刷新、零切标签
        for label, snap in (
            ("side_chat", side_chat_snap),
            ("rename_delete_menu", rename_delete_open),
            ("producer_mounted_draft", producer_with_draft),
        ):
            with (
                self.subTest(view=label),
                mock.patch.object(self.driver, "_snapshot", return_value=snap),
                mock.patch.object(self.driver, "_run_atspi") as atspi,
                mock.patch.object(self.driver, "_click_control") as click_ctrl,
                mock.patch.object(self.driver, "_click_bbox") as click_bbox,
                mock.patch.object(self.driver, "_press_escape") as esc,
                mock.patch.object(self.driver, "_press_key") as press_key,
                mock.patch("subprocess.run") as subproc,
            ):
                with self.assertRaises(UiDriverError) as q_err:
                    self.driver.quote(q_req)
                self.assertEqual((q_err.exception.code, q_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                with self.assertRaises(UiDriverError) as s_err:
                    self.driver.submit(s_req)
                self.assertEqual((s_err.exception.code, s_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                atspi.assert_not_called()
                click_ctrl.assert_not_called()
                click_bbox.assert_not_called()
                esc.assert_not_called()
                press_key.assert_not_called()
                subproc.assert_not_called()


if __name__ == "__main__":
    unittest.main()
