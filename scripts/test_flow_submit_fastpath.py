#!/usr/bin/env python3
"""Real-driver regression tests for pure-text Flow video submit frontstage pruning & slow-page first-binding."""

from __future__ import annotations

import contextlib
import io
import pathlib
import sys
import tempfile
import unittest
from typing import Any
from unittest import mock

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import flow_browser_ui as ui
from scripts.flow_browser_contract import UiQueryRequest, UiSubmitRequest
from scripts.test_flow_quote_frontstage import (
    PROJECT_URL,
    _FlowAtspiProjectRig,
    _InstrumentedAcc,
)

FOREIGN_PROJECT_URL = "https://flow.google.com/project/foreign-project-999"


class _FlowSubmitSlowRig(_FlowAtspiProjectRig):
    """Stateful real-shape Flow project rig with simulated slow full snapshots & post-click card dynamics."""

    def __init__(
        self,
        *,
        full_snap_s: float = 3.6,
        quote_snap_s: float = 0.15,
        bind_on_post_poll: int | None = 2,
        ambiguous_on_post_poll: int | None = None,
        post_fail_toast_on_poll: int | None = None,
        post_url_drift_on_poll: int | None = None,
        existing_prompt_card: str | None = None,
        late_conflict_after_paste: bool = False,
        old_failed_card: bool = False,
        hide_account_in_quote: bool = False,
        hide_prompt_in_quote: bool = False,
        hide_popover_in_quote: bool = False,
        hidden_auth_on_popover_full: bool = False,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.full_snap_s = full_snap_s
        self.quote_snap_s = quote_snap_s
        self.bind_on_post_poll = bind_on_post_poll
        self.ambiguous_on_post_poll = ambiguous_on_post_poll
        self.post_fail_toast_on_poll = post_fail_toast_on_poll
        self.post_url_drift_on_poll = post_url_drift_on_poll
        self.existing_prompt_card = existing_prompt_card
        self.late_conflict_after_paste = late_conflict_after_paste
        self.old_failed_card = old_failed_card
        self.hide_account_in_quote = hide_account_in_quote
        self.hide_prompt_in_quote = hide_prompt_in_quote
        self.hide_popover_in_quote = hide_popover_in_quote
        self.hidden_auth_on_popover_full = hidden_auth_on_popover_full

        self.clock_s = 0.0
        self.generate_clicked = False
        self.submitted_prompt = ""
        self.post_click_polls = 0
        self.pre_click_snapshot_cmds: list[tuple[str, ...]] = []
        self.post_click_snapshot_cmds: list[tuple[str, ...]] = []
        self._quote_view_active = False

    def monotonic(self) -> float:
        return self.clock_s

    def sleep(self, seconds: float) -> None:
        self.clock_s += float(seconds)

    def _build_generating_card(self, title: str, progress: str = "18%") -> _InstrumentedAcc:
        s = self.stats
        return _InstrumentedAcc(
            "section",
            title,
            text=title,
            attrs={"tag": "flow-grid-tile-container"},
            bbox=[32, 120, 240, 180],
            children=[
                _InstrumentedAcc(
                    "section",
                    children=[_InstrumentedAcc("static", progress, text=progress, bucket="in_card_descendant", stats=s)],
                    bucket="in_card_descendant",
                    stats=s,
                ),
                _InstrumentedAcc(
                    "section",
                    children=[_InstrumentedAcc("static", title, text=title, bucket="in_card_descendant", stats=s)],
                    bucket="in_card_descendant",
                    stats=s,
                ),
            ],
            bucket="card_root",
            stats=s,
        )

    def _build_old_failed_card(self) -> _InstrumentedAcc:
        s = self.stats
        title = "历史失败旧镜头"
        return _InstrumentedAcc(
            "section",
            title,
            attrs={"tag": "flow-grid-tile-container"},
            bbox=[32, 120, 240, 180],
            children=[
                _InstrumentedAcc("static", title, bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("static", "生成失败", bucket="in_card_descendant", stats=s),
                _InstrumentedAcc("static", "Generation failed", bucket="in_card_descendant", stats=s),
            ],
            bucket="card_root",
            stats=s,
        )

    def _build_desktop(self, *, hide_price: bool = False) -> _InstrumentedAcc:
        saved_extra = list(self.extra_non_grid_nodes)
        saved_url = self.url
        try:
            if self.hidden_auth_on_popover_full and self.popover_open and not self._quote_view_active:
                self.extra_non_grid_nodes.append({"role": "static", "name": "Sign in to continue"})
            if (
                self.generate_clicked
                and self.post_fail_toast_on_poll is not None
                and self.post_click_polls >= self.post_fail_toast_on_poll
            ):
                self.extra_non_grid_nodes.append({"role": "alert", "name": "Generation failed. Please try again later."})
            if (
                self.generate_clicked
                and self.post_url_drift_on_poll is not None
                and self.post_click_polls >= self.post_url_drift_on_poll
            ):
                self.url = FOREIGN_PROJECT_URL

            desktop = super()._build_desktop(hide_price=hide_price)
        finally:
            self.extra_non_grid_nodes = saved_extra
            self.url = saved_url

        # 定位 document web 节点以按需注入历史冲突卡、旧失败卡、生成中卡或模拟前台视图缺控件
        doc = desktop._children[0]._children[0]._children[1]

        if self._quote_view_active:
            if self.hide_account_in_quote:
                header = doc._children[0]
                header._children = [c for c in header._children if c.name != "账号详情"]
            if self.hide_popover_in_quote:
                doc._children = [c for c in doc._children if c.name != "设置弹层"]
            for sec in doc._children:
                if sec._attrs.get("tag") == "flow-base-prompt-box":
                    if self.hide_prompt_in_quote:
                        sec._children = [c for c in sec._children if c.name != "请描述视频内容"]

        grid_container = next((c for c in doc._children if c.name == "素材网格"), None)
        if grid_container is not None:
            if self.existing_prompt_card is not None and grid_container._children:
                grid_container._children[0] = self._build_generating_card(self.existing_prompt_card, progress="已完成")
            if self.late_conflict_after_paste and self.prompt_text.strip():
                grid_container._children.insert(0, self._build_generating_card(self.prompt_text.strip(), progress="10%"))
            if self.old_failed_card and len(grid_container._children) >= 2:
                grid_container._children[1] = self._build_old_failed_card()
            if self.generate_clicked:
                if (
                    self.ambiguous_on_post_poll is not None
                    and self.post_click_polls >= self.ambiguous_on_post_poll
                ):
                    grid_container._children.insert(0, self._build_generating_card(self.submitted_prompt, "12%"))
                    grid_container._children.insert(0, self._build_generating_card(self.submitted_prompt, "15%"))
                elif (
                    self.post_url_drift_on_poll is not None
                    and self.post_click_polls >= self.post_url_drift_on_poll
                ):
                    grid_container._children.insert(0, self._build_generating_card(self.submitted_prompt, "22%"))
                elif (
                    self.bind_on_post_poll is not None
                    and self.post_click_polls >= self.bind_on_post_poll
                ):
                    grid_container._children.insert(0, self._build_generating_card(self.submitted_prompt, "18%"))

        return desktop

    def run_helper(self, *args: str) -> tuple[int, dict[str, Any]]:
        is_snapshot = bool(args) and args[0] == "snapshot"
        is_quote = is_snapshot and len(args) >= 2 and args[1] == "quote"
        if is_snapshot:
            if self.generate_clicked:
                self.post_click_polls += 1
                self.post_click_snapshot_cmds.append(tuple(args))
            else:
                self.pre_click_snapshot_cmds.append(tuple(args))
            self.clock_s += self.quote_snap_s if is_quote else self.full_snap_s
        elif args and args[0] == "act":
            self.clock_s += 0.05 if "--skip-grid-tiles" in args else 0.4

        prev_gen_count = self.action_log.count("generate")
        self._quote_view_active = is_quote or ("--skip-grid-tiles" in args)
        try:
            rc, data = super().run_helper(*args)
        finally:
            self._quote_view_active = False

        if self.action_log.count("generate") > prev_gen_count:
            self.generate_clicked = True
            self.submitted_prompt = self.prompt_text
        return rc, data


class TestFlowSubmitFastpath(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self._tmp.name)
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state",
            media_root=self.root / "media",
            home_override=str(self.root),
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _make_req(self, attempt_id: str, prompt: str) -> UiSubmitRequest:
        return UiSubmitRequest(
            attempt_id=attempt_id,
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt=prompt,
            parameters={
                "durationSeconds": 15,
                "aspectRatio": "16:9",
                "resolution": "720p",
                "audioMode": "native",
                "outputCount": 1,
            },
            output_count=1,
            quote_id=f"qt-{attempt_id}",
            max_credits=45,
            unit="flow_video_credits",
            image_paths=(),
            output_dir=self.root / "media" / attempt_id / "raw",
        )

    def _wire(self, rig: _FlowSubmitSlowRig) -> contextlib.ExitStack:
        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(self.driver, "_ensure_browser_alive"))
        stack.enter_context(mock.patch.object(self.driver, "_inspect_x11_file_dialog", return_value={"found": False}))
        stack.enter_context(mock.patch.object(self.driver, "_run_atspi", side_effect=rig.run_atspi_for_driver))
        stack.enter_context(mock.patch.object(self.driver, "_press_escape", side_effect=rig.press_escape))
        stack.enter_context(mock.patch.object(self.driver, "_click_bbox", side_effect=rig.click_bbox))
        stack.enter_context(mock.patch.object(self.driver, "_paste_text", side_effect=rig.paste_text))
        stack.enter_context(mock.patch.object(ui.time, "monotonic", side_effect=rig.monotonic))
        stack.enter_context(mock.patch.object(ui.time, "sleep", side_effect=rig.sleep))
        return stack

    def test_slow_50card_pure_text_submit_prunes_early_scans_and_binds_on_second_poll(self) -> None:
        secret_prompt = "Secret alley neon rain reflection slow push shot alpha-9182"
        rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=False,
            bind_on_post_poll=2,
        )
        req = self._make_req("att-slow-50card-bind", secret_prompt)
        stderr_buf = io.StringIO()
        with self._wire(rig), contextlib.redirect_stderr(stderr_buf):
            res = self.driver.submit(req)

        expected_id = ui._video_tile_id(secret_prompt)
        self.assertEqual(res.state, "submitted")
        self.assertIs(res.not_submitted, False)
        self.assertEqual(res.task_id, expected_id)
        self.assertEqual(res.flow_video_stage, "generating_bound")
        self.assertEqual(res.credits_quoted, 45)
        self.assertEqual(res.observed_balance_before, 25050)
        self.assertEqual(rig.action_log.count("generate"), 1)
        self.assertEqual(rig.card_button_clicks, [])

        # 首次进项目完整旧卡冲突检查（全量 #1）+ 早期设参轻量前台扫描 + 填词后点击前全量基线（全量 #2，明显少于原 7 次）+ 点击后 2 次完整扫描
        pre_quote_snaps = [c for c in rig.pre_click_snapshot_cmds if c == ("snapshot", "quote")]
        pre_full_snaps = [c for c in rig.pre_click_snapshot_cmds if c == ("snapshot",)]
        self.assertGreaterEqual(len(pre_quote_snaps), 1)
        self.assertEqual(len(pre_full_snaps), 2)
        self.assertEqual(rig.pre_click_snapshot_cmds[0], ("snapshot",))
        self.assertEqual(rig.pre_click_snapshot_cmds[-1], ("snapshot",))
        self.assertEqual(rig.post_click_snapshot_cmds, [("snapshot",), ("snapshot",)])

        saved_meta = self.driver._load_attempt_meta("att-slow-50card-bind")
        self.assertIsNotNone(saved_meta)
        assert saved_meta is not None
        self.assertEqual(len(saved_meta["pre_click_card_ids"]), 50)
        self.assertEqual(saved_meta["task_id"], expected_id)

        # 脱敏阶段诊断日志：无 prompt/URL/账号泄露
        diag = stderr_buf.getvalue()
        self.assertIn("stage=submit_summary", diag)
        self.assertIn("channel=flow_video", diag)
        self.assertIn("fast_path=1", diag)
        self.assertIn("post_bind_polls=2", diag)
        self.assertIn("post_bind_extra_polls=1", diag)
        self.assertIn("bound=1", diag)
        self.assertIn("flow_stage=generating_bound", diag)
        self.assertNotIn(secret_prompt, diag)
        self.assertNotIn("alpha-9182", diag)
        self.assertNotIn("flow.google.com", diag)
        self.assertNotIn("25,050", diag)

        # 首扫即现新卡快路径同样有效（0 次追加慢扫，首扫即绑 generating_bound）
        fast_prompt = "Harbor lantern first poll immediate bind shot"
        fast_rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            bind_on_post_poll=1,
        )
        stderr_fast = io.StringIO()
        with self._wire(fast_rig), contextlib.redirect_stderr(stderr_fast):
            fast_res = self.driver.submit(self._make_req("att-slow-first-poll-bind", fast_prompt))
        self.assertEqual((fast_res.state, fast_res.task_id, fast_res.flow_video_stage), ("submitted", ui._video_tile_id(fast_prompt), "generating_bound"))
        self.assertEqual(fast_rig.post_click_snapshot_cmds, [("snapshot",)])
        self.assertIn("post_bind_polls=1", stderr_fast.getvalue())
        self.assertIn("post_bind_extra_polls=0", stderr_fast.getvalue())

    def test_slow_50card_submit_never_exceeds_one_bounded_extra_poll_or_resubmits(self) -> None:
        rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            bind_on_post_poll=None,
        )
        req = self._make_req("att-slow-nobind", "Calm harbor fog sunrise steady wide shot")
        stderr_buf = io.StringIO()
        with self._wire(rig), contextlib.redirect_stderr(stderr_buf):
            res = self.driver.submit(req)

        self.assertEqual((res.state, res.task_id, res.flow_video_stage, res.not_submitted), ("submitted", None, None, False))
        self.assertEqual(rig.action_log.count("generate"), 1)
        self.assertEqual(rig.post_click_snapshot_cmds, [("snapshot",), ("snapshot",)])
        self.assertIn("post_bind_polls=2", stderr_buf.getvalue())
        self.assertIn("post_bind_extra_polls=1", stderr_buf.getvalue())

    def test_fast_snapshot_with_slow_sleep_jitter_does_not_trigger_extra_poll(self) -> None:
        # 仅 sleep/进程调度耗时超过 3s、而 _snapshot 本身仅 0.2s -> 不得误触发慢快照追加观测
        rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=0.2,
            quote_snap_s=0.1,
            balance_inline=True,
            bind_on_post_poll=2,
        )
        orig_sleep = rig.sleep

        def _jitter_sleep(seconds: float) -> None:
            orig_sleep(3.2 if rig.generate_clicked else seconds)

        rig.sleep = _jitter_sleep  # type: ignore[method-assign]
        stderr_buf = io.StringIO()
        with self._wire(rig), contextlib.redirect_stderr(stderr_buf):
            res = self.driver.submit(self._make_req("att-sleep-jitter", "Fast snapshot after slow scheduler wake"))
        self.assertEqual((res.state, res.task_id, res.not_submitted), ("submitted", None, False))
        self.assertEqual(rig.post_click_snapshot_cmds, [("snapshot",)])
        self.assertIn("post_bind_polls=1", stderr_buf.getvalue())
        self.assertIn("post_bind_extra_polls=0", stderr_buf.getvalue())

    def test_existing_and_late_conflict_never_blind_clear_or_swallow_errors(self) -> None:
        # 1) 首次进入项目即存在同名旧卡 -> 首扫全量立刻报 CONFLICT，0 次开设置、0 次聚焦、0 次粘贴、0 次点击生成
        dup_prompt = "Duplicate neon dusk rooftop shot already on grid"
        fresh_prompt = "Brand new rooftop shot after early conflict"
        rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            existing_prompt_card=dup_prompt,
            bind_on_post_poll=2,
        )
        pasted: list[str] = []

        def _track_paste(text: str, *, not_submitted: bool = True) -> None:
            pasted.append(text)
            rig.paste_text(text, not_submitted=not_submitted)

        with self._wire(rig), mock.patch.object(self.driver, "_paste_text", side_effect=_track_paste):
            with self.assertRaises(ui.UiDriverError) as err:
                self.driver.submit(self._make_req("att-dup-conflict", dup_prompt))
        self.assertEqual((err.exception.code, err.exception.not_submitted), ("CONFLICT", True))
        self.assertEqual(rig.action_log, [], "首检同名冲突必须不点设置、不聚焦、不点生成")
        self.assertEqual(pasted, [], "首检同名冲突绝不粘贴草稿")
        self.assertEqual(rig.pre_click_snapshot_cmds, [("snapshot",)])
        self.assertIsNone(self.driver._load_attempt_meta("att-dup-conflict"))
        self.assertEqual(rig.prompt_text, "")

        # 紧接着提交另一条不同提示词，因前次未污染输入框，可直接正常通过并绑定
        with self._wire(rig):
            ok_res = self.driver.submit(self._make_req("att-fresh-after-conflict", fresh_prompt))
        self.assertEqual(ok_res.state, "submitted")
        self.assertEqual(ok_res.task_id, ui._video_tile_id(fresh_prompt))
        self.assertEqual(ok_res.flow_video_stage, "generating_bound")
        self.assertEqual(rig.action_log.count("generate"), 1)

        # 2) 刚填完提示词后页面新出现同名冲突卡（即使焦点已离开提示框）-> 按原 CONFLICT 返回，绝不盲调 _paste_text("") 或吞错
        late_prompt = "Late concurrent conflicting shot right after paste"
        late_rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            late_conflict_after_paste=True,
        )
        late_pastes: list[str] = []

        def _guard_no_empty_paste(text: str, *, not_submitted: bool = True) -> None:
            late_pastes.append(text)
            if text == "":
                raise AssertionError("CONFLICT 后禁止盲调 _paste_text('') 以免误删失焦控件内容")
            late_rig.paste_text(text, not_submitted=not_submitted)

        with self._wire(late_rig), mock.patch.object(self.driver, "_paste_text", side_effect=_guard_no_empty_paste):
            with self.assertRaises(ui.UiDriverError) as late_err:
                self.driver.submit(self._make_req("att-late-conflict", late_prompt))
        self.assertEqual((late_err.exception.code, late_err.exception.not_submitted), ("CONFLICT", True))
        self.assertEqual(late_pastes, [late_prompt], "仅允许最初填词一次，冲突后不得执行盲清空")
        self.assertEqual(late_rig.action_log.count("generate"), 0)
        self.assertIsNone(self.driver._load_attempt_meta("att-late-conflict"))

    def test_old_failure_card_does_not_false_fail_while_new_toast_stops_immediately(self) -> None:
        # 1) 点击前已存在的旧失败卡不得误判本单失败；第 2 次慢扫描仍能正常绑定新生成卡
        old_fail_rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            old_failed_card=True,
            bind_on_post_poll=2,
        )
        prompt_ok = "Quiet snow courtyard dusk slow dolly shot"
        with self._wire(old_fail_rig):
            res_ok = self.driver.submit(self._make_req("att-old-fail-ignored", prompt_ok))
        self.assertEqual((res_ok.state, res_ok.task_id, res_ok.flow_video_stage), ("submitted", ui._video_tile_id(prompt_ok), "generating_bound"))
        self.assertEqual(old_fail_rig.action_log.count("generate"), 1)

        # 2) 点击后首扫即出现新页面失败告警 -> 立即返回 failed，0 次追加慢扫，0 次重发
        toast_rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            post_fail_toast_on_poll=1,
            bind_on_post_poll=None,
        )
        stderr_buf = io.StringIO()
        with self._wire(toast_rig), contextlib.redirect_stderr(stderr_buf):
            res_fail = self.driver.submit(self._make_req("att-new-fail-toast", "Stormy ocean pier twilight drone shot"))
        self.assertEqual((res_fail.state, res_fail.not_submitted), ("failed", False))
        self.assertEqual(toast_rig.action_log.count("generate"), 1)
        self.assertEqual(toast_rig.post_click_snapshot_cmds, [("snapshot",)])
        self.assertIn("post_bind_polls=1", stderr_buf.getvalue())
        self.assertIn("post_bind_extra_polls=0", stderr_buf.getvalue())

    def test_ambiguous_new_cards_and_foreign_project_drift_stop_without_extra_poll_or_resubmit(self) -> None:
        # 1) 首扫即出现多张同前缀新卡歧义 -> 不绑定、不追加观测、不重发
        ambig_rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            ambiguous_on_post_poll=1,
            bind_on_post_poll=None,
        )
        stderr_ambig = io.StringIO()
        with self._wire(ambig_rig), contextlib.redirect_stderr(stderr_ambig):
            res_ambig = self.driver.submit(self._make_req("att-ambig-cards", "Ambiguous double card prompt shot"))
        self.assertEqual((res_ambig.state, res_ambig.task_id, res_ambig.flow_video_stage, res_ambig.not_submitted), ("submitted", None, None, False))
        self.assertEqual(ambig_rig.action_log.count("generate"), 1)
        self.assertEqual(ambig_rig.post_click_snapshot_cmds, [("snapshot",)])
        self.assertIn("post_bind_extra_polls=0", stderr_ambig.getvalue())

        # 2) 首扫跳到异项目 URL（即使异项目有同名卡）-> 不跨项目绑定、不追加观测、不重发
        drift_rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            post_url_drift_on_poll=1,
            bind_on_post_poll=None,
        )
        stderr_drift = io.StringIO()
        with self._wire(drift_rig), contextlib.redirect_stderr(stderr_drift):
            res_drift = self.driver.submit(self._make_req("att-foreign-project", "Foreign project drift prompt shot"))
        self.assertEqual((res_drift.state, res_drift.task_id, res_drift.flow_video_stage, res_drift.not_submitted), ("submitted", None, None, False))
        self.assertEqual(drift_rig.action_log.count("generate"), 1)
        self.assertEqual(drift_rig.post_click_snapshot_cmds, [("snapshot",)])
        self.assertIn("post_bind_extra_polls=0", stderr_drift.getvalue())

    def test_unclear_frontstage_controls_fall_back_readonly_to_full(self) -> None:
        fallback_cases = (
            ("missing_quote_price", {"hide_price_in_quote": True, "balance_inline": True}, "reason=quote_unavailable"),
            ("missing_account_button", {"hide_account_in_quote": True, "balance_inline": False}, "reason=missing_account_button"),
            ("missing_prompt_entry", {"hide_prompt_in_quote": True, "balance_inline": True}, "reason=missing_prompt_entry"),
        )
        for idx, (label, rig_kwargs, expected_reason) in enumerate(fallback_cases):
            rig = _FlowSubmitSlowRig(card_count=50, full_snap_s=3.6, quote_snap_s=0.15, bind_on_post_poll=2, **rig_kwargs)
            prompt = f"Fallback verification shot {idx} with lantern glow"
            stderr_buf = io.StringIO()
            with self.subTest(fallback=label):
                with self._wire(rig), contextlib.redirect_stderr(stderr_buf):
                    res = self.driver.submit(self._make_req(f"att-fb-{idx}", prompt))
                self.assertEqual((res.state, res.task_id, res.flow_video_stage), ("submitted", ui._video_tile_id(prompt), "generating_bound"))
                self.assertEqual(rig.action_log.count("generate"), 1)
                self.assertIn(f"stage=quote_full_fallback {expected_reason}", stderr_buf.getvalue())
                self.assertIn("fallbacks=1", stderr_buf.getvalue())

        # 设参剪枝期点击触发器后轻量快照未见设置弹层且全量快照藏有登录门禁 -> 自动只读回全量并拦 AUTH_REQUIRED
        auth_rig = _FlowSubmitSlowRig(
            card_count=50,
            full_snap_s=3.6,
            quote_snap_s=0.15,
            balance_inline=True,
            hide_popover_in_quote=True,
            hidden_auth_on_popover_full=True,
        )
        stderr_auth = io.StringIO()
        with self._wire(auth_rig), contextlib.redirect_stderr(stderr_auth):
            with self.assertRaises(ui.UiDriverError) as auth_err:
                self.driver.submit(self._make_req("att-fb-auth", "Auth hidden behind missing popover"))
        self.assertEqual((auth_err.exception.code, auth_err.exception.not_submitted), ("AUTH_REQUIRED", True))
        self.assertEqual(auth_rig.action_log.count("generate"), 0)
        self.assertIn("stage=quote_full_fallback reason=missing_settings_popover", stderr_auth.getvalue())

    def test_query_remains_full_scan_after_fastpath_submit(self) -> None:
        prompt = "Mountain lake sunrise reflection calm water"
        rig = _FlowSubmitSlowRig(card_count=50, full_snap_s=3.6, quote_snap_s=0.15, balance_inline=True, bind_on_post_poll=2)
        req = self._make_req("att-fast-then-query", prompt)
        with self._wire(rig):
            sub_res = self.driver.submit(req)
        self.assertEqual(sub_res.task_id, ui._video_tile_id(prompt))

        rig.atspi_invocations.clear()
        with self._wire(rig):
            qry_res = self.driver.query(
                UiQueryRequest(
                    attempt_id=req.attempt_id,
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters=req.parameters,
                    task_id=sub_res.task_id,
                    prompt=req.prompt,
                    output_dir=req.output_dir,
                    meta={},
                )
            )
        self.assertIs(qry_res.not_submitted, False)
        self.assertTrue(all(inv == ("snapshot",) for inv in rig.atspi_invocations if inv[0] == "snapshot"))

    def test_non_pure_text_video_submit_never_uses_frontstage_quote_snapshot(self) -> None:
        img = self.root / "ref.png"
        img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
        img_sha = ui.sha256_file(img)
        rig = _FlowSubmitSlowRig(card_count=10, full_snap_s=3.6, quote_snap_s=0.15, balance_inline=True)
        req = UiSubmitRequest(
            attempt_id="att-img-full-only",
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Reference image shot must stay full scan",
            parameters={
                "durationSeconds": 15,
                "aspectRatio": "16:9",
                "resolution": "720p",
                "audioMode": "native",
                "outputCount": 1,
                "imageInputs": [{"role": "reference", "sha256": img_sha}],
            },
            output_count=1,
            quote_id="qt-img-1",
            max_credits=45,
            unit="flow_video_credits",
            image_paths=(("reference", img),),
            output_dir=self.root / "media" / "att-img-full-only" / "raw",
        )
        stderr_buf = io.StringIO()
        with self._wire(rig), contextlib.redirect_stderr(stderr_buf):
            # 缺图片上传入口时正常拒单，但全程快照必须保持全量而非 quote 前台剪枝
            with self.assertRaises(ui.UiDriverError):
                self.driver.submit(req)
        snaps = [inv for inv in rig.atspi_invocations if inv[0] == "snapshot"]
        self.assertTrue(snaps)
        self.assertTrue(all(inv == ("snapshot",) for inv in snaps))
        self.assertIn("fast_path=0", stderr_buf.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
