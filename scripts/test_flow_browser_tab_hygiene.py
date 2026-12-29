import datetime as dt
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
from typing import Any
from unittest import mock

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent


class FakeAcc:
    def __init__(
        self,
        role: str,
        name: str = "",
        *,
        states: list[str] | None = None,
        children: list["FakeAcc"] | None = None,
        action_log: list[tuple[str, str]] | None = None,
        actions: list[str] | None = None,
    ) -> None:
        self._role = role
        self.name = name
        self.description = ""
        self._states = list(states or ["enabled", "sensitive", "showing"])
        self._children = list(children or [])
        self._action_log = action_log
        self._actions = list(actions if actions is not None else ["press", "showContextMenu"])

    def getRoleName(self) -> str:
        return self._role

    @property
    def childCount(self) -> int:
        return len(self._children)

    def getChildAtIndex(self, idx: int) -> "FakeAcc":
        return self._children[idx]

    def getState(self) -> Any:
        states = list(self._states)

        class _StateSet:
            def getStates(self) -> list[str]:
                return states

        return _StateSet()

    def queryAction(self) -> Any:
        parent = self

        class _Act:
            nActions = len(parent._actions)

            def getName(self, idx: int) -> str:
                return parent._actions[idx]

            def doAction(self, idx: int) -> bool:
                if parent._action_log is not None:
                    parent._action_log.append((parent._actions[idx], parent.name))
                return True

        return _Act()


class FlowBrowserTabHygieneTests(unittest.TestCase):
    def test_entrypoint_prunes_only_bloated_sessions_and_preserves_cookies(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            profile_dir = pathlib.Path(tmp) / "profiles" / "cloud-1"
            sessions_dir = profile_dir / "Default" / "Sessions"
            sessions_dir.mkdir(parents=True)
            cookies_file = profile_dir / "Default" / "Cookies"
            cookies_file.write_bytes(b"SQLite format 3\x00test-cookies")

            # 1) 小于阈值的正常 2 标签会话原样保留
            small_session = sessions_dir / "Session_1"
            small_session.write_bytes(b"x" * 1024)
            env = {
                **os.environ,
                "FLOW_BROWSER_SOURCE_ONLY": "1",
                "FLOW_BROWSER_MAX_SESSION_BYTES": "4096",
            }
            cmd = (
                f'. "{REPO_ROOT / "docker" / "flow-browser-entrypoint.sh"}" && '
                f'prune_bloated_chromium_sessions "{profile_dir}"'
            )
            res1 = subprocess.run(["sh", "-c", cmd], env=env, capture_output=True, text=True, check=True)
            self.assertTrue(small_session.is_file())
            self.assertTrue(cookies_file.is_file())
            self.assertEqual(res1.stdout.strip(), "")

            # 2) 超过阈值的膨胀会话仅清理 Session_*/Tabs_*，Cookies 完好无损
            big_tabs = sessions_dir / "Tabs_2"
            big_tabs.write_bytes(b"y" * 5000)
            res2 = subprocess.run(["sh", "-c", cmd], env=env, capture_output=True, text=True, check=True)
            self.assertFalse(small_session.exists())
            self.assertFalse(big_tabs.exists())
            self.assertEqual(cookies_file.read_bytes(), b"SQLite format 3\x00test-cookies")
            self.assertIn("pruned bloated session snapshot", res2.stdout)

        entrypoint_src = (REPO_ROOT / "docker" / "flow-browser-entrypoint.sh").read_text(encoding="utf-8")
        dockerfile_src = (REPO_ROOT / "docker" / "flow-browser.Dockerfile").read_text(encoding="utf-8")
        self.assertIn("--renderer-process-limit=4", entrypoint_src)
        self.assertIn("timeout -k 2 8 python3 /opt/frame-flow/scripts/flow_browser_p0.py healthcheck", dockerfile_src)

    def test_close_redundant_tabs_keeps_selected_video_music_and_skips_auth(self) -> None:
        from scripts import flow_browser_ui as ui

        ns: dict[str, Any] = {}
        fake_pyatspi = mock.MagicMock()
        fake_pyatspi.stateToString.side_effect = lambda s: str(s)
        fake_gi_repo = types.SimpleNamespace(GLib=types.SimpleNamespace(Error=OSError))
        with mock.patch.dict(sys.modules, {"pyatspi": fake_pyatspi, "gi": types.ModuleType("gi"), "gi.repository": fake_gi_repo}):
            exec(compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec"), ns)

        action_log: list[tuple[str, str]] = []

        def make_tab(title: str, *, selected: bool = False) -> FakeAcc:
            close_btn = FakeAcc("push button", f"Close {title}", action_log=action_log)
            states = ["enabled", "selected"] if selected else ["enabled"]
            return FakeAcc("page tab", title, states=states, children=[close_btn])

        tab_strip = FakeAcc(
            "page tab list",
            "",
            children=[
                make_tab("Google Flow - Project A", selected=True),
                make_tab("Google Flow - Old Project B"),
                make_tab("Google Flow Music"),
                make_tab("Google One - Settings"),
                make_tab("Google Flow - Old Project C"),
            ],
        )
        frame = FakeAcc("frame", "Google Flow - Project A - Chromium", children=[tab_strip])

        def run_close() -> dict[str, Any]:
            stdout_buf = []

            def fake_print(*args: Any, **kwargs: Any) -> None:
                _ = kwargs
                stdout_buf.append(" ".join(str(a) for a in args))

            with (
                mock.patch.object(sys, "argv", ["helper", "close_redundant_tabs"]),
                mock.patch.dict(ns, {
                    "find_chromium_frames": lambda: [frame],
                    "find_file_dialog_windows": lambda _frames: [],
                    "select_target_frame": lambda: (frame, None),
                    "print": fake_print,
                }),
            ):
                rc = ns["main"]()
            self.assertEqual(rc, 0)
            return json.loads("".join(stdout_buf))

        res = run_close()
        self.assertEqual(res["closed"], 3)
        self.assertEqual(
            action_log,
            [
                ("press", "Close Google Flow - Old Project C"),
                ("press", "Close Google One - Settings"),
                ("press", "Close Google Flow - Old Project B"),
            ],
        )

        # 若存在 Google 登录页标签，绝不关闭任何标签
        action_log.clear()
        tab_strip._children.append(make_tab("Sign in - Google Accounts"))
        res_auth = run_close()
        self.assertEqual(res_auth["closed"], 0)
        self.assertEqual(res_auth.get("skipped"), "auth_tab")
        self.assertEqual(action_log, [])

    def test_navigate_to_channel_reuses_same_channel_tab_in_place_without_spawning_chromium(self) -> None:
        from scripts import flow_browser_ui as ui

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            drv = ui.OfficialFlowUiDriver(
                state_dir=root / "state",
                media_root=root / "media",
                home_override=str(root),
                page_ready_timeout_s=2.0,
            )
            old_proj = {
                "address_url": "https://flow.google.com/project/proj-old",
                "has_document": True,
                "doc_busy": False,
                "texts": ["Old project"],
                "controls": [],
                "cards": [],
                "tab_count": 3,
            }
            new_proj = {
                "address_url": "https://flow.google.com/project/proj-new",
                "has_document": True,
                "doc_busy": False,
                "texts": ["New project"],
                "controls": [],
                "cards": [],
                "tab_count": 3,
            }
            snaps = iter([old_proj, new_proj])
            atspi_calls: list[tuple[str, ...]] = []

            def fake_atspi(*args: str, not_submitted: bool) -> dict[str, Any]:
                _ = not_submitted
                atspi_calls.append(args)
                if args[0] == "select_channel_tab":
                    return {"ok": True, "matched": False}
                if args[0] == "focus_address":
                    return {"ok": True, "focused": True, "bbox": [100, 50, 600, 32]}
                if args[0] == "close_redundant_tabs":
                    return {"ok": True, "closed": 1}
                raise AssertionError(f"unexpected atspi: {args}")

            pasted: list[str] = []
            keys: list[str] = []
            with (
                mock.patch.object(drv, "_ensure_browser_alive", return_value=None),
                mock.patch.object(drv, "_snapshot", side_effect=lambda *, not_submitted: next(snaps)),
                mock.patch.object(drv, "_run_atspi", side_effect=fake_atspi),
                mock.patch.object(drv, "_paste_text", side_effect=lambda text, *, not_submitted: pasted.append(text)),
                mock.patch.object(drv, "_press_key", side_effect=lambda key, *, not_submitted: keys.append(key)),
                mock.patch.object(ui.subprocess, "run") as mock_sub_run,
            ):
                got = drv._navigate_to_channel(
                    "flow_video",
                    preserve_if_same_origin=True,
                    not_submitted=False,
                    expected_project_id="proj-new",
                )
            self.assertEqual(got["address_url"], "https://flow.google.com/project/proj-new")
            self.assertEqual(pasted, ["https://flow.google.com/project/proj-new"])
            self.assertEqual(keys, ["Return"])
            mock_sub_run.assert_not_called()
            self.assertIn(("close_redundant_tabs",), atspi_calls)

    def test_cleanup_stale_downloads_and_idle_high_rss_recycle(self) -> None:
        from scripts import flow_browser_api as api
        from scripts.ultra_media_common import TaskLedger

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            state_dir = root / "state"
            media_root = state_dir / "media"
            downloads_dir = root / "downloads"
            profile_dir = root / "profile"
            downloads_dir.mkdir(parents=True)
            profile_dir.mkdir(parents=True)

            old_mp4 = downloads_dir / "old-video.mp4"
            old_mp4.write_bytes(b"old")
            old_ts = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=30)).timestamp()
            os.utime(old_mp4, (old_ts, old_ts))

            fresh_mp4 = downloads_dir / "fresh-video.mp4"
            fresh_mp4.write_bytes(b"fresh")

            partial_dl = downloads_dir / "active.mp4.crdownload"
            partial_dl.write_bytes(b"part")
            os.utime(partial_dl, (old_ts, old_ts))

            driver = mock.MagicMock()
            driver._browser_downloads_dir = downloads_dir
            driver._profile_dir = profile_dir
            driver._pending_video_path = state_dir / "ui_attempts" / "pending_video_download.json"

            ledger = TaskLedger(state_dir / "tasks.db")
            svc = api.FlowBrowserApiService(ledger=ledger, driver=driver, media_root=media_root)

            # 1) 清理 >24h 完成下载文件，保留新文件和 .crdownload
            summary = svc.cleanup_expired_artifacts(retention_days=7)
            self.assertEqual(summary["removed_download_files"], 1)
            self.assertFalse(old_mp4.exists())
            self.assertTrue(fresh_mp4.exists())
            self.assertTrue(partial_dl.exists())

            # 2) 有活跃非终态任务时绝不重启 Chromium
            ledger.create_or_get(
                task_id="att-active-1",
                kind="flow_video",
                idempotency_key="flow-attempt:att-active-1",
                request={"channel": "flow_video"},
                external_meta={"unit": "flow_video_credits"},
            )
            ledger.update("att-active-1", status="submitted")
            close_calls: list[pathlib.Path] = []
            res_busy = svc.maybe_recycle_idle_high_rss_browser(
                threshold_mib=1000.0,
                rss_probe=lambda: 1800.0,
                graceful_close_fn=lambda *, profile_dir, timeout_s: close_calls.append(profile_dir) or {"clean_exit": True},
                force_check=True,
            )
            self.assertEqual(res_busy["recycled"], False)
            self.assertEqual(res_busy["reason"], "active_tasks")
            self.assertEqual(close_calls, [])

            # 3) 所有任务均已终结且 RSS > 阈值时触发 SIGHUP 优雅重启
            ledger.update("att-active-1", status="succeeded")
            res_idle = svc.maybe_recycle_idle_high_rss_browser(
                threshold_mib=1000.0,
                rss_probe=lambda: 1800.0,
                graceful_close_fn=lambda *, profile_dir, timeout_s: close_calls.append(profile_dir) or {"clean_exit": True},
                force_check=True,
            )
            self.assertEqual(res_idle["recycled"], True)
            self.assertEqual(close_calls, [profile_dir])


if __name__ == "__main__":
    unittest.main()
