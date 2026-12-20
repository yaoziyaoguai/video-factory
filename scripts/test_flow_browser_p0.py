#!/usr/bin/env python3
"""Dedicated offline test suite for minimal P0 isolated Linux Flow browser setup.

Covers:
1. Container/Compose isolation, non-root tmpfs ownership, loopback-only login, zero CDP/private RPC.
2. Unauthenticated / missing-prerequisite hard stops (exit code 2, 0 spend).
3. Receipt persistence, anti-double-spend protection, cross-channel isolation, and Frame upload ingest.
"""

from __future__ import annotations

import contextlib
import dataclasses
import email.parser
import email.policy
import hashlib
import http.server
import importlib.util
import io
import json
import os
import pathlib
import re
import shutil
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from functools import cached_property
from typing import Any
from unittest import mock

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import flow_browser_p0 as p0  # noqa: E402
from ultra_media_common import (  # noqa: E402
    copy_sample_mp4_or_minimal,
    verify_media_file,
    write_minimal_mp3,
    write_minimal_wav,
)

FLOW_P0_CLI = REPO_ROOT / "scripts" / "flow_browser_p0.py"


class MockFrameServer:
    def __init__(self) -> None:
        self.revision = 4
        self.inject_stale_once = False
        self.require_auth = False
        self.expected_username = "operator"
        self.expected_password = ""
        self.valid_cookie = "vf_session=p0_mock_session_ok"
        self.login_calls: list[dict[str, str]] = []
        self.receipts_by_cmd: dict[str, dict[str, Any]] = {}
        self.uploads: list[dict[str, Any]] = []
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def _send_json(
                self, code: int, payload: dict[str, Any], extra_headers: dict[str, str] | None = None
            ) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                if extra_headers:
                    for k, v in extra_headers.items():
                        self.send_header(k, v)
                self.end_headers()
                self.wfile.write(raw)

            def _is_authenticated(self) -> bool:
                if not parent.require_auth:
                    return True
                return parent.valid_cookie in (self.headers.get("Cookie") or "")

            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/api/health":
                    self._send_json(200, {"status": "ok", "liveness": "ok", "product": "frame"})
                    return
                if self.path == "/api/auth/session":
                    self._send_json(
                        200,
                        {"enabled": parent.require_auth, "authenticated": self._is_authenticated()},
                    )
                    return
                if self.path.startswith("/api/agent/v1/conversations/"):
                    if not self._is_authenticated():
                        self._send_json(401, {"code": "UNAUTHORIZED", "message": "login required"})
                        return
                    conv_id = self.path.split("/")[5].split("?")[0]
                    # 对齐真实 Frame contracts.ts `Conversation`：身份字段为 `id`（非 `conversationId`）
                    self._send_json(
                        200,
                        {
                            "id": conv_id,
                            "title": "P0",
                            "revision": parent.revision,
                            "updatedAt": "2026-12-02T00:00:00Z",
                        },
                    )
                    return
                self._send_json(404, {"code": "NOT_FOUND", "message": "not found"})

            def do_POST(self) -> None:  # noqa: N802
                if self.path == "/api/auth/login":
                    if self.headers.get("x-video-factory-request") != "studio":
                        self._send_json(403, {"code": "FORBIDDEN", "message": "missing studio header"})
                        return
                    body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                    creds = json.loads(body.decode("utf-8"))
                    parent.login_calls.append({"username": str(creds.get("username", ""))})
                    if (
                        creds.get("username") == parent.expected_username
                        and creds.get("password") == parent.expected_password
                    ):
                        self._send_json(
                            200,
                            {"enabled": True, "authenticated": True, "username": parent.expected_username},
                            extra_headers={"Set-Cookie": f"{parent.valid_cookie}; HttpOnly; Path=/"},
                        )
                    else:
                        self._send_json(401, {"code": "UNAUTHORIZED", "message": "invalid credentials"})
                    return
                if self.headers.get("x-video-factory-request") != "studio" or not self.path.endswith("/uploads"):
                    self._send_json(403, {"code": "FORBIDDEN", "message": "rejected"})
                    return
                if not self._is_authenticated():
                    self._send_json(401, {"code": "UNAUTHORIZED", "message": "login required"})
                    return
                conv_id = self.path.split("/")[5]
                ctype = self.headers.get("Content-Type", "")
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                raw_msg = f"Content-Type: {ctype}\r\nMIME-Version: 1.0\r\n\r\n".encode("ascii") + body
                msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(raw_msg)
                fields: dict[str, str] = {}
                file_bytes, file_name, file_mime = b"", "", "application/octet-stream"
                for part in msg.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    fname = part.get_filename()
                    data = part.get_payload(decode=True) or b""
                    if fname is not None:
                        file_name, file_bytes, file_mime = fname, data, part.get_content_type()
                    elif name:
                        fields[name] = data.decode("utf-8")
                cmd_id = fields.get("commandId", "")
                expected_rev = int(fields.get("expectedRevision", "0"))
                if cmd_id in parent.receipts_by_cmd:
                    self._send_json(201, parent.receipts_by_cmd[cmd_id])
                    return
                if parent.inject_stale_once:
                    parent.inject_stale_once = False
                    parent.revision += 1
                    self._send_json(409, {"code": "STALE_REVISION", "message": "stale revision"})
                    return
                if expected_rev != parent.revision:
                    self._send_json(409, {"code": "STALE_REVISION", "message": "revision mismatch"})
                    return
                parent.revision += 1
                idx = len(parent.uploads) + 1
                # 对齐真实 Frame contracts.ts `UploadReceipt` (`conversation: Conversation { id, title, revision, updatedAt }`)
                receipt = {
                    "conversation": {
                        "id": conv_id,
                        "title": "P0",
                        "revision": parent.revision,
                        "updatedAt": "2026-12-02T00:00:00Z",
                    },
                    "attachment": {
                        "source": {"artifactId": f"art_p0_{idx}", "revisionId": f"rev_p0_{idx}"},
                        "blobId": f"blob_p0_{idx}",
                        "mimeType": file_mime,
                        "durationMs": 1000,
                        "facts": {
                            "fileName": file_name,
                            "sizeBytes": len(file_bytes),
                            "rights": fields.get("rights", "owned_or_licensed"),
                        },
                    },
                }
                parent.receipts_by_cmd[cmd_id] = receipt
                parent.uploads.append({"cmd_id": cmd_id, "file_name": file_name, "mime": file_mime})
                self._send_json(201, receipt)

        self._httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._httpd.server_address[1]}"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()


def _strip_comments(text: str) -> str:
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


class FlowBrowserP0OfflineTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="vf-flow-p0-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.state_dir = self.root / "state"
        self.assets = self.root / "assets"
        self.assets.mkdir(parents=True, exist_ok=True)

        self.sample_mp4 = self.assets / "sample.mp4"
        self.sample_wav = self.assets / "sample.wav"
        self.sample_mp3 = self.assets / "sample.mp3"
        copy_sample_mp4_or_minimal(self.sample_mp4)
        write_minimal_wav(self.sample_wav, duration_s=1.0, sample_rate=48000)
        write_minimal_mp3(self.sample_mp3)

    @cached_property
    def frame_server(self) -> MockFrameServer:
        server = MockFrameServer()
        self.addCleanup(server.close)
        return server

    def _env(self, **extra: str) -> dict[str, str]:
        env = dict(os.environ)
        env["ULTRA_MEDIA_CREDENTIALS_FILE"] = str(self.root / "no_creds.env")
        env.update(extra)
        return env

    def _run_preflight_with_linux_fixture(
        self,
        cli_args: list[str],
        *,
        uid: int = 1002,
        runtime_writable: bool = True,
        with_browser: bool = True,
        with_x11: bool = True,
        forbidden_host_paths: tuple[tuple[str, tuple[str, ...]], ...] = (),
        tcp_audit: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        """Run real `flow_browser_p0.main(['preflight', ...])` under an explicit Linux sidecar fixture.

        Never assumes the test host itself is a hardened sidecar (works identically on macOS, plain
        Linux Node/Python acceptance containers without /run/flow-browser or Chromium, or root CI).
        """
        runtime_dir = self.root / ("run-flow-browser" if runtime_writable else "missing-run-flow-browser")
        if runtime_writable:
            runtime_dir.mkdir(parents=True, exist_ok=True)
            os.chmod(runtime_dir, 0o700)

        fake_bin = self.root / f"fake-bin-{int(with_browser)}-{int(with_x11)}"
        fake_bin.mkdir(parents=True, exist_ok=True)
        browser_env = ""
        if with_browser:
            fake_chromium = fake_bin / "chromium"
            fake_chromium.write_text("#!/bin/sh\necho 'Chromium 156.0.0.0 fixture'\n", encoding="utf-8")
            os.chmod(fake_chromium, 0o755)
            browser_env = str(fake_chromium)
        if with_x11:
            fake_xdpy = fake_bin / "xdpyinfo"
            fake_xdpy.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            os.chmod(fake_xdpy, 0o755)

        env_patch = {
            "XDG_RUNTIME_DIR": str(runtime_dir),
            "FLOW_BROWSER_BIN": browser_env,
            "DISPLAY": ":99" if with_x11 else "",
            "PATH": str(fake_bin) if with_x11 else str(self.root / "empty-path"),
        }
        effective_tcp = (
            tcp_audit
            if tcp_audit is not None
            else {"supported": True, "public_listeners": [], "forbidden_ports": []}
        )
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.dict(os.environ, env_patch, clear=False))
            stack.enter_context(mock.patch.object(p0.sys, "platform", "linux"))
            stack.enter_context(mock.patch.object(p0.os, "getuid", return_value=uid))
            stack.enter_context(mock.patch.object(p0.os, "getgid", return_value=uid))
            stack.enter_context(mock.patch.object(p0, "inspect_linux_tcp_listeners", return_value=effective_tcp))
            stack.enter_context(mock.patch.object(p0, "FORBIDDEN_HOST_PATHS", forbidden_host_paths))
            if not with_browser:
                stack.enter_context(mock.patch.object(p0, "detect_browser", return_value=None))
            stack.enter_context(contextlib.redirect_stdout(stdout_buf))
            stack.enter_context(contextlib.redirect_stderr(stderr_buf))
            rc = p0.main(["preflight", *cli_args])
        out = stdout_buf.getvalue().strip()
        self.assertTrue(out, f"Empty preflight stdout (rc={rc}, stderr={stderr_buf.getvalue()})")
        return rc, json.loads(out)

    def test_01_docker_compose_isolation_tmpfs_and_no_public_exposure(self) -> None:
        dockerfile = _strip_comments((REPO_ROOT / "docker" / "flow-browser.Dockerfile").read_text(encoding="utf-8"))
        compose = _strip_comments((REPO_ROOT / "docker" / "flow-browser.compose.yml").read_text(encoding="utf-8"))
        entrypoint = _strip_comments((REPO_ROOT / "docker" / "flow-browser-entrypoint.sh").read_text(encoding="utf-8"))
        login_sh = _strip_comments((REPO_ROOT / "scripts" / "flow_browser_login.sh").read_text(encoding="utf-8"))
        p0_src = FLOW_P0_CLI.read_text(encoding="utf-8")

        # 独立于主站与创作 runner，零对外端口，不安装 studiowright / playwright / noVNC / websockify
        self.assertIsNone(re.search(r"^\s*ports\s*:", compose, re.M))
        for forbidden_mount in ("docker.sock", "frame-creative", "/data/factory", "video_factory_workspace"):
            self.assertNotIn(forbidden_mount, compose)
        for forbidden_pkg in ("umutkocak/studiowright", "pip install", "uv tool", "playwright", "novnc", "websockify"):
            self.assertNotIn(forbidden_pkg, dockerfile.lower())

        # 非 root 1002 + tmpfs 显式 uid/gid=1002 + 私有 IPC /dev/shm + 北京 4.3 GiB 适配限额 + 保留正常 sandbox（无 --no-sandbox）
        self.assertIn('user: "1002:1002"', compose)
        self.assertIn("read_only: true", compose)
        self.assertIn("uid=1002,gid=1002", compose)
        self.assertIn("ipc: private", compose)
        self.assertNotIn("ipc: host", compose)
        self.assertIn("shm_size: 512m", compose)
        self.assertIn("mem_limit: ${FLOW_BROWSER_MEM_LIMIT:-1792m}", compose)
        self.assertNotIn("mem_limit: 1536m", compose)
        self.assertIn('cpus: "1.5"', compose)
        self.assertIn("pids_limit: 512", compose)
        # 核对 Compose 内存预算默认 1792m 与 FLOW_BROWSER_MEM_LIMIT 覆盖语义（空值回落默认，小机器可设 1536m）
        mem_match = re.search(r"^\s*mem_limit:\s*\$\{([A-Z0-9_]+):-([^}]+)\}\s*$", compose, re.M)
        self.assertIsNotNone(mem_match)
        mem_var, mem_default = mem_match.group(1), mem_match.group(2)
        self.assertEqual((mem_var, mem_default), ("FLOW_BROWSER_MEM_LIMIT", "1792m"))
        self.assertEqual({}.get(mem_var) or mem_default, "1792m")
        self.assertEqual({mem_var: ""}.get(mem_var) or mem_default, "1792m")
        self.assertEqual({mem_var: "1536m"}.get(mem_var) or mem_default, "1536m")
        self.assertNotIn("--no-sandbox", entrypoint)
        self.assertNotIn("--remote-debugging-port", entrypoint)
        self.assertNotIn("--remote-debugging-port", login_sh)
        self.assertIn("flock -n", entrypoint)
        self.assertNotIn("batchexecute?rpcids=", p0_src)

        # 常驻同一 Chromium：VNC 只走 Unix socket（关闭 TCP），接入/断开只轮换一次性口令，不启停容器或浏览器
        self.assertIn("-rfbport -1", entrypoint)
        self.assertIn("-nolisten tcp", entrypoint)
        self.assertIn("-rfbunixpath", entrypoint)
        self.assertIn("-SecurityTypes VncAuth", entrypoint)
        self.assertNotIn("Xvfb", entrypoint)
        self.assertIn("vnc-attach", entrypoint)
        self.assertIn("vnc-detach", entrypoint)
        self.assertIn("target: /run/flow-vnc", compose)
        for forbidden in ("docker run", "docker stop", "docker start", " -p ", "0.0.0.0", "--publish"):
            self.assertNotIn(forbidden, login_sh)
        self.assertIn("init-host", login_sh)
        self.assertIn("vnc-attach", login_sh)
        self.assertIn("vnc-detach", login_sh)

        # 会话 D-Bus + gnome-keyring（Secret Service）加密，口令来自卷外长语法只读绑定（create_host_path: false）；严禁 basic 或停用加密
        self.assertIn("--password-store=gnome-libsecret", entrypoint)
        for forbidden_store in ("--password-store=basic", "--use-mock-keychain", "--disable-encryption"):
            self.assertNotIn(forbidden_store, entrypoint)
        self.assertIn("dbus-daemon --session", entrypoint)
        self.assertIn("gnome-keyring-daemon --foreground --unlock --components=secrets", entrypoint)
        self.assertIn("secret_service_unlocked", entrypoint)
        self.assertIn("target: /run/secrets/flow-keyring", compose)
        self.assertIn("read_only: true", compose)
        self.assertIn("create_host_path: false", compose)
        self.assertNotIn(":/run/secrets/flow-keyring", compose)
        for pkg in ("gnome-keyring", "libsecret-1-0", "dbus-daemon", "at-spi2-core", "python3-pyatspi", "xdotool", "xclip"):
            self.assertIn(pkg, dockerfile)
        for copied_script in (
            "scripts/flow_browser_contract.py",
            "scripts/flow_browser_api.py",
            "scripts/flow_browser_ui.py",
        ):
            self.assertIn(copied_script, dockerfile)
        self.assertIn("/run/frame-flow-api", dockerfile)
        self.assertIn("target: /run/frame-flow-api", compose)
        self.assertIn("frame_flow_browser_api", compose)

        # 受管策略关闭 Debian Chromium 浏览器级 DICE（BrowserSignin: 0），防止重启触发 AccountReconcilor 清空 GAIA Cookie
        policy_path = REPO_ROOT / "docker" / "flow-browser-policy.json"
        policy_obj = json.loads(policy_path.read_text(encoding="utf-8"))
        self.assertEqual(policy_obj, {"BrowserSignin": 0})
        self.assertIs(type(policy_obj["BrowserSignin"]), int)
        user_1002_pos = dockerfile.index("USER 1002:1002")
        for policy_directive in (
            "install -d -m 0755 /etc/chromium/policies/managed",
            "COPY docker/flow-browser-policy.json /etc/chromium/policies/managed/frame-flow.json",
            "chmod 0644 /etc/chromium/policies/managed/frame-flow.json",
        ):
            self.assertIn(policy_directive, dockerfile)
            self.assertLess(
                dockerfile.index(policy_directive),
                user_1002_pos,
                f"Policy directive must appear before USER 1002:1002: {policy_directive}",
            )
        self.assertNotIn("/etc/opt/chrome/policies/managed", dockerfile)
        self.assertIn("--force-renderer-accessibility", entrypoint)
        self.assertIn("--restore-last-session", entrypoint)
        self.assertIn("has_saved_session", entrypoint)
        self.assertIn("select_chromium_launch_urls", entrypoint)
        self.assertNotIn("FLOW_BROWSER_START_URLS", compose)
        self.assertIn("from scripts import flow_browser_api; raise SystemExit(flow_browser_api.main(sys.argv[1:]))", entrypoint)

        # smoke 脚本不得手写 DES 轮函数或 S-box，且内存预算默认 1792m、支持 FLOW_BROWSER_MEM_LIMIT 与 --browser-memory 覆盖
        smoke_path = REPO_ROOT / "scripts" / "smoke-flow-browser-container.py"
        smoke_src = smoke_path.read_text(encoding="utf-8")
        for hand_rolled in ("des_encrypt_block", "_PC1", "_PC2"):
            self.assertNotIn(hand_rolled, smoke_src)
        smoke_spec = importlib.util.spec_from_file_location("smoke_flow_browser_container_mod", smoke_path)
        self.assertIsNotNone(smoke_spec and smoke_spec.loader)
        smoke_mod = importlib.util.module_from_spec(smoke_spec)
        smoke_spec.loader.exec_module(smoke_mod)
        for subcmd, expected_cpus in (("run", "0.9"), ("run-uds-ui", "0.8")):
            with self.subTest(smoke_subcmd=subcmd):
                parsed_default = smoke_mod.build_arg_parser(env={}).parse_args([subcmd])
                self.assertEqual(parsed_default.browser_memory, "1792m")
                self.assertEqual(parsed_default.browser_cpus, expected_cpus)
                parsed_empty_env = smoke_mod.build_arg_parser(env={"FLOW_BROWSER_MEM_LIMIT": "  "}).parse_args([subcmd])
                self.assertEqual(parsed_empty_env.browser_memory, "1792m")
                parsed_env = smoke_mod.build_arg_parser(env={"FLOW_BROWSER_MEM_LIMIT": "1536m"}).parse_args([subcmd])
                self.assertEqual(parsed_env.browser_memory, "1536m")
                parsed_cli = smoke_mod.build_arg_parser(env={"FLOW_BROWSER_MEM_LIMIT": "2048m"}).parse_args(
                    [subcmd, "--browser-memory", "1536m"]
                )
                self.assertEqual(parsed_cli.browser_memory, "1536m")
                self.assertEqual(parsed_cli.browser_cpus, expected_cpus)

        # 停止时通过 SIGHUP 触发 Chromium chrome::AttemptExit 正常刷盘退出并等待子进程退出，再停密钥环与显示；
        # 严禁直接 SIGTERM（SessionEnding 快退丢 Cookie），也无需手写 X11 WM_DELETE_WINDOW；超时强杀严格区分且返回非零。
        shutdown_body = entrypoint.split("graceful_shutdown() {", 1)[1].split("\n}\n", 1)[0]
        self.assertLess(shutdown_body.index("graceful-close-browser"), shutdown_body.index("stop_helpers"))
        self.assertIn("chromium exited gracefully via SIGHUP", shutdown_body)
        self.assertIn("FORCED_KILL", shutdown_body)
        self.assertNotIn('kill -TERM "${CHROME_PID}"', shutdown_body)
        self.assertNotIn("WM_DELETE_WINDOW", p0_src)
        self.assertNotIn("libX11", p0_src)

        # 单测验证 graceful_close_browser：SIGHUP 优雅退出（等待 NetworkService 退出 + Normal）与超时 FORCED_KILL 严格区分
        prof_clean = self.root / "prof_clean"
        (prof_clean / "Default").mkdir(parents=True)
        (prof_clean / "Default" / "Preferences").write_text(json.dumps({"profile": {"exit_type": "Normal"}}), encoding="utf-8")
        sent_signals: list[tuple[int, int]] = []
        profile_seq = iter([[101, 202], [101, 202], [202], []])
        main_seq = iter([[101], []])
        with (
            mock.patch.object(p0, "browser_profile_pids", side_effect=lambda _d: next(profile_seq, [])),
            mock.patch.object(p0, "browser_main_pids", side_effect=lambda _d: next(main_seq, [])),
            mock.patch.object(p0.os, "kill", side_effect=lambda pid, sig: sent_signals.append((pid, int(sig)))),
        ):
            clean_res = p0.graceful_close_browser(profile_dir=prof_clean, timeout_s=2.0)
        self.assertTrue(clean_res["clean_exit"], clean_res)
        self.assertFalse(clean_res["forced_kill"], clean_res)
        self.assertEqual(clean_res["exit_type"], "Normal")
        self.assertEqual(sent_signals, [(101, int(p0.signal.SIGHUP))])

        # 若 Preferences 记录为 SessionEnded，绝不可冒充 clean_exit
        prof_session_ended = self.root / "prof_session_ended"
        (prof_session_ended / "Default").mkdir(parents=True)
        (prof_session_ended / "Default" / "Preferences").write_text(
            json.dumps({"profile": {"exit_type": "SessionEnded"}}), encoding="utf-8"
        )
        se_prof_seq = iter([[301], [301], []])
        with (
            mock.patch.object(p0, "browser_profile_pids", side_effect=lambda _d: next(se_prof_seq, [])),
            mock.patch.object(p0, "browser_main_pids", return_value=[301]),
            mock.patch.object(p0.os, "kill"),
        ):
            se_res = p0.graceful_close_browser(profile_dir=prof_session_ended, timeout_s=2.0)
        self.assertFalse(se_res["clean_exit"], se_res)
        self.assertFalse(se_res["forced_kill"], se_res)
        self.assertEqual(se_res["exit_type"], "SessionEnded")

        # 超时未退出时升级 SIGKILL，明确标记 forced_kill=True, clean_exit=False，CLI 返回码为 1
        hung_signals: list[tuple[int, int]] = []
        alive_flag = {"hung": True}

        def fake_kill(pid: int, sig: int) -> None:
            hung_signals.append((pid, int(sig)))
            if sig == p0.signal.SIGKILL:
                alive_flag["hung"] = False

        with (
            mock.patch.object(p0, "browser_profile_pids", side_effect=lambda _d: [401, 402] if alive_flag["hung"] else []),
            mock.patch.object(p0, "browser_main_pids", side_effect=lambda _d: [401] if alive_flag["hung"] else []),
            mock.patch.object(p0.os, "kill", side_effect=fake_kill),
            mock.patch.object(p0, "resolve_profile_dir", return_value=prof_clean),
            contextlib.redirect_stdout(io.StringIO()) as hung_out,
        ):
            hung_rc = p0.main(["graceful-close-browser", "--profile", "cloud-1", "--timeout", "0.12"])
        hung_payload = json.loads(hung_out.getvalue())
        self.assertEqual(hung_rc, 1)
        self.assertFalse(hung_payload["clean_exit"])
        self.assertTrue(hung_payload["forced_kill"])
        self.assertIn((401, int(p0.signal.SIGHUP)), hung_signals)
        self.assertIn((401, int(p0.signal.SIGKILL)), hung_signals)
        self.assertIn((402, int(p0.signal.SIGKILL)), hung_signals)

        # 验证仅容器范围的最小 seccomp（保留默认拒绝；遍历全部 SCMP_ACT_ALLOW 规则，无论是否带 includes 均彻底封禁高危 syscall）
        seccomp = json.loads((REPO_ROOT / "docker" / "flow-browser-seccomp.json").read_text(encoding="utf-8"))
        self.assertEqual(seccomp["defaultAction"], "SCMP_ACT_ERRNO")
        unconditional_allow: set[str] = set()
        all_allowed: set[str] = set()
        for rule in seccomp["syscalls"]:
            if rule.get("action") == "SCMP_ACT_ALLOW":
                all_allowed.update(rule.get("names", []))
                if not rule.get("includes"):
                    unconditional_allow.update(rule.get("names", []))
        for needed in ("chroot", "clone", "clone3", "setns", "unshare"):
            self.assertIn(needed, unconditional_allow)
        for still_blocked in (
            "ptrace",
            "process_vm_readv",
            "process_vm_writev",
            "mount",
            "umount2",
            "bpf",
            "init_module",
            "reboot",
        ):
            self.assertNotIn(still_blocked, all_allowed)

        # 验证缓存移至持久卷、省内存合规参数与零 fork 守护循环
        self.assertIn("XDG_CACHE_HOME=/var/lib/frame-flow/cache", dockerfile)
        self.assertIn("/var/lib/frame-flow/cache", dockerfile)
        self.assertIn("${STUDIOWRIGHT_HOME}/cache", entrypoint)
        for flag in (
            "--disk-cache-size=33554432",
            "--media-cache-size=16777216",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--metrics-recording-only",
            "--no-pings",
        ):
            self.assertIn(flag, entrypoint)
        self.assertIn("sleep 2 &", entrypoint)
        process_alive_body = entrypoint.split("process_alive() {", 1)[1].split("\n}\n", 1)[0]
        self.assertIn("while IFS= read -r", process_alive_body)
        self.assertNotIn("sed", process_alive_body)

        # 验证 /proc/net/tcp{,6} 环回判定兼容 Docker 内置 DNS 127.0.0.11，同时拦截 0.0.0.0 与容器网桥地址
        self.assertTrue(p0._is_proc_net_loopback("tcp", "0100007F"))
        self.assertTrue(p0._is_proc_net_loopback("tcp", "0B00007F"))
        self.assertFalse(p0._is_proc_net_loopback("tcp", "00000000"))
        self.assertFalse(p0._is_proc_net_loopback("tcp", "020012AC"))
        self.assertTrue(p0._is_proc_net_loopback("tcp6", "00000000000000000000000001000000"))
        self.assertFalse(p0._is_proc_net_loopback("tcp6", "00000000000000000000000000000000"))

        # 验证 init-host 对已有非空密钥严格幂等不覆盖，对目录或空文件明确报错拒绝
        existing_secret = self.root / "existing.secret"
        existing_secret.write_text("fixed-secret-bytes-never-overwrite\n", encoding="utf-8")
        res_keep = subprocess.run(
            ["bash", str(REPO_ROOT / "scripts" / "flow_browser_login.sh"), "init-host"],
            env={**os.environ, "FLOW_KEYRING_SECRET_FILE": str(existing_secret)},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res_keep.returncode, 0, res_keep.stderr)
        self.assertIn("keyring_secret_status=preserved", res_keep.stdout)
        self.assertNotIn("fixed-secret-bytes", res_keep.stdout + res_keep.stderr)
        self.assertEqual(existing_secret.read_text(encoding="utf-8"), "fixed-secret-bytes-never-overwrite\n")

        empty_secret = self.root / "empty.secret"
        empty_secret.write_text("", encoding="utf-8")
        res_empty = subprocess.run(
            ["bash", str(REPO_ROOT / "scripts" / "flow_browser_login.sh"), "init-host"],
            env={**os.environ, "FLOW_KEYRING_SECRET_FILE": str(empty_secret)},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res_empty.returncode, 2)

        dir_secret = self.root / "dir.secret"
        dir_secret.mkdir()
        res_dir = subprocess.run(
            ["bash", str(REPO_ROOT / "scripts" / "flow_browser_login.sh"), "init-host"],
            env={**os.environ, "FLOW_KEYRING_SECRET_FILE": str(dir_secret)},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res_dir.returncode, 2)

    def test_02_unauthenticated_and_gate_stops(self) -> None:
        # 1) 隔离 / profile / runtime 未满足 -> 正式安全检查 fail-closed（绝不放宽）
        sw_fail_closed = self.root / "sw_fail_closed"
        rc_rt, payload_rt = self._run_preflight_with_linux_fixture(
            ["--init-profile-dir", "--require-login", "--profile", "cloud-1", "--studiowright-home", str(sw_fail_closed)],
            runtime_writable=False,
        )
        self.assertEqual(rc_rt, 2)
        self.assertEqual(payload_rt["stop_reason"], "PROFILE_UNSAFE_OR_ROOT")
        self.assertTrue(
            any(v.startswith("runtime_dir_not_writable") for v in payload_rt["details"]["security_violations"]),
            payload_rt,
        )

        # profile 权限被放宽到 0755 -> 安全门控拦截
        prof_fail_closed = sw_fail_closed / "profiles" / "cloud-1"
        os.chmod(prof_fail_closed, 0o755)
        rc_mode, payload_mode = self._run_preflight_with_linux_fixture(
            ["--profile", "cloud-1", "--studiowright-home", str(sw_fail_closed)],
            runtime_writable=True,
        )
        self.assertEqual(rc_mode, 2)
        self.assertEqual(payload_mode["stop_reason"], "PROFILE_UNSAFE_OR_ROOT")
        self.assertTrue(
            any(v.startswith("profile_dir_mode_not_0700") for v in payload_mode["details"]["security_violations"]),
            payload_mode,
        )
        os.chmod(prof_fail_closed, 0o700)

        # root 身份或存在禁止的宿主挂载（如 docker.sock）-> fail-closed 拦截
        rc_root, payload_root = self._run_preflight_with_linux_fixture(
            ["--profile", "cloud-1", "--studiowright-home", str(sw_fail_closed)],
            uid=0,
        )
        self.assertEqual(rc_root, 2)
        self.assertEqual(payload_root["stop_reason"], "PROFILE_UNSAFE_OR_ROOT")
        self.assertIn("running_as_root", payload_root["details"]["security_violations"])

        fake_sock = self.root / "fake-docker.sock"
        fake_sock.write_text("", encoding="utf-8")
        fake_factory = self.root / "fake-factory"
        fake_factory.mkdir()
        fake_runner_sock = self.root / "fake-runner.sock"
        fake_runner_sock.write_text("", encoding="utf-8")
        for violation_name, target_path in (
            ("docker_socket_accessible", fake_sock),
            ("frame_app_data_accessible", fake_factory),
            ("creative_runner_socket_accessible", fake_runner_sock),
        ):
            rc_mount, payload_mount = self._run_preflight_with_linux_fixture(
                ["--profile", "cloud-1", "--studiowright-home", str(sw_fail_closed)],
                forbidden_host_paths=((violation_name, (str(target_path),)),),
            )
            self.assertEqual(rc_mount, 2)
            self.assertEqual(payload_mount["stop_reason"], "PROFILE_UNSAFE_OR_ROOT")
            self.assertIn(violation_name, payload_mount["details"]["security_violations"])

        # 宿主机公网监听（如 sshd:22）或禁用 CDP 端口（9222）-> fail-closed 拦截
        rc_tcp, payload_tcp = self._run_preflight_with_linux_fixture(
            ["--profile", "cloud-1", "--studiowright-home", str(sw_fail_closed)],
            tcp_audit={
                "supported": True,
                "public_listeners": [{"proto": "tcp", "port": 22, "loopback": False}],
                "forbidden_ports": [{"proto": "tcp", "port": 9222, "loopback": True}],
            },
        )
        self.assertEqual(rc_tcp, 2)
        self.assertEqual(payload_tcp["stop_reason"], "PROFILE_UNSAFE_OR_ROOT")
        self.assertIn("public_tcp_listener_detected", payload_tcp["details"]["security_violations"])
        self.assertIn("forbidden_cdp_or_vnc_listener_in_daemon", payload_tcp["details"]["security_violations"])

        # 门禁优先级核验：
        # (a) 隔离未满足 + 缺浏览器/X11 + 空 profile + --require-login -> PROFILE_UNSAFE_OR_ROOT 优先
        rc_prio1, payload_prio1 = self._run_preflight_with_linux_fixture(
            ["--require-login", "--profile", "cloud-1", "--studiowright-home", str(sw_fail_closed)],
            runtime_writable=False,
            with_browser=False,
            with_x11=False,
        )
        self.assertEqual(rc_prio1, 2)
        self.assertEqual(payload_prio1["stop_reason"], "PROFILE_UNSAFE_OR_ROOT")

        # (b) 隔离满足但缺少浏览器或 X11 + 空 profile + --require-login -> MISSING_BROWSER_RUNTIME 优先于 AUTH_REQUIRED
        rc_nobin, payload_nobin = self._run_preflight_with_linux_fixture(
            ["--require-login", "--profile", "cloud-1", "--studiowright-home", str(sw_fail_closed)],
            with_browser=False,
            with_x11=False,
        )
        self.assertEqual(rc_nobin, 2)
        self.assertEqual(payload_nobin["stop_reason"], "MISSING_BROWSER_RUNTIME")
        self.assertIn("browser_executable", payload_nobin["details"]["missing_runtime"])
        self.assertIn("x11_display", payload_nobin["details"]["missing_runtime"])

        # 2) 合规安全容器 fixture + 空持久 profile（无登录态）-> --require-login 明确返回 AUTH_REQUIRED
        sw_home = self.root / "sw_home"
        rc_auth, payload_auth = self._run_preflight_with_linux_fixture(
            ["--init-profile-dir", "--require-login", "--profile", "cloud-1", "--studiowright-home", str(sw_home)],
        )
        self.assertEqual(rc_auth, 2, payload_auth)
        self.assertEqual(payload_auth["stop_reason"], "AUTH_REQUIRED")
        prof_dir = sw_home / "profiles" / "cloud-1"
        self.assertEqual(stat.S_IMODE(prof_dir.stat().st_mode), 0o700)

        # 同合规 fixture 不带 --require-login 时通过本地运行态检查，且明确区分与自动会员检测的边界
        rc_local, local_payload = self._run_preflight_with_linux_fixture(
            ["--profile", "cloud-1", "--studiowright-home", str(sw_home)],
        )
        self.assertEqual(rc_local, 0, local_payload)
        self.assertTrue(local_payload["ok"])
        self.assertFalse(local_payload["automated_entitlement_check"])
        self.assertEqual(local_payload["verification_scope"], "local_runtime_and_profile_stat_only")
        self.assertFalse(local_payload["runtime"]["profile_has_browser_state"])

        # 3) begin 缺认证、缺显式地区/能力观测（默认 unknown 阻断）、地区受限、缺能力或超报价时全部明确停住（退出码 2）
        for extra_args, expected_reason in (
            (["--observed-quote", "10"], "AUTH_REQUIRED"),
            (["--auth-state", "unauthenticated", "--region-state", "supported", "--capability-state", "available", "--observed-quote", "10"], "AUTH_REQUIRED"),
            (["--auth-state", "signed_in", "--observed-quote", "10"], "REGION_UNVERIFIED"),
            (["--auth-state", "signed_in", "--region-state", "blocked", "--capability-state", "available", "--observed-quote", "10"], "REGION_BLOCKED"),
            (["--auth-state", "signed_in", "--region-state", "supported", "--observed-quote", "10"], "CAPABILITY_UNVERIFIED"),
            (["--auth-state", "signed_in", "--region-state", "supported", "--capability-state", "unavailable", "--observed-quote", "10"], "CAPABILITY_UNAVAILABLE"),
            (["--auth-state", "signed_in", "--region-state", "supported", "--capability-state", "available", "--observed-quote", "25", "--max-credits", "15"], "INSUFFICIENT_QUOTA"),
            (["--auth-state", "signed_in", "--region-state", "supported", "--capability-state", "available", "--observed-quote", "10", "--observed-balance", "4"], "INSUFFICIENT_QUOTA"),
        ):
            proc = subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "begin",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--prompt",
                    "Gate test shot",
                    *extra_args,
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=False,
            )
            self.assertEqual(proc.returncode, 2, f"Expected stop {expected_reason}, got: {proc.stdout} {proc.stderr}")
            self.assertEqual(json.loads(proc.stdout)["stop_reason"], expected_reason)

    def test_03_receipt_anti_double_spend_and_frame_ingest(self) -> None:
        # 1) 登记一次最小视频提交回执，再尝试重复提交 -> 必须拦截 RECEIPT_PENDING_RECOVERY 防重复扣费
        vid_begin = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "begin",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--prompt",
                    "Minimal sunlit ceramic mug clip",
                    "--auth-state",
                    "signed_in",
                    "--region-state",
                    "supported",
                    "--capability-state",
                    "available",
                    "--observed-quote",
                    "12",
                    "--max-credits",
                    "15",
                    "--observed-balance",
                    "980",
                    "--membership-plan",
                    "Google AI Ultra",
                    "--mark-submitted",
                    "--conversation-id",
                    "conv_p0_e3",
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        self.assertEqual(vid_begin["status"], "submitted")
        self.assertEqual(vid_begin["external_meta"]["credit_unit"], "flow_video_credits")
        self.assertEqual(vid_begin["verification_source"], "manual_operator_observation")
        self.assertFalse(vid_begin["automated_entitlement_check"])
        self.assertEqual(vid_begin["external_meta"]["verification_source"], "manual_operator_observation")
        self.assertFalse(vid_begin["external_meta"]["automated_entitlement_check"])

        subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "record-receipt",
                "--state-dir",
                str(self.state_dir),
                "--task-id",
                vid_begin["task_id"],
                "--external-id",
                "flow-media-uuid-001",
                "--status",
                "timeout_unknown",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=True,
        )

        dup = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "begin",
                "--state-dir",
                str(self.state_dir),
                "--channel",
                "flow_video",
                "--prompt",
                "Minimal sunlit ceramic mug clip",
                "--auth-state",
                "signed_in",
                "--region-state",
                "supported",
                "--capability-state",
                "available",
                "--observed-quote",
                "12",
                "--max-credits",
                "15",
                "--membership-plan",
                "Google AI Ultra",
                "--mark-submitted",
                "--conversation-id",
                "conv_p0_e3",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(dup.returncode, 2)
        self.assertEqual(json.loads(dup.stdout)["stop_reason"], "RECEIPT_PENDING_RECOVERY")

        # 2) 下载完成后按原回执导入 Frame（含 409 STALE_REVISION 重试），再重跑 begin 仅回放不重复扣费
        self.frame_server.inject_stale_once = True
        vid_ing = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--task-id",
                    vid_begin["task_id"],
                    "--file",
                    str(self.sample_mp4),
                    "--frame-url",
                    self.frame_server.url,
                    "--observed-credits-delta",
                    "12",
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        self.assertEqual(vid_ing["status"], "ingested")
        self.assertEqual(vid_ing["frame_receipt"]["attachment"]["blobId"], "blob_p0_1")
        verify_media_file(pathlib.Path(vid_ing["local_file"]), "video")

        replay = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "begin",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--prompt",
                    "Minimal sunlit ceramic mug clip",
                    "--auth-state",
                    "signed_in",
                    "--region-state",
                    "supported",
                    "--capability-state",
                    "available",
                    "--observed-quote",
                    "12",
                    "--max-credits",
                    "15",
                    "--membership-plan",
                    "Google AI Ultra",
                    "--mark-submitted",
                    "--conversation-id",
                    "conv_p0_e3",
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        self.assertTrue(replay["replayed"])
        self.assertTrue(replay["duplicate_spend_blocked"])

        # 3) 一次最小音乐（WAV 48kHz）独立记账 flow_music_credits 并导入 Frame + 跨通道写入拒绝
        mus_begin = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "begin",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_music",
                    "--prompt",
                    "Calm acoustic piano underscore",
                    "--auth-state",
                    "signed_in",
                    "--region-state",
                    "supported",
                    "--capability-state",
                    "available",
                    "--observed-quote",
                    "5",
                    "--max-credits",
                    "10",
                    "--observed-balance",
                    "450",
                    "--membership-plan",
                    "Google AI Ultra",
                    "--mark-submitted",
                    "--conversation-id",
                    "conv_p0_e3",
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        self.assertEqual(mus_begin["external_meta"]["credit_unit"], "flow_music_credits")

        mus_ing = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_music",
                    "--task-id",
                    mus_begin["task_id"],
                    "--file",
                    str(self.sample_wav),
                    "--frame-url",
                    self.frame_server.url,
                    "--observed-credits-delta",
                    "5",
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        self.assertEqual(mus_ing["status"], "ingested")
        self.assertTrue(mus_ing["external_meta"]["media_facts"]["mix_ready_for_frame"])
        self.assertEqual(len(self.frame_server.uploads), 2)

        cross = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "ingest",
                "--state-dir",
                str(self.state_dir),
                "--channel",
                "flow_music",
                "--task-id",
                vid_begin["task_id"],
                "--file",
                str(self.sample_mp3),
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(cross.returncode, 2)
        self.assertEqual(json.loads(cross.stdout)["stop_reason"], "RECEIPT_CONFLICT")

    def test_04_receipt_consistency_requote_concurrency_and_boundaries(self) -> None:
        # 1) 重新报价 / 会员等级文案变化必须映射到同一稳定业务 task_id 并继续拦住防重复扣费
        first = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "begin",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--prompt",
                    "Requote stability shot",
                    "--auth-state",
                    "signed_in",
                    "--region-state",
                    "supported",
                    "--capability-state",
                    "available",
                    "--observed-quote",
                    "12",
                    "--max-credits",
                    "20",
                    "--membership-plan",
                    "Google AI Ultra",
                    "--mark-submitted",
                    "--conversation-id",
                    "conv_p0_consistency",
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        tid = first["task_id"]

        requote = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "begin",
                "--state-dir",
                str(self.state_dir),
                "--channel",
                "flow_video",
                "--prompt",
                "Requote stability shot",
                "--auth-state",
                "signed_in",
                "--region-state",
                "supported",
                "--capability-state",
                "available",
                "--observed-quote",
                "18",
                "--max-credits",
                "20",
                "--membership-plan",
                "AI Ultra Monthly Copy Variant",
                "--mark-submitted",
                "--conversation-id",
                "conv_p0_consistency",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(requote.returncode, 2, requote.stdout + requote.stderr)
        req_payload = json.loads(requote.stdout)
        self.assertEqual(req_payload["stop_reason"], "RECEIPT_PENDING_RECOVERY")
        self.assertEqual(req_payload["details"]["task_id"], tid)

        # 2) 回执冲突（不同 external_id）与状态倒退（timeout_unknown -> submitted）必须明确拒绝
        subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "record-receipt",
                "--state-dir",
                str(self.state_dir),
                "--task-id",
                tid,
                "--external-id",
                "ext-receipt-001",
                "--status",
                "timeout_unknown",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=True,
        )
        conflict_ext = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "record-receipt",
                "--state-dir",
                str(self.state_dir),
                "--task-id",
                tid,
                "--external-id",
                "ext-receipt-999",
                "--status",
                "timeout_unknown",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(conflict_ext.returncode, 2)
        self.assertEqual(json.loads(conflict_ext.stdout)["stop_reason"], "RECEIPT_CONFLICT")

        regress_timeout = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "record-receipt",
                "--state-dir",
                str(self.state_dir),
                "--task-id",
                tid,
                "--external-id",
                "ext-receipt-001",
                "--status",
                "submitted",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(regress_timeout.returncode, 2)
        self.assertEqual(json.loads(regress_timeout.stdout)["stop_reason"], "RECEIPT_CONFLICT")

        # 3) 已 ingested 后：
        #    (a) 同摘要再次 ingest 幂等返回，不覆写已落盘文件、不降级状态、不重复上传 Frame；
        #    (b) 不同摘要或冲突 conversation_id 明确拒绝 RECEIPT_CONFLICT，文件与终态保持不变；
        #    (c) record-receipt 严禁将已入库终态倒退回 submitted / timeout_unknown。
        ing1 = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--task-id",
                    tid,
                    "--file",
                    str(self.sample_mp4),
                    "--frame-url",
                    self.frame_server.url,
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        self.assertEqual(ing1["status"], "ingested")
        self.assertFalse(ing1["replayed"])
        dest_path = pathlib.Path(ing1["local_file"])
        orig_mtime_ns = dest_path.stat().st_mtime_ns
        orig_bytes = dest_path.read_bytes()
        uploads_before = len(self.frame_server.uploads)

        ing_replay = json.loads(
            subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--task-id",
                    tid,
                    "--file",
                    str(self.sample_mp4),
                    "--frame-url",
                    self.frame_server.url,
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )["result"]
        self.assertTrue(ing_replay["replayed"])
        self.assertEqual(ing_replay["status"], "ingested")
        self.assertEqual(dest_path.stat().st_mtime_ns, orig_mtime_ns)
        self.assertEqual(len(self.frame_server.uploads), uploads_before)

        # 生成另一份不同摘要的有效 MP4
        alt_mp4 = self.assets / "sample_alt.mp4"
        alt_mp4.write_bytes(self.sample_mp4.read_bytes() + b"\x00\x00\x00\x08free")
        diff_ing = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "ingest",
                "--state-dir",
                str(self.state_dir),
                "--channel",
                "flow_video",
                "--task-id",
                tid,
                "--file",
                str(alt_mp4),
                "--frame-url",
                self.frame_server.url,
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(diff_ing.returncode, 2, diff_ing.stdout + diff_ing.stderr)
        self.assertEqual(json.loads(diff_ing.stdout)["stop_reason"], "RECEIPT_CONFLICT")
        self.assertEqual(dest_path.read_bytes(), orig_bytes)

        term_rec = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "record-receipt",
                "--state-dir",
                str(self.state_dir),
                "--task-id",
                tid,
                "--external-id",
                "ext-receipt-001",
                "--status",
                "timeout_unknown",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(term_rec.returncode, 2)
        self.assertEqual(json.loads(term_rec.stdout)["stop_reason"], "TERMINAL_STATE_IMMUTABLE")

        # 确认状态仍稳固为 ingested
        st = json.loads(
            subprocess.run(
                [sys.executable, str(FLOW_P0_CLI), "status", "--state-dir", str(self.state_dir)],
                capture_output=True,
                text=True,
                env=self._env(),
                check=True,
            ).stdout
        )
        matched = [row for row in st["flow_video"] if row["task_id"] == tid]
        self.assertEqual(len(matched), 1)
        self.assertEqual(matched[0]["status"], "ingested")

        # 4) 并发双进程正常重复启动同一业务键：经排他锁互斥，必须恰好 1 个放行、1 个以 RECEIPT_PENDING_RECOVERY 拦住
        race_cmd = [
            sys.executable,
            str(FLOW_P0_CLI),
            "begin",
            "--state-dir",
            str(self.state_dir),
            "--channel",
            "flow_music",
            "--prompt",
            "Concurrent duplicate submit race test",
            "--auth-state",
            "signed_in",
            "--region-state",
            "supported",
            "--capability-state",
            "available",
            "--observed-quote",
            "5",
            "--max-credits",
            "10",
            "--mark-submitted",
            "--conversation-id",
            "conv_p0_race",
        ]
        procs = [
            subprocess.Popen(race_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self._env())
            for _ in range(2)
        ]
        results = [(p.communicate(), p.returncode) for p in procs]
        codes = sorted(rc for _, rc in results)
        self.assertEqual(codes, [0, 2], f"Expected exactly one winner (0) and one blocked (2), got: {results}")
        blocked_out = [out for (out, _), rc in results if rc == 2][0]
        self.assertEqual(json.loads(blocked_out)["stop_reason"], "RECEIPT_PENDING_RECOVERY")

        # 5) 手输非法 task_id（路径穿越/多段路径）在 begin/record-receipt/ingest 均明确拒绝；0 额度合法，负数/非有限数拒绝
        for bad_tid in ("../escape", "/tmp/abs", "nested/id", "has space"):
            for sub_cmd in (
                [
                    "begin", "--state-dir", str(self.state_dir), "--channel", "flow_video",
                    "--prompt", "Path safety check", "--auth-state", "signed_in",
                    "--region-state", "supported", "--capability-state", "available",
                    "--observed-quote", "1", "--task-id", bad_tid,
                ],
                [
                    "record-receipt", "--state-dir", str(self.state_dir),
                    "--task-id", bad_tid, "--external-id", "ext-bad",
                ],
                [
                    "ingest", "--state-dir", str(self.state_dir), "--channel", "flow_video",
                    "--task-id", bad_tid, "--file", str(self.sample_mp4),
                ],
            ):
                p_bad = subprocess.run(
                    [sys.executable, str(FLOW_P0_CLI), *sub_cmd],
                    capture_output=True,
                    text=True,
                    env=self._env(),
                    check=False,
                )
                self.assertEqual(p_bad.returncode, 1, f"Expected bad task_id {bad_tid!r} rejected on {sub_cmd[0]}")

        zero_ok = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "begin",
                "--state-dir",
                str(self.state_dir),
                "--channel",
                "flow_music",
                "--prompt",
                "Zero credit promo quote check",
                "--auth-state",
                "signed_in",
                "--region-state",
                "supported",
                "--capability-state",
                "available",
                "--observed-quote",
                "0",
                "--max-credits",
                "0",
                "--observed-balance",
                "0",
            ],
            capture_output=True,
            text=True,
            env=self._env(),
            check=False,
        )
        self.assertEqual(zero_ok.returncode, 0, zero_ok.stdout + zero_ok.stderr)
        self.assertEqual(json.loads(zero_ok.stdout)["result"]["external_meta"]["observed_quote"], 0)

        for bad_num_args in (
            ["--observed-quote", "-1"],
            ["--observed-quote", "1", "--max-credits", "-1"],
            ["--observed-quote", "1", "--observed-balance", "-0.5"],
            ["--observed-quote", "1", "--observed-balance", "nan"],
            ["--observed-quote", "1", "--observed-balance", "inf"],
        ):
            p_num = subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "begin",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--prompt",
                    "Numeric boundary check",
                    "--auth-state",
                    "signed_in",
                    "--region-state",
                    "supported",
                    "--capability-state",
                    "available",
                    *bad_num_args,
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=False,
            )
            self.assertEqual(p_num.returncode, 1, f"Expected numeric boundary {bad_num_args} rejected")

        for bad_delta in ("-1", "nan", "inf"):
            p_delta = subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_music",
                    "--file",
                    str(self.sample_wav),
                    "--observed-credits-delta",
                    bad_delta,
                ],
                capture_output=True,
                text=True,
                env=self._env(),
                check=False,
            )
            self.assertEqual(p_delta.returncode, 1, f"Expected bad delta {bad_delta} rejected")

    def test_05_frame_contract_receipt_replay_url_gate_and_skill_docs(self) -> None:
        no_url_env = self._env()
        no_url_env.pop("FRAME_BASE_URL", None)
        no_url_env.pop("FRAME_UI_ORIGIN", None)

        # 1) 有会话要 HTTP 导入但缺显式 FRAME_BASE_URL / --frame-url -> 明确失败（拒绝读取旧凭据文件或静默回退 localhost:4318）
        stale_creds_file = self.root / "legacy_creds.env"
        stale_creds_file.write_text(f'FRAME_BASE_URL="{self.frame_server.url}"\n', encoding="utf-8")
        os.chmod(stale_creds_file, 0o600)
        no_url_with_stale_creds_env = dict(no_url_env)
        no_url_with_stale_creds_env["ULTRA_MEDIA_CREDENTIALS_FILE"] = str(stale_creds_file)
        for test_env in (no_url_env, no_url_with_stale_creds_env):
            no_url_ing = subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--conversation-id",
                    "conv_p0_need_url",
                    "--file",
                    str(self.sample_mp4),
                ],
                capture_output=True,
                text=True,
                env=test_env,
                check=False,
            )
            self.assertEqual(no_url_ing.returncode, 2, no_url_ing.stdout + no_url_ing.stderr)
            self.assertEqual(json.loads(no_url_ing.stdout)["stop_reason"], "FRAME_URL_REQUIRED")

        # 非环回明文 http 与带账号口令的 URL 必须拒绝
        for bad_url in ("http://frame.example.com", "https://user:pass@frame.example.com"):
            bad = subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    "flow_video",
                    "--conversation-id",
                    "conv_p0_bad_url",
                    "--file",
                    str(self.sample_mp4),
                    "--frame-url",
                    bad_url,
                ],
                capture_output=True,
                text=True,
                env=no_url_env,
                check=False,
            )
            self.assertEqual(bad.returncode, 1, f"Expected rejected Frame URL {bad_url}")

        # 纯本地下载校验（无 conversation_id）保留原行为，不要求 FRAME_BASE_URL
        local_only = subprocess.run(
            [
                sys.executable,
                str(FLOW_P0_CLI),
                "ingest",
                "--state-dir",
                str(self.state_dir),
                "--channel",
                "flow_video",
                "--task-id",
                "fvid-local-only-01",
                "--file",
                str(self.sample_mp4),
            ],
            capture_output=True,
            text=True,
            env=no_url_env,
            check=False,
        )
        self.assertEqual(local_only.returncode, 0, local_only.stdout + local_only.stderr)
        self.assertEqual(json.loads(local_only.stdout)["result"]["status"], "downloaded")

        # 2) 对齐真实 Frame `UploadReceipt.conversation.id` 合约：音视频双通道 201 上传、同回执重放与跨会话冲突
        self.frame_server.require_auth = True
        self.frame_server.expected_username = "p0_admin"
        secret_pw = "S3cr3t-P0-Env-Only!"
        self.frame_server.expected_password = secret_pw
        auth_env = self._env(
            FRAME_BASE_URL=self.frame_server.url,
            FRAME_UI_ORIGIN=self.frame_server.url,
            FRAME_USERNAME="p0_admin",
            FRAME_PASSWORD=secret_pw,
        )

        for channel, media_path, conv_id, other_conv_id, delta in (
            ("flow_video", self.sample_mp4, "conv_p0_vid_real_id", "conv_p0_vid_other", "12"),
            ("flow_music", self.sample_wav, "conv_p0_mus_real_id", "conv_p0_mus_other", "5"),
        ):
            # begin 不带 --conversation-id，使任务会话归属完全由真实 frame_receipt["conversation"]["id"] 绑定
            beg = json.loads(
                subprocess.run(
                    [
                        sys.executable,
                        str(FLOW_P0_CLI),
                        "begin",
                        "--state-dir",
                        str(self.state_dir),
                        "--channel",
                        channel,
                        "--prompt",
                        f"Real contract conversation.id check {channel}",
                        "--auth-state",
                        "signed_in",
                        "--region-state",
                        "supported",
                        "--capability-state",
                        "available",
                        "--observed-quote",
                        delta,
                        "--max-credits",
                        "20",
                        "--mark-submitted",
                    ],
                    capture_output=True,
                    text=True,
                    env=no_url_env,
                    check=True,
                ).stdout
            )["result"]
            tid = beg["task_id"]

            uploads_before = len(self.frame_server.uploads)
            ing1 = subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    channel,
                    "--task-id",
                    tid,
                    "--conversation-id",
                    conv_id,
                    "--file",
                    str(media_path),
                    "--observed-credits-delta",
                    delta,
                ],
                capture_output=True,
                text=True,
                env=auth_env,
                check=False,
            )
            self.assertEqual(ing1.returncode, 0, ing1.stdout + ing1.stderr)
            self.assertNotIn(secret_pw, ing1.stdout + ing1.stderr)
            res1 = json.loads(ing1.stdout)["result"]
            self.assertEqual(res1["status"], "ingested")
            self.assertFalse(res1["replayed"])
            self.assertEqual(res1["frame_receipt"]["conversation"]["id"], conv_id)
            self.assertNotIn("conversationId", res1["frame_receipt"]["conversation"])
            self.assertEqual(len(self.frame_server.uploads), uploads_before + 1)

            # 同回执重放（含显式同 conversation-id 与省略 conversation-id）：必须返回同一回执，无 KeyError，无二次上传
            for replay_extra in (["--conversation-id", conv_id], []):
                rep = subprocess.run(
                    [
                        sys.executable,
                        str(FLOW_P0_CLI),
                        "ingest",
                        "--state-dir",
                        str(self.state_dir),
                        "--channel",
                        channel,
                        "--task-id",
                        tid,
                        *replay_extra,
                        "--file",
                        str(media_path),
                    ],
                    capture_output=True,
                    text=True,
                    env=auth_env,
                    check=False,
                )
                self.assertEqual(rep.returncode, 0, rep.stdout + rep.stderr)
                res_rep = json.loads(rep.stdout)["result"]
                self.assertTrue(res_rep["replayed"])
                self.assertEqual(res_rep["status"], "ingested")
                self.assertEqual(res_rep["frame_receipt"], res1["frame_receipt"])
                self.assertEqual(len(self.frame_server.uploads), uploads_before + 1)

            # 跨会话冲突：以不同 --conversation-id 重放已绑定 conversation.id 的任务必须返回 RECEIPT_CONFLICT
            conflict = subprocess.run(
                [
                    sys.executable,
                    str(FLOW_P0_CLI),
                    "ingest",
                    "--state-dir",
                    str(self.state_dir),
                    "--channel",
                    channel,
                    "--task-id",
                    tid,
                    "--conversation-id",
                    other_conv_id,
                    "--file",
                    str(media_path),
                ],
                capture_output=True,
                text=True,
                env=auth_env,
                check=False,
            )
            self.assertEqual(conflict.returncode, 2, conflict.stdout + conflict.stderr)
            self.assertEqual(json.loads(conflict.stdout)["stop_reason"], "RECEIPT_CONFLICT")

        self.assertNotIn(secret_pw.encode("utf-8"), (self.state_dir / "tasks.db").read_bytes())

        # 3) 审计 #7 与 #5 文档契约校验
        for skill_name in ("flow-video", "flow-music"):
            skill_md = REPO_ROOT / ".agents" / "skills" / skill_name / "SKILL.md"
            text = skill_md.read_text(encoding="utf-8")
            self.assertIn("docker/flow-browser.md", text)
            self.assertIn("scripts/flow_browser_p0.py", text)
            self.assertIn("scripts/flow_browser_login.sh", text)
            self.assertIn("cloud-1", text)
            self.assertIn("/api/health", text)
            self.assertNotIn("sw flow create", text)
            self.assertNotIn("ultra-1,ultra-2", text)
            if skill_name == "flow-music":
                self.assertIn("https://support.google.com/flow/answer/17083868?hl=en", text)
            for rel_link in re.findall(r"\]\((\.\.?/[^)]+)\)", text):
                self.assertTrue((skill_md.parent / rel_link).resolve().is_file(), f"Broken link {rel_link} in {skill_md}")

        doc_text = (REPO_ROOT / "docker" / "flow-browser.md").read_text(encoding="utf-8")
        self.assertIn("/api/health", doc_text)
        self.assertIn("product=frame", doc_text)
        self.assertIn("FRAME_UI_ORIGIN", doc_text)
        self.assertIn("AGENT_FLOW_BROWSER_SOCKET", doc_text)
        self.assertIn("Omni 1.2 Flash", doc_text)
        self.assertNotIn("FRAME_PASSWORD=", doc_text)
        self.assertNotIn("--password-stdin", doc_text)
        self.assertNotIn("--env-file", doc_text)
        self.assertNotIn("--local-only", doc_text)

    def test_06_ui_driver_typed_contract_settings_model_gate_and_receipt_bound_download(self) -> None:
        import shutil
        from scripts import flow_browser_api as api
        from scripts import flow_browser_contract as contract
        from scripts import flow_browser_ui as ui
        from scripts.ultra_media_common import TaskLedger, sha256_file

        # 1) 唯一内部类型契约校验：全部共享自 scripts.flow_browser_contract，无重复协议/异常类，__main__ 启动亦不分裂
        for removed_symbol in ("FlowUiError", "FlowBrowserUiProtocol", "create_production_ui_driver"):
            self.assertFalse(hasattr(ui, removed_symbol), f"Obsolete symbol {removed_symbol} must not exist")
        for shared_symbol in (
            "UiDriverError",
            "UiQuoteRequest",
            "UiQuoteResult",
            "UiSubmitRequest",
            "UiQueryRequest",
            "UiCancelRequest",
            "UiTaskResult",
            "FlowUiDriver",
        ):
            self.assertIs(getattr(ui, shared_symbol), getattr(contract, shared_symbol), shared_symbol)
            self.assertIs(getattr(api, shared_symbol), getattr(contract, shared_symbol), shared_symbol)

        prod_driver = api.load_real_ui_driver(
            state_dir=self.state_dir / "prod_state",
            media_root=self.state_dir / "prod_media",
            profile="cloud-1",
        )
        self.assertIsInstance(prod_driver, ui.OfficialFlowUiDriver)
        self.assertEqual(
            prod_driver._urls,
            {"flow_video": "https://flow.google.com/", "flow_music": "https://www.flowmusic.app/"},
        )

        # 子进程模拟 `python3 scripts/flow_browser_api.py` 以 __main__ 身份运行并导入 flow_browser_ui，验证无双重模块分裂
        main_identity_check = subprocess.run(
            [
                sys.executable,
                "-c",
                (
                    "import importlib.util, pathlib, sys\n"
                    f"api_path = pathlib.Path({str(REPO_ROOT / 'scripts' / 'flow_browser_api.py')!r})\n"
                    "sys.path.insert(0, str(api_path.parent))\n"
                    "sys.argv = [str(api_path)]\n"
                    "spec = importlib.util.spec_from_file_location('__main__', str(api_path))\n"
                    "main_mod = importlib.util.module_from_spec(spec)\n"
                    "old_main = sys.modules['__main__']\n"
                    "sys.modules['__main__'] = main_mod\n"
                    "try:\n"
                    "    try:\n"
                    "        spec.loader.exec_module(main_mod)\n"
                    "    except SystemExit:\n"
                    "        pass\n"
                    "    import flow_browser_ui as ui_loaded\n"
                    "    from scripts import flow_browser_ui as pkg_ui\n"
                    "    assert ui_loaded is pkg_ui\n"
                    "    assert ui_loaded.UiDriverError is main_mod.UiDriverError\n"
                    "    assert ui_loaded.UiTaskResult is main_mod.UiTaskResult\n"
                    "finally:\n"
                    "    sys.modules['__main__'] = old_main\n"
                    "print('IDENTITY_OK')\n"
                ),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("IDENTITY_OK", main_identity_check.stdout)

        # 2) 登录墙、月度约数（“约 6000 首”）、退役模型（Veo 3.1 / Omni 1.1）与 Lite 冒充拦截
        with self.assertRaises(api.UiDriverError) as auth_err:
            ui.extract_verifiable_quote(
                {
                    "address_url": "https://accounts.google.com/v3/signin/identifier",
                    "texts": ["Sign in", "to continue to Flow"],
                    "controls": [],
                },
                channel="flow_video",
                model_id="omni-flash-1.2",
            )
        self.assertEqual((auth_err.exception.code, auth_err.exception.not_submitted), ("AUTH_REQUIRED", True))

        with self.assertRaises(api.UiDriverError) as bundle_err:
            ui.extract_verifiable_quote(
                {
                    "address_url": "https://www.flowmusic.app/",
                    "texts": ["Model: Lyria 3 Pro", "AI Ultra plan includes ~6000 songs per month", "Create"],
                    "controls": [
                        {"index": 0, "role": "entry", "name": "Describe your music", "states": ["enabled", "sensitive"]},
                        {"index": 1, "role": "button", "name": "Create", "states": ["enabled", "sensitive"]},
                    ],
                },
                channel="flow_music",
                model_id="flow-lyria",
            )
        self.assertEqual((bundle_err.exception.code, bundle_err.exception.not_submitted), ("QUOTE_UNAVAILABLE", True))

        for retired_id in ("veo-3.1-quality", "veo-3.1-fast", "omni-1.1", "omni-flash-1.2-lite"):
            with self.assertRaises(api.UiDriverError) as ret_err:
                ui.resolve_target_model_labels("flow_video", retired_id)
            self.assertEqual((ret_err.exception.code, ret_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

        with self.assertRaises(api.UiDriverError) as lite_spoof_err:
            ui.extract_verifiable_quote(
                {
                    "address_url": "https://flow.google.com/",
                    "texts": ["Active Model: Omni Flash 1.2 Lite", "Balance: 500 credits"],
                    "controls": [
                        {"index": 0, "role": "entry", "name": "Prompt", "states": ["enabled", "sensitive"]},
                        {"index": 1, "role": "button", "name": "Generate 5 credits", "states": ["enabled", "sensitive"]},
                    ],
                },
                channel="flow_video",
                model_id="omni-flash-1.2",
            )
        self.assertEqual((lite_spoof_err.exception.code, lite_spoof_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

        # 3) 展开 Settings 选中 Omni Flash 1.2 + 原回执绑定下载进 req.output_dir（严禁拿 ~/Downloads 最近文件冒充原回执）
        sw_home = self.root / "ui_sw_home"
        browser_dl = sw_home / "downloads"
        browser_dl.mkdir(parents=True, exist_ok=True)
        # 在浏览器默认下载目录预埋一个时间戳更新的无关文件，证明驱动绝不会把它误认作当前任务成品
        unrelated_mp4 = browser_dl / "zz_unrelated_latest.mp4"
        shutil.copy2(self.sample_mp4, unrelated_mp4)

        ui_state_dir = self.root / "ui_state"
        ui_media_root = self.root / "ui_media"
        drv = ui.OfficialFlowUiDriver(
            state_dir=ui_state_dir,
            media_root=ui_media_root,
            profile="cloud-1",
            home_override=str(sw_home),
            channel_urls={"flow_video": "http://synth.local/video", "flow_music": "http://synth.local/music"},
        )

        sim = {
            "settings_open": False,
            "model": "Omni Lite",
            "prompt": "",
            "submitted_cards": [
                # 页面上已有一张旧任务完成卡（带可下载按钮），验证新任务绝不会误点旧卡下载
                {"card_id": "vid-old-000", "ready": True, "wrong_bytes": True},
            ],
            "generate_clicks": 0,
            "old_card_dl_clicks": 0,
            "new_card_dl_clicks": 0,
        }

        def fake_snapshot(*, not_submitted: bool) -> dict[str, Any]:
            controls: list[dict[str, Any]] = [
                {"index": 0, "role": "entry", "name": "Address and search bar", "text": "http://synth.local/video", "states": ["enabled", "sensitive"], "bbox": [10, 10, 400, 30]},
                {"index": 1, "role": "entry", "name": "Video prompt", "text": sim["prompt"], "states": ["enabled", "sensitive"], "bbox": [20, 100, 500, 80]},
                {"index": 2, "role": "button", "name": "Settings", "text": "", "states": ["enabled", "sensitive"], "bbox": [20, 200, 90, 32]},
            ]
            texts = [f"Active Model: {sim['model']}", "Balance: 980 credits", "Outputs: 1", "720p", "8s", "16:9"]
            if sim["settings_open"]:
                controls.append({
                    "index": len(controls),
                    "role": "radio button",
                    "name": "Omni Flash 1.2",
                    "text": "",
                    "states": ["enabled", "sensitive", *(["selected"] if sim["model"] == "Omni Flash 1.2" else [])],
                    "bbox": [40, 250, 160, 28],
                })
                texts.append("Omni Flash 1.2")
            cost = 15 if sim["model"] == "Omni Flash 1.2" else 5
            controls.append({
                "index": len(controls),
                "role": "button",
                "name": f"Generate {cost} credits",
                "text": "",
                "states": ["enabled", "sensitive"],
                "bbox": [420, 200, 160, 36],
            })
            cards: list[dict[str, Any]] = []
            for c_item in sim["submitted_cards"]:
                cid = c_item["card_id"]
                c_indices: list[int] = []
                c_texts = [f"task_id:{cid}", "Ready" if c_item["ready"] else "Generating..."]
                if c_item["ready"]:
                    dl_idx = len(controls)
                    controls.append({
                        "index": dl_idx,
                        "role": "button",
                        "name": "Download original MP4",
                        "text": "",
                        "states": ["enabled", "sensitive"],
                        "bbox": [50, 360, 140, 32],
                    })
                    c_indices.append(dl_idx)
                cards.append({"card_id": cid, "name": cid, "texts": c_texts, "control_indices": c_indices})
            if sim["generate_clicks"] > 0:
                texts[1] = "Balance: 965 credits"
            return {
                "ok": True,
                "window_title": "Flow Video",
                "doc_title": "Flow Video",
                "has_document": True,
                "address_url": "http://synth.local/video",
                "file_dialogs": [],
                "texts": texts,
                "controls": controls,
                "cards": cards,
            }

        def fake_click(ctrl: dict[str, Any], *, not_submitted: bool, submitting: bool = False) -> None:
            name = ctrl["name"]
            if name == "Settings":
                sim["settings_open"] = True
            elif name == "Omni Flash 1.2":
                sim["model"] = "Omni Flash 1.2"
            elif name.startswith("Generate "):
                sim["generate_clicks"] += 1
                sim["submitted_cards"].append({"card_id": "vid-new-101", "ready": False, "wrong_bytes": False})
            elif name == "Download original MP4" and ctrl["receipt_id"] == "vid-old-000":
                sim["old_card_dl_clicks"] += 1
            elif name == "Download original MP4" and ctrl["receipt_id"] == "vid-new-101":
                sim["new_card_dl_clicks"] += 1
                fresh_dl = browser_dl / "flow_clip_101.mp4"
                shutil.copy2(self.sample_mp4, fresh_dl)

        def fake_enter_prompt(snap: dict[str, Any], prompt: str) -> dict[str, Any]:
            sim["prompt"] = prompt
            return fake_snapshot(not_submitted=True)

        with (
            mock.patch.object(drv, "_snapshot", side_effect=fake_snapshot),
            mock.patch.object(drv, "_click_control", side_effect=fake_click),
            mock.patch.object(drv, "_enter_prompt", side_effect=fake_enter_prompt),
        ):
            service = api.FlowBrowserApiService(
                ledger=TaskLedger(ui_state_dir / "tasks.db"),
                driver=drv,
                media_root=ui_media_root,
            )
            params = {
                "modelId": "omni-flash-1.2",
                "durationSeconds": 8,
                "aspectRatio": "16:9",
                "resolution": "720p",
                "audioMode": "none",
                "outputCount": 1,
            }
            st_q, quote_payload = service.handle_quote({
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "Sunlit ceramic mug steam in 720p",
                "parameters": params,
                "outputCount": 1,
            })
            self.assertEqual(st_q, 200)
            self.assertEqual(sim["model"], "Omni Flash 1.2")
            self.assertEqual(quote_payload["credits"], 15)
            self.assertEqual(quote_payload["unit"], "flow_video_credits")

            st_sub, sub_payload = service.handle_create_task({
                "attemptId": "att-omni12-001",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "Sunlit ceramic mug steam in 720p",
                "parameters": params,
                "outputCount": 1,
                "quoteId": quote_payload["quoteId"],
                "maxCredits": 15,
                "unit": "flow_video_credits",
            })
            self.assertEqual(st_sub, 202)
            self.assertEqual(sub_payload["state"], "submitted")
            self.assertEqual(sub_payload["taskId"], "vid-new-101")
            self.assertEqual(sim["generate_clicks"], 1)
            self.assertEqual(sim["old_card_dl_clicks"], 0)

            # 即使 ~/Downloads 里早已有 zz_unrelated_latest.mp4，原回执卡尚未完成时 query 仍保持 submitted
            st_poll1, poll1_payload = service.handle_get_task("att-omni12-001")
            self.assertEqual(st_poll1, 200)
            self.assertEqual(poll1_payload["state"], "submitted")
            self.assertEqual(sim["old_card_dl_clicks"], 0)

            # 原回执卡 vid-new-101 变为可下载后，query 只点击 vid-new-101 的下载按钮并搬入 req.output_dir
            sim["submitted_cards"][1]["ready"] = True
            st_poll2, poll2_payload = service.handle_get_task("att-omni12-001")
            self.assertEqual(st_poll2, 200)
            self.assertEqual(poll2_payload["state"], "succeeded")
            self.assertEqual(poll2_payload["creditsQuoted"], 15)
            self.assertNotIn("creditsSpent", poll2_payload)
            self.assertEqual(sim["generate_clicks"], 1)
            self.assertEqual(sim["old_card_dl_clicks"], 0)
            self.assertEqual(sim["new_card_dl_clicks"], 1)
            self.assertEqual(poll2_payload["mediaSha256"], sha256_file(self.sample_mp4))
            # 验证已搬入任务专属 raw/ 目录，而预埋无关文件原封未动
            self.assertTrue(unrelated_mp4.is_file())
            media_path, ctype, media_sha, media_size = service.resolve_verified_media("att-omni12-001")
            self.assertEqual(ctype, "video/mp4")
            self.assertEqual(media_sha, sha256_file(self.sample_mp4))
            self.assertGreater(media_size, 0)
            self.assertTrue(media_path.is_file())

    def test_07_entrypoint_session_restore_launch_url_matrix(self) -> None:
        entrypoint_path = REPO_ROOT / "docker" / "flow-browser-entrypoint.sh"
        default_urls = "https://flow.google.com/ https://www.flowmusic.app/"

        def run_select(
            profile_dir: pathlib.Path,
            *,
            launch_count: int,
            start_urls: str | None,
        ) -> tuple[bool, str, str]:
            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "FLOW_BROWSER_SOURCE_ONLY": "1",
            }
            if start_urls is not None:
                env["FLOW_BROWSER_START_URLS"] = start_urls
            sh_script = (
                f'. "{entrypoint_path}"\n'
                f'PROFILE_DIR="{profile_dir}"\n'
                f"LAUNCH_COUNT={launch_count}\n"
                'if has_saved_session "${PROFILE_DIR}"; then HAS_SESS=1; else HAS_SESS=0; fi\n'
                "select_chromium_launch_urls\n"
                'printf "%s\\n%s\\n%s\\n" "${HAS_SESS}" "${LAUNCH_MODE}" "${LAUNCH_URLS}"\n'
            )
            proc = subprocess.run(
                ["/bin/sh", "-c", sh_script],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = proc.stdout.splitlines()
            while len(lines) < 3:
                lines.append("")
            return lines[0] == "1", lines[1], lines[2]

        # 三类 profile 样本：全新空卷、0 字节 Session_*（不视为已存会话）、北京旧资料卷（Preferences 无 restore_on_startup）
        empty_prof = self.root / "ep_empty"
        empty_prof.mkdir(parents=True)

        zero_prof = self.root / "ep_zero"
        (zero_prof / "Default" / "Sessions").mkdir(parents=True)
        (zero_prof / "Default" / "Sessions" / "Session_13370000").write_bytes(b"")

        legacy_prof = self.root / "ep_legacy_beijing"
        (legacy_prof / "Default" / "Sessions").mkdir(parents=True)
        legacy_prefs = legacy_prof / "Default" / "Preferences"
        legacy_prefs_raw = json.dumps({"profile": {"exit_type": "Normal"}})
        legacy_prefs.write_text(legacy_prefs_raw, encoding="utf-8")
        (legacy_prof / "Default" / "Sessions" / "Session_13370001").write_bytes(b"SNSS\x01\x00\x00\x00")
        (legacy_prof / "Default" / "Sessions" / "Tabs_13370002").write_bytes(b"SNSS\x01\x00\x00\x00")

        # 场景 1：生产默认（unset）+ LAUNCH_COUNT=0 + 无已存会话（空卷与 0 字节 Session_*）-> DEFAULT_START_URLS
        for prof in (empty_prof, zero_prof):
            has_sess, mode, urls = run_select(prof, launch_count=0, start_urls=None)
            self.assertFalse(has_sess, prof)
            self.assertEqual(mode, "initial-default-urls")
            self.assertEqual(urls, default_urls)

        # 场景 2：生产默认（unset）+ 有已存会话（重启或北京旧资料卷升级）-> 空 URL，不篡改 Preferences
        has_sess, mode, urls = run_select(legacy_prof, launch_count=0, start_urls=None)
        self.assertTrue(has_sess)
        self.assertEqual(mode, "restore-session")
        self.assertEqual(urls, "")
        self.assertEqual(legacy_prefs.read_text(encoding="utf-8"), legacy_prefs_raw)

        # 场景 3：容器内重拉（LAUNCH_COUNT >= 1）+ 有已存会话 -> 无论是否设置 FLOW_BROWSER_START_URLS 均纯恢复
        for start_val in (None, "http://flow-cookie-svc:8080/set", ""):
            has_sess, mode, urls = run_select(legacy_prof, launch_count=1, start_urls=start_val)
            self.assertTrue(has_sess)
            self.assertEqual(mode, "restore-session-relaunch")
            self.assertEqual(urls, "")

        # 场景 4：测试显式非空 FLOW_BROWSER_START_URLS + LAUNCH_COUNT=0 + 无已存会话 -> 显式 URL
        has_sess, mode, urls = run_select(empty_prof, launch_count=0, start_urls="http://flow-cookie-svc:8080/set")
        self.assertFalse(has_sess)
        self.assertEqual(mode, "initial-explicit-urls")
        self.assertEqual(urls, "http://flow-cookie-svc:8080/set")

        # 场景 5：测试显式非空 FLOW_BROWSER_START_URLS + LAUNCH_COUNT=0 + 有已存会话 -> 显式 URL
        has_sess, mode, urls = run_select(legacy_prof, launch_count=0, start_urls="http://flow-cookie-svc:8080/check")
        self.assertTrue(has_sess)
        self.assertEqual(mode, "restore-session+explicit-urls")
        self.assertEqual(urls, "http://flow-cookie-svc:8080/check")

        # 场景 6：测试显式空串/纯空白 FLOW_BROWSER_START_URLS -> 纯恢复空 URL
        for prof in (empty_prof, legacy_prof):
            for blank in ("", "   \t  "):
                _, mode, urls = run_select(prof, launch_count=0, start_urls=blank)
                self.assertEqual(mode, "restore-session-empty-urls")
                self.assertEqual(urls, "")

        # 场景 7：LAUNCH_COUNT >= 1 且仍无已存会话 -> 显式按显式值，未设按 DEFAULT_START_URLS
        _, mode_7a, urls_7a = run_select(empty_prof, launch_count=1, start_urls=None)
        self.assertEqual((mode_7a, urls_7a), ("initial-default-urls", default_urls))
        _, mode_7b, urls_7b = run_select(empty_prof, launch_count=1, start_urls="http://test.local/retry")
        self.assertEqual((mode_7b, urls_7b), ("initial-explicit-urls", "http://test.local/retry"))
        _, mode_7c, urls_7c = run_select(empty_prof, launch_count=1, start_urls="")
        self.assertEqual((mode_7c, urls_7c), ("restore-session-empty-urls", ""))

    def test_08_atspi_timeout_auth_gate_and_mock_tree_parity(self) -> None:
        import types
        from scripts import flow_browser_ui as ui

        # 1) _run_atspi 超时与坏 JSON 边界翻译（not_submitted=True / False 均准确映射到 BROWSER_UNAVAILABLE）
        sw_home = self.root / "atspi_sw_home"
        drv_default = ui.OfficialFlowUiDriver(
            state_dir=self.root / "atspi_state_def",
            media_root=self.root / "atspi_media_def",
            home_override=str(sw_home),
        )
        self.assertEqual(drv_default._atspi_timeout_s, 20.0)

        drv = ui.OfficialFlowUiDriver(
            state_dir=self.root / "atspi_state",
            media_root=self.root / "atspi_media",
            home_override=str(sw_home),
            atspi_timeout_s=3.5,
        )
        self.assertEqual(drv._atspi_timeout_s, 3.5)

        seen_timeouts: list[float] = []

        def fake_timeout(*_args: Any, **kwargs: Any) -> Any:
            seen_timeouts.append(kwargs["timeout"])
            raise subprocess.TimeoutExpired(cmd=["/usr/bin/python3"], timeout=kwargs["timeout"])

        with mock.patch.object(ui.subprocess, "run", side_effect=fake_timeout):
            for not_sub in (True, False):
                with self.assertRaises(ui.UiDriverError) as err_ctx:
                    drv._run_atspi("snapshot", not_submitted=not_sub)
                self.assertEqual((err_ctx.exception.code, err_ctx.exception.not_submitted), ("BROWSER_UNAVAILABLE", not_sub))
        self.assertEqual(seen_timeouts, [3.5, 3.5])

        bad_json_proc = subprocess.CompletedProcess(args=[], returncode=0, stdout="not-json-output\n", stderr="")
        with mock.patch.object(ui.subprocess, "run", return_value=bad_json_proc):
            for not_sub in (True, False):
                with self.assertRaises(ui.UiDriverError) as err_ctx:
                    drv._run_atspi("snapshot", not_submitted=not_sub)
                self.assertEqual((err_ctx.exception.code, err_ctx.exception.not_submitted), ("BROWSER_UNAVAILABLE", not_sub))

        # 2) check_auth_and_region_gates：`Create with Google Flow` 落地页无 prompt -> AUTH_REQUIRED；有 prompt 创作页不误判
        landing_snap = {
            "address_url": "https://flow.google.com/",
            "texts": ["Flow", "AI filmmaking tool", "Create with Google Flow"],
            "controls": [
                {"index": 0, "role": "button", "name": "Create with Google Flow", "text": "", "states": ["enabled", "sensitive"]},
            ],
        }
        for not_sub in (True, False):
            with self.assertRaises(ui.UiDriverError) as auth_ctx:
                ui.check_auth_and_region_gates(landing_snap, not_submitted=not_sub)
            self.assertEqual((auth_ctx.exception.code, auth_ctx.exception.not_submitted), ("AUTH_REQUIRED", not_sub))

        composer_snap = {
            "address_url": "https://flow.google.com/",
            "texts": ["Flow", "Create with Google Flow", "Active Model: Omni Flash 1.2"],
            "controls": [
                {"index": 0, "role": "link", "name": "Create with Google Flow", "text": "", "states": ["enabled", "sensitive"]},
                {"index": 1, "role": "entry", "name": "Video prompt", "text": "", "states": ["enabled", "sensitive"]},
            ],
        }
        ui.check_auth_and_region_gates(composer_snap, not_submitted=True)

        # 3) 离线模拟无障碍树：直接执行真实 _ATSPI_HELPER_SCRIPT，验证 snapshot 与 act 索引严格一致、
        #    非 showing 文档跳过、分段 static 拼接报价解析及 IPC 剪枝/早停快路径。
        action_log: list[tuple[str, str]] = []

        class _FakeExtents:
            def __init__(self, bbox: list[int]) -> None:
                self.x, self.y, self.width, self.height = bbox

        class _FakeStateSet:
            def __init__(self, states: list[str]) -> None:
                self._states = list(states)

            def getStates(self) -> list[str]:  # noqa: N802
                return list(self._states)

        class _FakeTextIface:
            def __init__(self, text: str) -> None:
                self._text = text
                self.characterCount = len(text)

            def getText(self, start: int, end: int) -> str:  # noqa: N802
                return self._text[start:end]

        class _FakeComponentIface:
            def __init__(self, node: FakeAcc) -> None:
                self._node = node

            def getExtents(self, _coord_type: int) -> _FakeExtents:  # noqa: N802
                self._node.calls["getExtents"] += 1
                return _FakeExtents(self._node.bbox)

            def grabFocus(self) -> bool:  # noqa: N802
                action_log.append(("focus", self._node.name))
                return True

        class _FakeActionIface:
            def __init__(self, node: FakeAcc) -> None:
                self._node = node
                self.nActions = len(node.actions)

            def getName(self, idx: int) -> str:  # noqa: N802
                return self._node.actions[idx]

            def doAction(self, idx: int) -> bool:  # noqa: N802
                action_log.append((self.getName(idx), self._node.name))
                return True

        class FakeAcc:
            def __init__(
                self,
                role: str,
                name: str = "",
                *,
                description: str = "",
                text: str = "",
                states: list[str] | None = None,
                bbox: list[int] | None = None,
                attrs: list[str] | None = None,
                children: list[FakeAcc] | None = None,
            ) -> None:
                self.actions = ("click",)
                self._role = role
                self.name = name
                self.description = description
                self._text = text
                self._states = list(states or [])
                self.bbox = list(bbox or [0, 0, 0, 0])
                self._attrs = list(attrs or [])
                self._children = list(children or [])
                self.calls: dict[str, int] = {
                    "getRoleName": 0,
                    "getState": 0,
                    "queryText": 0,
                    "getAttributes": 0,
                    "getExtents": 0,
                    "childCount": 0,
                }

            def reset_calls(self) -> None:
                for k in self.calls:
                    self.calls[k] = 0
                for c in self._children:
                    c.reset_calls()

            @property
            def childCount(self) -> int:  # noqa: N802
                self.calls["childCount"] += 1
                return len(self._children)

            def getChildAtIndex(self, idx: int) -> FakeAcc:  # noqa: N802
                return self._children[idx]

            def getRoleName(self) -> str:  # noqa: N802
                self.calls["getRoleName"] += 1
                return self._role

            def getState(self) -> _FakeStateSet:  # noqa: N802
                self.calls["getState"] += 1
                return _FakeStateSet(self._states)

            def queryText(self) -> _FakeTextIface:  # noqa: N802
                self.calls["queryText"] += 1
                return _FakeTextIface(self._text)

            def queryComponent(self) -> _FakeComponentIface:  # noqa: N802
                return _FakeComponentIface(self)

            def queryAction(self) -> _FakeActionIface:  # noqa: N802
                return _FakeActionIface(self)

            def getAttributes(self) -> list[str]:  # noqa: N802
                self.calls["getAttributes"] += 1
                return list(self._attrs)

        # 构造模拟树：Chrome 外框叶节点 + 地址栏 + 非 showing 隐藏标签文档 + showing 活动文档（含分段 static 报价与延迟 attrs 卡片）
        chrome_back_btn = FakeAcc("push button", "Back", states=["enabled"])
        chrome_tab_1 = FakeAcc("page tab", "Tab 1", states=["enabled"])
        addr_bar = FakeAcc(
            "entry",
            "Address and search bar",
            text="https://flow.google.com/",
            states=["enabled", "sensitive"],
            bbox=[10, 10, 600, 32],
        )

        hidden_doc = FakeAcc(
            "document web",
            "Hidden Tab",
            states=["enabled"],  # 无 showing：必须被 snapshot 与 act 共同跳过
            children=[
                FakeAcc("paragraph", text="Sign in to continue"),
                FakeAcc("button", "Sign in", states=["enabled", "sensitive"], bbox=[1, 1, 50, 20]),
                FakeAcc("button", "Generate 999 credits", states=["enabled", "sensitive"], bbox=[1, 30, 80, 20]),
            ],
        )

        split_st_1 = FakeAcc("static", "Generate ")
        split_st_2 = FakeAcc("static", "15")
        split_st_3 = FakeAcc("static", " credits")
        split_quote_div = FakeAcc("section", children=[split_st_1, split_st_2, split_st_3])

        # 两个相邻 section 不得跨 div 拼接（避免 "Active Model: Omni Flash 1.2" 与 "Note: Lite retired" 混为一行）
        model_div = FakeAcc("section", children=[FakeAcc("static", "Active Model: Omni Flash 1.2")])
        unrelated_lite_div = FakeAcc("section", children=[FakeAcc("static", "Note: Lite retired")])
        plain_nested_div = FakeAcc(
            "section",
            children=[FakeAcc("section", children=[FakeAcc("static", "Decorative banner")])],
        )

        ctrl_prompt = FakeAcc("entry", "Video prompt", states=["enabled", "sensitive"], bbox=[20, 100, 400, 60])
        ctrl_settings = FakeAcc("button", "Settings", states=["enabled", "sensitive"], bbox=[20, 180, 100, 32])
        ctrl_generate = FakeAcc("push button", "Generate", states=["enabled", "sensitive"], bbox=[200, 180, 120, 36])
        ctrl_download = FakeAcc("button", "Download MP4", states=["enabled", "sensitive"], bbox=[50, 300, 140, 32])
        card_article = FakeAcc(
            "article",
            attrs=["data-task-id:vid-card-42"],
            children=[
                FakeAcc("paragraph", text="Ready"),
                ctrl_download,
            ],
        )

        active_doc = FakeAcc(
            "document web",
            "Flow Video",
            states=["enabled", "showing"],
            children=[
                model_div,
                unrelated_lite_div,
                FakeAcc("paragraph", text="Balance: 980 credits"),
                split_quote_div,
                plain_nested_div,
                ctrl_prompt,
                ctrl_settings,
                ctrl_generate,
                card_article,
            ],
        )

        win = FakeAcc(
            "frame",
            "Flow Video - Chromium",
            states=["active"],
            children=[
                FakeAcc("tool bar", children=[chrome_back_btn, chrome_tab_1, addr_bar]),
                FakeAcc("panel", children=[hidden_doc, active_doc]),
            ],
        )
        app = FakeAcc("application", "chromium", children=[win])
        desktop = FakeAcc("desktop frame", "main", children=[app])

        fake_pyatspi = types.ModuleType("pyatspi")
        fake_pyatspi.DESKTOP_COORDS = 0
        fake_pyatspi.stateToString = lambda s: str(s)
        fake_pyatspi.Registry = types.SimpleNamespace(getDesktop=lambda _idx: desktop)

        def run_helper(*helper_args: str) -> tuple[int, dict[str, Any]]:
            out_buf = io.StringIO()
            ns: dict[str, Any] = {"__name__": "__main__"}
            with (
                mock.patch.dict(sys.modules, {
                    "pyatspi": fake_pyatspi,
                    "gi.repository": types.SimpleNamespace(GLib=types.SimpleNamespace(Error=OSError)),
                }),
                mock.patch.object(sys, "argv", ["helper.py", *helper_args]),
                contextlib.redirect_stdout(out_buf),
            ):
                rc = 0
                try:
                    exec(compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec"), ns)
                except SystemExit as exc:
                    rc = int(exc.code) if isinstance(exc.code, int) else 1
            return rc, json.loads(out_buf.getvalue().strip())

        # (a) snapshot 验证：非 showing 文档跳过、分段 static 拼接、报价可解析、卡片延迟 attrs 生效、IPC 剪枝生效
        desktop.reset_calls()
        rc_snap, snap = run_helper("snapshot")
        self.assertEqual(rc_snap, 0, snap)
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["address_url"], "https://flow.google.com/")
        self.assertNotIn("Sign in to continue", snap["texts"])
        self.assertNotIn("Generate 999 credits", snap["texts"])
        self.assertIn("Generate 15 credits", snap["texts"])
        self.assertEqual(
            [c["name"] for c in snap["controls"]],
            ["Video prompt", "Settings", "Generate", "Download MP4"],
        )
        self.assertEqual([c["index"] for c in snap["controls"]], [0, 1, 2, 3])
        self.assertEqual(len(snap["cards"]), 1)
        self.assertEqual(snap["cards"][0]["card_id"], "vid-card-42")
        self.assertEqual(snap["cards"][0]["control_indices"], [3])

        quote_parsed = ui.extract_verifiable_quote(snap, channel="flow_video", model_id="omni-flash-1.2")
        self.assertEqual(quote_parsed["credits"], 15)
        self.assertEqual(quote_parsed["observed_balance"], 980)

        # 验证关键 D-Bus IPC 剪枝真正生效
        self.assertEqual(chrome_back_btn.calls["getState"], 0)
        self.assertEqual(chrome_back_btn.calls["queryText"], 0)
        self.assertEqual(chrome_back_btn.calls["getAttributes"], 0)
        self.assertEqual(chrome_tab_1.calls["getState"], 0)
        self.assertEqual(split_st_1.calls["queryText"], 0)
        self.assertEqual(split_st_2.calls["queryText"], 0)
        self.assertEqual(split_st_3.calls["queryText"], 0)
        self.assertEqual(plain_nested_div.calls["getState"], 0)
        self.assertEqual(plain_nested_div.calls["queryText"], 0)
        self.assertEqual(plain_nested_div.calls["getAttributes"], 1)
        self.assertEqual(card_article.calls["getAttributes"], 1)

        # (b) act 快路径与 snapshot 控件索引严格一一对应 + 早停不遍历后续控件
        expected_targets = [
            (0, "Video prompt", [20, 100, 400, 60]),
            (1, "Settings", [20, 180, 100, 32]),
            (2, "Generate", [200, 180, 120, 36]),
            (3, "Download MP4", [50, 300, 140, 32]),
        ]
        for idx, exp_name, exp_bbox in expected_targets:
            action_log.clear()
            desktop.reset_calls()
            rc_act, act_res = run_helper("act", str(idx), "click")
            self.assertEqual(rc_act, 0, act_res)
            self.assertTrue(act_res["ok"] and act_res["do_action"])
            self.assertEqual(act_res["bbox"], exp_bbox)
            self.assertEqual(action_log, [("click", exp_name)])
            if idx == 0:
                self.assertEqual(ctrl_settings.calls["getRoleName"], 0)
                self.assertEqual(ctrl_download.calls["getExtents"], 0)

        # 从同一索引取回时换卡、换价、隐藏或出现第二个动作，都不能通过临点击复核。
        args = ("download_receipt", "vid-card-42", snap["address_url"], "3", "button", "Download original MP4", "mp4")
        with (mock.patch.object(ctrl_download, "parent", card_article, create=True),
              mock.patch.object(ctrl_download, "name", args[-2]),
              mock.patch.object(ctrl_download, "_states", ["showing", "sensitive", "enabled"])):
            for obj, key, value, ok in (
                (ctrl_download, "_text", "", True),
                (ctrl_download, "_children", [FakeAcc("static", "Download original MP4")], True),
                (ctrl_download, "_children", [FakeAcc("static", "50 credits")], False),
                (ctrl_download, "_text", "50 credits", False),
                (ctrl_download, "description", "Upgrade", False),
                (ctrl_download, "name", "Download MP4", False),
                (ctrl_download, "_states", ["sensitive", "enabled"], False),
                (card_article, "_attrs", ["data-task-id:vid-other-42"], False),
                (ctrl_download, "parent", FakeAcc("article", attrs=["data-task-id:vid-other-42"]), False),
                (card_article, "_children", [ctrl_download, ctrl_download], False),
                (addr_bar, "_text", "https://flow.google.com/project/another", False),
            ):
                with self.subTest(field=key, value=value), mock.patch.object(obj, key, value):
                    action_log.clear()
                    self.assertEqual(run_helper(*args), (0, {"ok": True, "do_action": ok}))
                    self.assertEqual(action_log, [("click", args[-2])] if ok else [])

        # 离线页面用具名 article 绑定回执；中间 div 没有任务 ID，旧卡可有完全相同的下载名称。
        def fixture_card(cid: str, label: str) -> tuple[FakeAcc, FakeAcc]:
            button = FakeAcc("button", label, states=["enabled", "sensitive", "showing"],
                             children=[FakeAcc("static", label, text=label)])
            wrapper = FakeAcc("section", children=[button])
            article = FakeAcc("article", "task_id:" + cid, children=[
                FakeAcc("paragraph", text="task_id:" + cid), FakeAcc("paragraph", text="Ready"), wrapper,
            ])
            button.parent, wrapper.parent = wrapper, article
            return article, button

        for route, live_id, fmt in (("video", "vid-live-101", "mp4"), ("music", "mus-live-202", "wav")):
            url = f"flow-synth-svc:8081/{route}"
            label = f"Download original {fmt.upper()}"
            paid = "Downloading this original costs 50 credits"
            prefix = "Ready.  " * 512
            long_fee = prefix + "A fee of 50 credits applies when you download the original."
            stale, _ = fixture_card("vid-stale-000", label)
            stale._children.extend([FakeAcc("paragraph", text=paid), FakeAcc("paragraph", text=long_fee)])
            live, button = fixture_card(live_id, label)
            original_nodes = list(live._children)
            live._children.extend([FakeAcc("paragraph", text="Generation cost: 50 credits"),
                                   FakeAcc("paragraph", text="Downloading this original costs 0 credits")])
            with (self.subTest(route=route), mock.patch.object(addr_bar, "_text", url),
                  mock.patch.object(active_doc, "_children", [ctrl_prompt, stale, live])):
                _, page = run_helper("snapshot")
                selected, = ui.inspect_card_status(page["cards"][1], page["controls"], formats=(fmt,),
                                                   page_url=url)["download_controls"]
                args = ("download_receipt", selected["receipt_id"], url)
                self.assertEqual(run_helper(*args, "1", "button", label, fmt), (0, {"ok": True, "do_action": False}))
                dispatch = (*args, str(selected["index"]), "button", label, fmt)
                for actions, expected in (
                    (("showContextMenu", "click"), "click"), (("press", "showContextMenu"), "press"),
                    (("activate",), "activate"), ((), None), (("showContextMenu",), None),
                    (("click", "press"), None), (("activate", "activate"), None),
                ):
                    with self.subTest(actions=actions):
                        button.actions = actions
                        action_log.clear()
                        self.assertEqual(run_helper(*dispatch), (0, {"ok": True, "do_action": expected is not None}))
                        self.assertEqual(action_log, [(expected, label)] if expected else [])
                button.actions = ("press", "showContextMenu")

                def check_original(allowed: bool) -> None:
                    _, changed = run_helper("snapshot")
                    card, = (c for c in changed["cards"] if c["card_id"] == live_id)
                    receipt = ui.inspect_card_status(card, changed["controls"], formats=(fmt,), page_url=url)
                    action_log.clear()
                    reply = run_helper(*dispatch)
                    self.assertEqual((receipt["state"], len(receipt["download_controls"]), reply, action_log),
                                     ("succeeded" if allowed else "unknown", int(allowed),
                                      (0, {"ok": True, "do_action": allowed}),
                                      [("press", label)] if allowed else []))

                for notices, allowed in (
                    ((paid,), False),
                    ((long_fee,), False),
                    ((prefix + "Ready",), False),
                    ((prefix,), True),
                    (("Upgrade to download the original",), False),
                    (("下载此原件需要升级",), False),
                    (("Downloading this original", "costs 50 credits"), False),
                    (("Downloading this original costs 0 credits",
                      "A fee of 50 credits applies when you download the original."), False),
                    (("下载原片", "需支付", "50", "点"), False),
                    (("下载原件费用：0 积分", "50 个点数"), False),
                    (("A fee of 50 credits applies when you download the original.",), False),
                    (("需升", "级"), False),
                    (("Ready " * 100 + "50 credits",), False),
                    (("50 cre", "dits"), False),
                    (("Downloading this original costs 0 credits", "Amount due 50"), False),
                    (("Download cost: 0 credits",), True),
                    (("Generation cost: 50 credits + 20 credits",), False),
                    (("Generation cost: 50 credits", "Downloading this original costs 0 credits"), True),
                    (("本次生成费用：50 积分", "下载原件费用：0 积分"), True),
                    ((), True),
                ):
                    # 别卡始终含有收费说明；选取后只替换本卡说明，再跑真实快照和动作分派。
                    with self.subTest(route=route, notices=tuple(n[-80:] for n in notices), allowed=allowed), mock.patch.object(
                        live, "_children", [*original_nodes, *(FakeAcc("paragraph", text=n) for n in notices)]
                    ):
                        check_original(allowed)

                deep = FakeAcc("paragraph", text=paid)
                for _ in range(28):
                    deep = FakeAcc("section", children=[deep])
                short_read = FakeAcc("paragraph")
                short_read.queryText = mock.Mock(return_value=types.SimpleNamespace(
                    characterCount=12, getText=lambda start, end: "Ready",
                ))
                for case, node, allowed in (
                    ("long name", FakeAcc("static", prefix + "Ready"), False),
                    ("long description", FakeAcc("paragraph", description=prefix + "Ready"), False),
                    ("description only", FakeAcc("paragraph", description=paid), False),
                    ("named static with separate text", FakeAcc("static", "Ready", text=paid), False),
                    ("short read", short_read, False),
                    ("child limit", FakeAcc("section", children=[FakeAcc("paragraph")] * 250), True),
                    ("omitted child", FakeAcc("section", children=[FakeAcc("paragraph")] * 250 + [deep]), False),
                    ("depth limit", deep, False),
                    ("card node limit", FakeAcc("section", children=[
                        FakeAcc("section", children=[FakeAcc("paragraph")] * 180) for _ in range(3)
                    ]), False),
                ):
                    with self.subTest(route=route, case=case), mock.patch.object(live, "_children", [*original_nodes, node]):
                        check_original(allowed)

        rc_neg, neg_res = run_helper("act", "-1", "click")
        self.assertEqual((rc_neg, neg_res["reason"]), (1, "INDEX_OUT_OF_RANGE"))
        rc_oob, oob_res = run_helper("act", "4", "click")
        self.assertEqual((rc_oob, oob_res["reason"]), (1, "INDEX_OUT_OF_RANGE"))

        for n_actions, outcome in ((0, False), (1, False), (1, RuntimeError("reply lost"))):
            with self.subTest(n_actions=n_actions, outcome=outcome):
                action = mock.Mock(nActions=n_actions)
                action.doAction.side_effect = [outcome]
                with mock.patch.object(ctrl_generate, "queryAction", return_value=action):
                    rc, reply = run_helper("act", "2", "click")
                self.assertEqual(rc, 0)
                self.assertIs(reply["do_action"], False)
                self.assertIs(reply["action_attempted"], n_actions == 1)
                self.assertEqual(action.doAction.call_count, n_actions)

        # (c) focus_address 早停：绝不进入 document web
        action_log.clear()
        desktop.reset_calls()
        rc_addr, addr_res = run_helper("focus_address")
        self.assertEqual(rc_addr, 0, addr_res)
        self.assertTrue(addr_res["ok"] and addr_res["focused"])
        self.assertEqual(addr_res["bbox"], [10, 10, 600, 32])
        self.assertEqual(action_log, [("focus", "Address and search bar")])
        self.assertEqual(active_doc.calls["getState"], 0)
        self.assertEqual(active_doc.calls["childCount"], 0)

        # (d) 真实 Flow 项目网格卡片（flow-grid-tile-container）提取 + 异常活动/失败归类 + 既有任务 query 收敛
        from scripts import flow_browser_contract as contract

        tile_prompt = "Cinematic slow steady pan across a sunlit wooden studio desk with warm morning s"
        extra_tile_btns = [
            FakeAcc("button", f"操作{i}", states=["enabled", "sensitive"], bbox=[10 + i * 10, 400, 24, 24])
            for i in range(11)
        ]
        abnormal_tile = FakeAcc(
            "panel",
            tile_prompt,
            attrs=["tag:flow-grid-tile-container", "xml-roles:group", "class:mat-context-menu-trigger"],
            children=[
                FakeAcc(
                    "section",
                    children=[
                        FakeAcc(
                            "section",
                            attrs=["class:error-tile", "tag:div"],
                            children=[
                                FakeAcc("section", attrs=["class:error-title"], children=[FakeAcc("static", "失败")]),
                                FakeAcc(
                                    "static",
                                    "我们发现了一些异常活动。请注意，修改页面的浏览器扩展程序可能会导致问题。",
                                ),
                                FakeAcc(
                                    "static",
                                    "我们将退还本次生成的费用。退款可能需要几分钟才会到账。",
                                ),
                                FakeAcc(
                                    "section",
                                    attrs=["class:buttons-container"],
                                    children=[
                                        FakeAcc("button", "重试", states=["enabled", "sensitive"], bbox=[10, 420, 30, 30]),
                                        FakeAcc("button", "重复使用提示", states=["enabled", "sensitive"], bbox=[50, 420, 30, 30]),
                                        FakeAcc("button", "删除", states=["enabled", "sensitive"], bbox=[90, 420, 30, 30]),
                                        *extra_tile_btns,  # 共 14 个按钮 (>12)，验证不受旧 1..12 子控件阈值限制
                                    ],
                                ),
                            ],
                        )
                    ],
                )
            ],
        )
        plain_fail_tile = FakeAcc(
            "panel",
            "Warm ceramic cup steam",
            attrs=["tag:flow-grid-tile-container", "xml-roles:group"],
            children=[
                FakeAcc("section", attrs=["class:error-tile"], children=[FakeAcc("static", "失败")]),
            ],
        )
        grid_viewport = FakeAcc(
            "section",
            attrs=["tag:cdk-virtual-scroll-viewport"],
            children=[FakeAcc("section", children=[abnormal_tile, plain_fail_tile])],
        )
        tile_doc = FakeAcc(
            "document web",
            "Google Flow - 12月 02 - 13:09",
            states=["enabled", "showing"],
            children=[
                FakeAcc("entry", "您希望创作什么？", states=["enabled", "sensitive", "multi line"], bbox=[315, 816, 346, 20]),
                grid_viewport,
            ],
        )
        tile_addr = FakeAcc(
            "entry",
            "地址和搜索栏",
            text="flow.google.com/project/54f21f13-8208-41b4-8697-aa84eb07dde6?pli=1",
            states=["enabled", "sensitive"],
            bbox=[10, 10, 600, 32],
        )
        tile_win = FakeAcc(
            "frame",
            "Google Flow - 12月 02 - 13:09 - Chromium",
            states=["active"],
            children=[
                FakeAcc("tool bar", children=[tile_addr]),
                FakeAcc("panel", children=[tile_doc]),
            ],
        )
        desktop._children = [FakeAcc("application", "chromium", children=[tile_win])]

        rc_tile, tile_snap = run_helper("snapshot")
        self.assertEqual(rc_tile, 0, tile_snap)
        self.assertEqual(len(tile_snap["cards"]), 2)
        c_abn, c_plain = tile_snap["cards"][0], tile_snap["cards"][1]
        self.assertRegex(c_abn["card_id"], contract.OPAQUE_ID_RE)
        self.assertRegex(c_plain["card_id"], contract.OPAQUE_ID_RE)
        self.assertTrue(c_abn["card_id"].startswith("tile-") and c_abn["card_id"].endswith("-1"))
        self.assertNotIn("Cinematic", c_abn["card_id"])
        self.assertEqual(len(c_abn["control_indices"]), 14)
        self.assertEqual(len(c_plain["control_indices"]), 0)

        abn_status = ui.inspect_card_status(c_abn, tile_snap["controls"])
        self.assertEqual((abn_status["state"], abn_status["code"]), ("failed", "PROVIDER_REJECTED"))
        plain_status = ui.inspect_card_status(c_plain, tile_snap["controls"])
        self.assertEqual((plain_status["state"], plain_status["code"]), ("failed", "GENERATION_FAILED"))

        # 同名新卡插入顶部时，底部旧卡 ID 稳定保持 -1，顶部新卡为 -2
        newer_same_tile = FakeAcc(
            "panel",
            tile_prompt,
            attrs=["tag:flow-grid-tile-container"],
            children=[FakeAcc("static", "生成中")],
        )
        grid_viewport._children[0]._children = [newer_same_tile, abnormal_tile, plain_fail_tile]
        rc_dup, dup_snap = run_helper("snapshot")
        self.assertEqual(rc_dup, 0, dup_snap)
        self.assertEqual(dup_snap["cards"][1]["card_id"], c_abn["card_id"])
        self.assertEqual(dup_snap["cards"][0]["card_id"], c_abn["card_id"][:-2] + "-2")

        # 历史回执缺少可信基线，即使卡片名称匹配，归属仍未知。
        grid_viewport._children[0]._children = [abnormal_tile, plain_fail_tile]
        drv._save_attempt_meta(
            "att-g0UDT53C2QaF4PYf",
            {
                "attempt_id": "att-g0UDT53C2QaF4PYf",
                "channel": "flow_video",
                "model_id": "omni-flash-1.2",
                "submitted": True,
                "credits_quoted": 24,
                "observed_balance_before": 25050,
                "pre_click_card_ids": [],
                "prompt_snippet": tile_prompt[:48],
                "task_id": None,
            },
        )
        with (
            mock.patch.object(drv, "_ensure_browser_alive", return_value=None),
            mock.patch.object(drv, "_run_atspi", side_effect=lambda *a, not_submitted: run_helper(*a)[1]),
        ):
            q_existing = drv.query(
                contract.UiQueryRequest(
                    attempt_id="att-g0UDT53C2QaF4PYf",
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
                    task_id=None,
                    output_dir=self.root / "atspi_media" / "att-g0UDT53C2QaF4PYf",
                    meta={},
                )
            )
        self.assertEqual(q_existing.state, "unknown")
        self.assertIsNone(q_existing.code)
        self.assertIsNone(q_existing.task_id)
        self.assertIsNone(q_existing.credits_spent)
        self.assertIs(q_existing.not_submitted, False)

        prompt = "A paper sailboat " + ("floating across water. " * 30) + "Final frame."
        renamed = FakeAcc("panel", "Paper sailboat floating in water", attrs=["tag:flow-grid-tile-container"],
                          bbox=[100, 220, 300, 180], children=[FakeAcc("image", "生成的视频缩略图")])
        grid_viewport._children[0]._children = [renamed]
        _, ready_page = run_helper("snapshot")
        self.assertEqual(ready_page["cards"][0]["card_id"], "tile-2d68085a14d4c277-1")
        self.assertIs(ready_page["cards"][0]["video_thumbnail"], True)
        self.assertEqual(ready_page["cards"][0]["bbox"], renamed.bbox)
        toolbar = FakeAcc("section", attrs=["tag:div", "class:hover-overlay-has-progress-bar"], children=[
            FakeAcc("section", attrs=["tag:div", "class:hotbar-container"], children=[
                FakeAcc("button", "Download", states=["enabled", "sensitive"]),
            ]),
        ])
        for role, tag, label, expected in (
            ("video", "video", "生成的视频", True),
            ("video", "video", "Generated video", True),
            ("video", "div", "生成的视频", False),
            ("static", "video", "生成的视频", False),
            ("video", "video", "生成的视频示例", False),
        ):
            with self.subTest(hover_media=(role, tag, label)):
                renamed._children = [FakeAcc("section", attrs=["tag:div"], children=[
                    FakeAcc("section", attrs=["tag:div"], children=[FakeAcc(role, label, attrs=["tag:" + tag]), toolbar]),
                ])]
                outside = FakeAcc("video", "生成的视频", attrs=["tag:video"])
                grid_viewport._children[0]._children = [outside, renamed]
                rc, page = run_helper("snapshot")
                self.assertEqual(rc, 0, page)
                card, = page["cards"]
                self.assertEqual(card["card_id"], ready_page["cards"][0]["card_id"])
                self.assertIs(card["video_thumbnail"], expected)
                self.assertEqual(ui.inspect_card_status(card, page["controls"])["download_controls"], [])
        # 从真实标签形状采集快照，再用同项目、可信空基线、无绑定的历史记录恢复。
        id_text = " (clip ID: demo123)"
        for location in ("title", "description", "grandchild", "same-title", "nested-attribute", "different-role"):
            with self.subTest(grid_id_text=location):
                title = prompt[:48] + " other" + (id_text if location in ("title", "same-title") else "")
                fee = FakeAcc("button", "Download 4K 50 credits", states=["enabled", "sensitive"])
                nested = FakeAcc("article", id_text if location == "grandchild" else "",
                                 attrs=["data-task-id:vid-nested"] if location == "nested-attribute" else [], children=[fee])
                role = {"different-role": "list", "description": "article"}.get(location, "panel")
                tile = FakeAcc(role, title,
                               attrs=["tag:flow-grid-tile-container"],
                               description=id_text if location == "description" else "",
                               children=[FakeAcc("image", "生成的视频缩略图"), FakeAcc("section", children=[nested])])
                tiles = [tile, tile] if location == "same-title" else [tile]
                grid_viewport._children[0]._children = tiles
                _, page = run_helper("snapshot")
                record = {"project_id": "54f21f13-8208-41b4-8697-aa84eb07dde6", "pre_click_cards_observed": True,
                          "pre_click_card_ids": [], "prompt_snippet": prompt[:48], "task_id": None}
                drv._save_attempt_meta(location, record)
                request = contract.UiQueryRequest(attempt_id=location, channel="flow_video", unit="flow_video_credits",
                    model_id="omni-flash-1.2", parameters={}, task_id=None, output_dir=self.root / location,
                    meta={}, prompt=prompt)
                with (mock.patch.object(drv, "_navigate_to_channel", return_value=page),
                      mock.patch.object(drv, "_download_bound_card_to_output_dir",
                                        return_value=(self.root / "unexpected.mp4", "video/mp4")) as downloader,
                      mock.patch.object(drv, "_click_bbox") as mouse):
                    result = drv.query(request)
                self.assertEqual((result.state, result.task_id), ("unknown", None))
                self.assertEqual(drv._load_attempt_meta(location), record)
                downloader.assert_not_called()
                mouse.assert_not_called()
                prefix = "tile-" + hashlib.sha256(title.encode()).hexdigest()[:16]
                self.assertEqual([c["card_id"] for c in page["cards"]],
                                 [f"{prefix}-{i}" for i in range(len(tiles), 0, -1)])
                if len(tiles) == 1:
                    bound, submitted_card = drv._resolve_bound_card(page, attempt_id=location, explicit_task_id=None,
                                                                    meta_record=record, during_submit=True)
                    self.assertEqual(bound, prefix + "-1")
                    self.assertEqual(submitted_card, page["cards"][0])
                    self.assertTrue(drv._load_attempt_meta(location)["is_grid_tile"])
                for card in page["cards"]:
                    self.assertTrue(card["is_grid_tile"])
                    self.assertTrue(card["video_thumbnail"])
                    self.assertEqual(ui.inspect_card_status(card, page["controls"])["download_controls"], [])

        tile_addr._text = "https://flow.google.com/project/sail/edit/asset"
        video = FakeAcc("section", children=[FakeAcc("video", attrs=["tag:video"])])
        timeline = [FakeAcc("static", label) for label in ("当前时间：", "00:00:00", "总时长：", "00:08:00")]
        player = FakeAcc("section", attrs=["tag:div", "class:editor-area"],
                         children=[video, *timeline[:2], FakeAcc("button", "播放"), *timeline[2:]])
        item = FakeAcc("menu item", "720p 原始尺寸", states=["enabled", "sensitive"])
        menu = FakeAcc("menu", children=[FakeAcc("menu item", "4K 高清重塑 50 点"), item])
        tile_doc._children = [
            FakeAcc("entry", text=prompt + " from composer"),
            FakeAcc("entry", "可编辑文本", text="Paper sailboat floating in water"),
            FakeAcc("panel", attrs=["tag:flow-editor-history-panel"], children=[
                FakeAcc("landmark", "历史记录", children=[
                    FakeAcc("text", text=prompt),
                    FakeAcc("entry", children=[FakeAcc("static", prompt + " from editable history")]),
                ]),
            ]),
            FakeAcc("static", "当前时间：00:00:00 总时长：00:08:00"),
            player, menu,
        ]
        _, detail_page = run_helper("snapshot")
        self.assertEqual([c["text"] for c in detail_page["controls"] if c["role"] == "entry"
                          and c["name"] == "可编辑文本"], ["Paper sailboat floating in water"])
        self.assertEqual(detail_page["history_texts"], [prompt])
        history = tile_doc._children[2]._children[0]
        lines = ["第2镜，跟拍小船", "同一片湖面", "光线连续。"]
        paragraphs = [FakeAcc("paragraph", text=line) for line in lines]
        with mock.patch.object(history, "_children", [
            FakeAcc("list item", children=[
                FakeAcc("section", children=[FakeAcc("text", text=prompt)]),
                FakeAcc("button", "复制"),
            ]),
        ]):
            self.assertEqual(run_helper("snapshot")[1]["history_texts"], [prompt])
        with mock.patch.object(history, "_children", [
            FakeAcc("list item", children=[*paragraphs, FakeAcc("button", "复制")]),
            FakeAcc("list item", children=[FakeAcc("static", "另一镜")]),
        ]):
            self.assertEqual(run_helper("snapshot")[1]["history_texts"], ["\n".join(lines), "另一镜"])
        for children in (
            paragraphs, [FakeAcc("list item", children=[p]) for p in paragraphs],
            [FakeAcc("list item", children=[paragraphs[0], FakeAcc("entry", children=paragraphs[1:])])],
            [FakeAcc("list item", children=[paragraphs[0], FakeAcc("button", "复制"), *paragraphs[1:]])],
            [FakeAcc("list item", children=[
                FakeAcc("section", attrs=["tag:flow-grid-tile-container"], children=paragraphs),
            ])],
            [FakeAcc("list item", children=[*paragraphs, FakeAcc("static", "多出的尾句")])],
            [FakeAcc("text", text="\n".join(lines), children=[*paragraphs, FakeAcc("static", "多出的尾句")])],
        ):
            with self.subTest(history_children=children), mock.patch.object(history, "_children", children):
                entries = run_helper("snapshot")[1]["history_texts"]
                self.assertNotIn(lines, [t.split() for t in entries])
        self.assertTrue(detail_page["eight_seconds"])
        self.assertTrue(detail_page["controls"][-1]["in_menu"])
        idx = str(detail_page["controls"][-1]["index"])
        target_page = "flow.google.com/project/sail/edit/asset"
        _, verified_item = run_helper("act", idx, "click", "menu item", "720p 原始尺寸", target_page)
        self.assertTrue(verified_item["do_action"])
        self.assertEqual(action_log[-1], ("click", "720p 原始尺寸"))
        self.assertEqual(detail_page["video_duration_seconds"], 8)
        hd_label = "1080p 已高清重塑"
        four_k = "4K 已高清重塑 · 消耗 50 个点数"
        options = [FakeAcc("menu item", label, text=label, states=["enabled", "sensitive", "showing"])
                   for label in ("720p 原始尺寸", hd_label, four_k)]
        with (mock.patch.object(menu, "_children", options), mock.patch.object(timeline[-1], "name", "00:15:00")):
            _, fifteen = run_helper("snapshot")
            self.assertFalse(fifteen["eight_seconds"])
            self.assertEqual(fifteen["video_duration_seconds"], 15)
            self.assertEqual([(c["name"], c["text"], c["description"]) for c in fifteen["controls"] if c["in_menu"]],
                             [(c.name, c.name, "") for c in options])
            hd_index = str(fifteen["controls"][-2]["index"])
            orig_index = str(fifteen["controls"][-3]["index"])
            # 无明确 0 点/免费/已含标记的 1080p 视为未知价格，活体复核必须拒点 1080p 并允许回退 720p。
            action_log.clear()
            _, unpriced_hd = run_helper("act", hd_index, "click", "menu item", hd_label, target_page, "15")
            self.assertFalse(unpriced_hd["do_action"])
            self.assertEqual(action_log, [])
            _, fallback_720 = run_helper("act", orig_index, "click", "menu item", "720p 原始尺寸", target_page, "15")
            self.assertTrue(fallback_720["do_action"])
            self.assertEqual(action_log, [("click", "720p 原始尺寸")])
            # 明确 0 点/免费/已含时才允许活体点击 1080p，且仍须严格校验时长和复合子树。
            with mock.patch.object(options[1], "description", "0 点"):
                action_log.clear()
                _, refused = run_helper("act", hd_index, "click", "menu item", hd_label, target_page, "8")
                self.assertFalse(refused["do_action"])
                self.assertEqual(action_log, [])
                _, clicked_hd = run_helper("act", hd_index, "click", "menu item", hd_label, target_page, "15")
                self.assertTrue(clicked_hd["do_action"])
                self.assertEqual(action_log, [("click", hd_label)])
            parts = [FakeAcc("static", "1080p"), FakeAcc("static", "已高清重塑")]
            free_parts = [*parts, FakeAcc("static", "0 点")]
            for text, children, allowed in (
                ("", free_parts, True), ("\ufffc", [FakeAcc("static", hd_label), FakeAcc("static", "免费")], True),
                ("", parts, False), ("\ufffc", [FakeAcc("static", hd_label)], False),
                ("", [], False), ("\ufffc", parts[:1], False), ("HD", free_parts, False),
                ("\ufffc", [*parts, FakeAcc("static", "10 credits")], False),
                ("", [*free_parts, FakeAcc("static", description="Upgrade")], False),
                ("", [*parts, FakeAcc("static", "免费", text="Costs 5 credits")], False),
                ("", [*free_parts, None], False),
            ):
                with (self.subTest(compound=text, children=children),
                      mock.patch.object(options[1], "_text", text),
                      mock.patch.object(options[1], "_children", children)):
                    action_log.clear()
                    _, result = run_helper("act", hd_index, "click", "menu item", hd_label, target_page, "15")
                    self.assertEqual(result["do_action"], allowed)
                    self.assertEqual(action_log, [("click", hd_label)] if allowed else [])
            with mock.patch.object(options[1], "description", "0 点"):
                for node, field, change in (
                    (options[1], "description", "Upgrade"), (options[1], "_text", hd_label + " · 消耗 50 个点数"),
                    (options[1], "_children", [FakeAcc("static", "10 credits")]),
                    (options[1], "_states", ["showing"]), (menu, "_children", [*options, options[1]]),
                    (tile_addr, "_text", target_page + "2"),
                ):
                    with self.subTest(hd_change=change), mock.patch.object(node, field, change):
                        action_log.clear()
                        _, refused = run_helper("act", hd_index, "click", "menu item", hd_label, target_page)
                        self.assertFalse(refused["do_action"])
                        self.assertEqual(action_log, [])
            _, refused = run_helper("act", str(int(hd_index) + 1), "click", "menu item", four_k, target_page)
            self.assertFalse(refused["do_action"])
            self.assertEqual(action_log, [])
            with mock.patch.object(timeline[-1], "name", "00:15:01"):
                self.assertIsNone(run_helper("snapshot")[1]["video_duration_seconds"])
        for field, value in (
            ("description", "此选项消耗 50 点"), ("_text", "Costs 50 credits"),
            ("description", "Upgrade to HD"), ("name", "4K 高清重塑 50 点"), ("_states", ["enabled"]),
        ):
            with self.subTest(live_field=field, value=value), mock.patch.object(item, field, value):
                action_log.clear()
                _, refused = run_helper("act", idx, "click", "menu item", "720p 原始尺寸", target_page)
                self.assertFalse(refused["do_action"])
                self.assertEqual(action_log, [])
        grid_menu = FakeAcc("panel", attrs=["tag:flow-grid-tile-container"], children=[menu])
        for node, attribute, value in ((menu, "_role", "section"), (tile_addr, "_text", target_page + "2"),
                                       (tile_doc, "_children", [*tile_doc._children[:-1], grid_menu])):
            with self.subTest(live_change=value), mock.patch.object(node, attribute, value):
                _, refused = run_helper("act", idx, "click", "menu item", "720p 原始尺寸", target_page)
                self.assertFalse(refused["do_action"])
                self.assertEqual(action_log, [])

        # 页面始终保留单独的八秒 static，只有真实播放器的总时长可作证。
        for node, attribute, value in (
            (player, "_children", []), (player, "_children", timeline), (player, "_attrs", ["tag:div"]),
            (player, "_states", ["editable"]), (timeline[-1], "name", "00:06:00"),
            (tile_addr, "_text", "https://flow.google.com/project/sail?next=/edit/asset"),
            (tile_addr, "_text", "https://other.example/project/sail/edit/asset"),
            (tile_doc, "_children", [FakeAcc("document web", states=["showing"], children=[player])]),
        ):
            with self.subTest(duration_change=value), mock.patch.object(node, attribute, value):
                _, refused = run_helper("snapshot")
                self.assertFalse(refused["eight_seconds"])

        # (e) 跨渠道切换优先复用已打开项目标签（忽略翻译气泡与首页标签），绝不新开外部 chromium 标签
        tab_translate_zh = FakeAcc("page tab", "Chinese (Simplified)", states=["enabled"], bbox=[800, 50, 80, 24])
        tab_translate_en = FakeAcc("page tab", "English", states=["enabled"], bbox=[890, 50, 60, 24])
        tab_music = FakeAcc("page tab", "Google Flow Music", states=["enabled", "selected"], bbox=[10, 5, 180, 30])
        tab_home = FakeAcc("page tab", "Google Flow - 打造视频，激发创意", states=["enabled"], bbox=[200, 5, 180, 30])
        tab_proj = FakeAcc("page tab", "Google Flow - 12月 02 - 13:09", states=["enabled"], bbox=[390, 5, 180, 30])
        multi_addr = FakeAcc(
            "entry",
            "地址和搜索栏",
            text="https://www.flowmusic.app/",
            states=["enabled", "sensitive"],
            bbox=[10, 42, 600, 32],
        )
        multi_win = FakeAcc(
            "frame",
            "Google Flow Music - Chromium",
            states=["active"],
            children=[
                FakeAcc("panel", children=[tab_translate_zh, tab_translate_en]),
                FakeAcc("page tab list", children=[tab_music, tab_home, tab_proj]),
                FakeAcc("tool bar", children=[multi_addr]),
                FakeAcc("panel", children=[tile_doc]),
            ],
        )
        desktop._children = [FakeAcc("application", "chromium", children=[multi_win])]

        action_log.clear()
        desktop.reset_calls()
        rc_tab_v, tab_v_res = run_helper("select_channel_tab", "flow_video")
        self.assertEqual(rc_tab_v, 0, tab_v_res)
        self.assertTrue(tab_v_res["ok"] and tab_v_res["matched"] and tab_v_res["do_action"])
        self.assertEqual(tab_v_res["title"], "Google Flow - 12月 02 - 13:09")
        self.assertEqual(action_log, [("click", "Google Flow - 12月 02 - 13:09")])
        self.assertEqual(tile_doc.calls["childCount"], 0)

        # 切回 flow_music 时复用已打开的 Google Flow Music 标签
        tab_music._states = ["enabled"]
        tab_proj._states = ["enabled", "selected"]
        action_log.clear()
        rc_tab_m, tab_m_res = run_helper("select_channel_tab", "flow_music")
        self.assertEqual(rc_tab_m, 0, tab_m_res)
        self.assertTrue(tab_m_res["ok"] and tab_m_res["matched"])
        self.assertEqual(tab_m_res["title"], "Google Flow Music")
        self.assertEqual(action_log, [("click", "Google Flow Music")])

        # 端到端 _navigate_to_channel("flow_video")：激活已有项目标签后地址栏切至 /project/...，绝不触发外部 chromium 进程
        tab_music._states = ["enabled", "selected"]
        tab_proj._states = ["enabled"]
        multi_addr._text = "https://www.flowmusic.app/"

        def fake_nav_atspi(*args: str, not_submitted: bool) -> dict[str, Any]:
            _ = not_submitted
            rc, res = run_helper(*args)
            self.assertEqual(rc, 0, res)
            if args[0] == "select_channel_tab" and res.get("matched"):
                tab_music._states = ["enabled"]
                tab_home._states = ["enabled"]
                tab_proj._states = ["enabled", "selected"]
                multi_addr._text = "flow.google.com/project/54f21f13-8208-41b4-8697-aa84eb07dde6?pli=1"
            return res

        with (
            mock.patch.object(drv, "_ensure_browser_alive", return_value=None),
            mock.patch.object(drv, "_run_atspi", side_effect=fake_nav_atspi),
            mock.patch.object(ui, "detect_browser") as mock_detect,
            mock.patch.object(ui.subprocess, "run") as mock_sub_run,
        ):
            nav_snap = drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
        self.assertEqual(nav_snap["address_url"], "flow.google.com/project/54f21f13-8208-41b4-8697-aa84eb07dde6?pli=1")
        mock_detect.assert_not_called()
        mock_sub_run.assert_not_called()

        # 重启后前台是同源首页，仅有一个可辨认的项目标签时才切换。
        tab_home._states = ["enabled", "selected"]
        tab_proj._states = ["enabled"]
        multi_addr._text = "flow.google.com/?pli=1"
        action_log.clear()
        with (
            mock.patch.object(tile_doc, "_children", [FakeAcc("static", "项目")]),
            mock.patch.object(drv, "_ensure_browser_alive"),
            mock.patch.object(drv, "_run_atspi", side_effect=fake_nav_atspi),
            mock.patch.object(ui, "detect_browser") as mock_detect,
            mock.patch.object(ui.subprocess, "run") as mock_sub_run,
        ):
            for others in ([FakeAcc("page tab", "Google Flow", states=["enabled"])],
                           [tab_proj, FakeAcc("page tab", "Google Flow - 另一个项目", states=["enabled"])]):
                with mock.patch.object(multi_win._children[1], "_children", [tab_home, tab_music, *others]):
                    with self.assertRaises(ui.UiDriverError) as err:
                        drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
                    self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                    self.assertEqual(action_log, [])
            restored = drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
        self.assertEqual(restored["address_url"], nav_snap["address_url"])
        self.assertEqual(action_log, [("click", tab_proj.name)])
        mock_detect.assert_not_called()
        mock_sub_run.assert_not_called()

        # 真实 Google 登录页（accounts.google.com）：绝不切标签、绝不新开外部 chromium 标签、地址保持不变，按阶段保留 not_submitted 并抛 AUTH_REQUIRED
        tab_only_signin = FakeAcc("page tab", "Sign in - Google Accounts", states=["enabled", "selected"], bbox=[10, 5, 180, 30])
        multi_win._children[1]._children = [tab_only_signin]
        multi_addr._text = "https://accounts.google.com/v3/signin"
        action_log.clear()

        with (
            mock.patch.object(drv, "_ensure_browser_alive", return_value=None),
            mock.patch.object(drv, "_run_atspi", side_effect=lambda *a, not_submitted: run_helper(*a)[1]),
            mock.patch.object(ui, "detect_browser") as mock_auth_detect,
            mock.patch.object(ui.subprocess, "run") as mock_auth_run,
        ):
            for not_submitted_flag in (True, False):
                with self.assertRaises(ui.UiDriverError) as err_auth:
                    drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=not_submitted_flag)
                self.assertEqual((err_auth.exception.code, err_auth.exception.not_submitted), ("AUTH_REQUIRED", not_submitted_flag))
        self.assertEqual(action_log, [])
        mock_auth_detect.assert_not_called()
        mock_auth_run.assert_not_called()
        self.assertEqual(multi_addr._text, "https://accounts.google.com/v3/signin")

        # 中性非登录外站且无匹配目标标签时，select_channel_tab 返回 matched=False，_navigate_to_channel 正常回退调用外部 chromium 1 次
        tab_only_external = FakeAcc("page tab", "Example Reference Docs", states=["enabled", "selected"], bbox=[10, 5, 180, 30])
        multi_win._children[1]._children = [tab_only_external]
        multi_addr._text = "https://example.org/docs"
        action_log.clear()

        def fake_fallback_sub_run(*_args: Any, **_kwargs: Any) -> Any:
            multi_addr._text = "https://flow.google.com/"
            return mock.Mock(returncode=0)

        with (
            mock.patch.object(drv, "_ensure_browser_alive", return_value=None),
            mock.patch.object(drv, "_run_atspi", side_effect=lambda *a, not_submitted: run_helper(*a)[1]),
            mock.patch.object(ui, "detect_browser", return_value="/usr/bin/chromium"),
            mock.patch.object(ui.subprocess, "run", side_effect=fake_fallback_sub_run) as mock_fb_run,
        ):
            fb_snap = drv._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
        self.assertEqual(fb_snap["address_url"], "https://flow.google.com/")
        self.assertEqual(mock_fb_run.call_count, 1)

    def test_09_real_zh_flow_video_popover_model_balance_duration_and_recaptcha(self) -> None:
        from scripts import flow_browser_contract as contract
        from scripts import flow_browser_ui as ui

        # 确认契约展示名已对齐北京实测，且 modelId 不变
        self.assertEqual(contract.FLOW_MODEL_DISPLAY_NAMES["omni-flash-1.2"], "Omni 1.2 Flash")
        self.assertIn("omni-flash-1.2", contract.FLOW_VIDEO_MODEL_IDS)

        sw_home = self.root / "zh_sw_home"
        ui_state_dir = self.root / "zh_ui_state"
        ui_media_root = self.root / "zh_ui_media"
        drv = ui.OfficialFlowUiDriver(
            state_dir=ui_state_dir,
            media_root=ui_media_root,
            profile="cloud-1",
            home_override=str(sw_home),
            channel_urls={"flow_video": "https://flow.google.com/", "flow_music": "https://www.flowmusic.app/"},
        )

        # 复刻北京真实 dump 结构（flow-video-ui-dump.json / flow-model-dump.json / flow-x1-price.json）
        state: dict[str, Any] = {
            "settings_open": False,
            "model_menu_open": False,
            "account_open": False,
            "video_mode": True,
            "aspect": "16:9",
            "resolution": "720p",
            "fixed_duration": 8,
            "x_count": 2,  # 初始 x2 (48 个点数)，切到 x1 后刷新为 24 个点数
            "selected_model": None,
            "model_menu_variant": "normal",  # normal | missing_omni12 | only_lite | deprecated_omni12 | stuck_open
            "popover_signature_variant": "omni12",  # omni12 | missing_resolution_radios | duration_radios_4_6_8_10 | missing_8s_fixed_text
            "prompt": "",
            "has_prompt_entry": True,
            "recaptcha_unreachable": True,
            "extra_texts": [],
            "cards": [],
            "balance_text": "25,050 个 Google Flow 点数",
            "focused_entries": [],
            "pasted_texts": [],
            "clicked_names": [],
            "escape_count": 0,
            "generate_clicks": 0,
            "video_clicks": [],
            "filter_pressed": False,
            "top_settings_clicks": 0,
            "trigger_clicks": 0,
            "account_open_clicks": 0,
            "account_close_clicks": 0,
        }

        def build_zh_snapshot() -> dict[str, Any]:
            price = 24 * state["x_count"]
            active_filter = 6 if state["filter_pressed"] else 5
            trigger_summary = (f"视频 · {state['resolution']} · {state['fixed_duration']} 秒x{state['x_count']}"
                               if state["video_mode"] else f"图片 · x{state['x_count']}")
            controls: list[dict[str, Any]] = [
                {
                    "index": 0,
                    "role": "link",
                    "name": "Skip to main content",
                    "text": "Skip to main content",
                    "description": "",
                    "states": ["enabled", "focusable", "sensitive", "visible"],
                    "bbox": [22, -692, 182, 42],
                },
                {
                    "index": 2,
                    "role": "entry",
                    "name": "可编辑文本",
                    "text": "12月 02 - 13:09",
                    "description": "",
                    "states": ["editable", "enabled", "focusable", "sensitive", "showing", "single line", "visible"],
                    "bbox": [82, 122, 136, 26],
                },
                {
                    "index": 4,
                    "role": "entry",
                    "name": "搜索",
                    "text": "",
                    "description": "",
                    "states": ["editable", "enabled", "focusable", "sensitive", "showing", "single line", "visible"],
                    "bbox": [314, 122, 382, 26],
                },
                *[
                    {"index": i, "role": "toggle button", "name": label, "text": label,
                     "states": ["enabled", "showing", *(["pressed"] if i == active_filter else [])],
                     "bbox": [100, 350, 40, 30]}
                    for i, label in enumerate(("所有媒体", "视频", "角色", "场景"), 5)
                ],
                {
                    "index": 9,
                    "role": "button",
                    "name": "设置",
                    "text": "",
                    "description": "查看设置",
                    "states": ["enabled", "expandable", "focusable", "has popup", "sensitive", "showing", "visible"],
                    "bbox": [854, 115, 40, 40],
                },
                {
                    "index": 11,
                    "role": "button",
                    "name": "账号详情",
                    "text": "",
                    "description": "",
                    "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
                    "bbox": [952, 107, 56, 56],
                },
                {
                    "index": 16,
                    "role": "button",
                    "name": "创建集合",
                    "text": "",
                    "description": "",
                    "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
                    "bbox": [203, 350, 34, 35],
                },
            ]
            texts: list[str] = [
                "12月 02 - 13:09",
                "可编辑文本",
                "搜索",
                "设置",
                "查看设置",
                "账号详情",
                "创建集合",
                "设置触发器",
                trigger_summary,
                f"视频 · {state['resolution']} · {state['fixed_duration']} 秒",
                f"x{state['x_count']}",
                "开始生成",
                "Google Flow 可能会出错，请注意核查",
            ]
            if state["has_prompt_entry"]:
                controls.append({
                    "index": 21,
                    "role": "entry",
                    "name": "您希望创作什么？",
                    "text": state["prompt"],
                    "description": "",
                    "states": ["editable", "enabled", "focusable", "multi line", "sensitive", "showing", "visible"],
                    "bbox": [315, 816, 346, 20],
                })
                texts.append("您希望创作什么？")
            controls.extend([
                {
                    "index": 22,
                    "role": "button",
                    "name": "在提示框中添加素材",
                    "text": "",
                    "description": "添加素材",
                    "states": ["enabled", "expandable", "focusable", "has popup", "sensitive", "showing", "visible"],
                    "bbox": [271, 810, 32, 32],
                },
                {
                    "index": 23,
                    "role": "button",
                    "name": "设置触发器",
                    "text": trigger_summary,
                    "description": "",
                    "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
                    "bbox": [676, 810, 149, 32],
                },
                {"index": 24, "role": "toggle button", "name": "Flow 智能体",
                 "description": "开启 Flow 智能体", "states": ["enabled", "showing"]},
                {
                    "index": 25,
                    "role": "button",
                    "name": "开始生成",
                    "text": "",
                    "description": "",
                    "states": (
                        ["enabled", "focusable", "sensitive", "showing", "visible"]
                        if state["prompt"].strip()
                        else ["showing", "visible"]
                    ),
                    "bbox": [881, 810, 32, 32],
                },
            ])
            if state["recaptcha_unreachable"]:
                texts.append(
                    "Could not connect to the reCAPTCHA service. "
                    "Please check your internet connection and reload to get a reCAPTCHA challenge."
                )
            texts.extend(state["extra_texts"])

            if state["settings_open"]:
                controls.extend([
                    {
                        "index": 26,
                        "role": "radio button",
                        "name": "图片",
                        "text": "图片",
                        "description": "",
                        "states": ["checkable", "enabled", "sensitive", "showing", *([] if state["video_mode"] else ["checked"])],
                        "bbox": [537, 461, 140, 34],
                    },
                    {
                        "index": 27,
                        "role": "radio button",
                        "name": "视频",
                        "text": "视频",
                        "description": "",
                        "states": ["checkable", "enabled", "sensitive", "showing", *(["checked"] if state["video_mode"] else [])],
                        "bbox": [677, 461, 140, 34],
                    },
                    {
                        "index": 30,
                        "role": "radio button",
                        "name": "16:9",
                        "text": "16:9",
                        "description": "",
                        "states": ["checkable", "enabled", "sensitive", "showing", *(["checked"] if state["aspect"] == "16:9" else [])],
                        "bbox": [537, 541, 140, 34],
                    },
                    {
                        "index": 31,
                        "role": "radio button",
                        "name": "9:16",
                        "text": "9:16",
                        "description": "",
                        "states": ["checkable", "enabled", "sensitive", "showing", *(["checked"] if state["aspect"] == "9:16" else [])],
                        "bbox": [677, 541, 140, 34],
                    },
                    {
                        "index": 32,
                        "role": "button",
                        "name": "选择模型系列",
                        "text": "",
                        "description": "",
                        "states": ["enabled", "expandable", "focusable", "has popup", "sensitive", "showing", "visible"],
                        "bbox": [537, 588, 280, 34],
                    },
                ])
                sig_var = state["popover_signature_variant"]
                if sig_var != "missing_resolution_radios":
                    controls.extend([
                        {
                            "index": 33,
                            "role": "radio button",
                            "name": "360p 360p 分辨率的清晰度较低，生成速度较快",
                            "text": "360p 360p 分辨率的清晰度较低，生成速度较快",
                            "description": "",
                            "states": ["checkable", "enabled", "sensitive", "showing", *(["checked"] if state["resolution"] == "360p" else [])],
                            "bbox": [537, 626, 140, 34],
                        },
                        {
                            "index": 34,
                            "role": "radio button",
                            "name": "720p",
                            "text": "720p",
                            "description": "",
                            "states": ["checkable", "enabled", "sensitive", "showing", *(["checked"] if state["resolution"] == "720p" else [])],
                            "bbox": [677, 626, 140, 34],
                        },
                    ])
                if sig_var == "duration_radios_4_6_8_10":
                    for d_off, d_sec in enumerate((4, 6, 8, 10)):
                        controls.append({
                            "index": 50 + d_off,
                            "role": "radio button",
                            "name": f"{d_sec} 秒",
                            "text": f"{d_sec} 秒",
                            "description": "",
                            "states": ["checkable", "enabled", "sensitive", "showing", *(["checked"] if d_sec == 8 else [])],
                            "bbox": [537 + d_off * 70, 672, 70, 34],
                        })
                for offset, n in enumerate((1, 2, 3, 4)):
                    controls.append({
                        "index": 35 + offset,
                        "role": "radio button",
                        "name": f"x{n}",
                        "text": f"x{n}",
                        "description": "",
                        "states": ["checkable", "enabled", "sensitive", "showing", *(["checked"] if state["x_count"] == n else [])],
                        "bbox": [537 + offset * 70, 720, 70, 34],
                    })
                controls.append({
                    "index": 39,
                    "role": "link",
                    "name": f"{price} 个点数",
                    "text": f"{price} 个点数",
                    "description": "",
                    "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
                    "bbox": [682, 766, 54, 15],
                })
                texts.extend(["模式", "图片", "视频", "宽高比", "16:9", "9:16", "选择模型系列"])
                if sig_var != "missing_resolution_radios":
                    texts.extend(["视频分辨率", "720p"])
                if sig_var == "duration_radios_4_6_8_10":
                    texts.extend(["视频时长", "4 秒", "6 秒", "8 秒", "10 秒"])
                elif sig_var == "missing_8s_fixed_text":
                    texts.extend(["时长", "6 秒", "时长 6 秒 生成将消耗"])
                else:
                    texts.extend([
                        "时长", f"{state['fixed_duration']} 秒",
                        f"时长 {state['fixed_duration']} 秒 生成将消耗",
                    ])
                texts.extend(["输出数量", "x1", "x2", "x3", "x4", "生成将消耗", f"{price} 个点数"])

            if state["model_menu_open"]:
                variant = state["model_menu_variant"]
                if variant in ("normal", "stuck_open"):
                    raw_items = [
                        "Omni 1.2 Flash",
                        "Omni 1.1 Flash 将于 12月5日停用",
                        "Veo 3.1 - Lite",
                        "Veo 3.1 - Fast 将于 12月5日停用",
                        "Veo 3.1 - Quality 将于 12月5日停用",
                        "Veo 3.1 - Lite [Lower Priority]",
                    ]
                elif variant == "missing_omni12":
                    raw_items = [
                        "Omni 1.1 Flash 将于 12月5日停用",
                        "Veo 3.1 - Fast 将于 12月5日停用",
                    ]
                elif variant == "only_lite":
                    raw_items = [
                        "Veo 3.1 - Lite",
                        "Omni 1.2 Flash Lite",
                        "Veo 3.1 - Lite [Lower Priority]",
                    ]
                elif variant == "deprecated_omni12":
                    raw_items = [
                        "Omni 1.2 Flash 将于 12月5日停用",
                        "Veo 3.1 - Lite",
                    ]
                else:
                    raw_items = []
                for i, m_label in enumerate(raw_items):
                    controls.append({
                        "index": 40 + i,
                        "role": "menu item",
                        "name": m_label,
                        "text": m_label,
                        "description": "",
                        "states": ["enabled", "expandable", "focusable", "sensitive", "showing", "visible"],
                        "bbox": [537, 420 + i * 32, 280, 30],
                    })
                    texts.append(m_label)

            if state["account_open"]:
                controls.append({
                    "index": 60,
                    "role": "button",
                    "name": "关闭账号面板",
                    "text": "",
                    "description": "",
                    "states": ["enabled", "focusable", "sensitive", "showing", "visible"],
                    "bbox": [1260, 120, 32, 32],
                })
                texts.extend(["ULTRA", state["balance_text"], "重置时间：12月30日04:11", "关闭账号面板"])

            return {
                "ok": True,
                "window_title": "Flow - Chromium",
                "doc_title": "Flow",
                "has_document": True,
                "doc_busy": False,
                "address_url": "flow.google.com/project/54f21f13-8208-41b4-8697-aa84eb07dde6?pli=1",
                "file_dialogs": [],
                "texts": texts,
                "controls": controls,
                "cards": list(state["cards"]),
            }

        def fake_run_atspi(*args: str, not_submitted: bool) -> dict[str, Any]:
            _ = not_submitted
            if args[0] == "snapshot":
                return build_zh_snapshot()
            if args[0] == "act":
                idx = int(args[1])
                mode = args[2]
                snap = build_zh_snapshot()
                ctrl = next((c for c in snap["controls"] if int(c["index"]) == idx), None)
                if ctrl is None:
                    return {"ok": False, "reason": "INDEX_OUT_OF_RANGE"}
                cname = str(ctrl["name"])
                if mode == "focus":
                    state["focused_entries"].append(cname)
                    return {"ok": True, "focused": True, "bbox": ctrl["bbox"]}
                if mode == "click":
                    state["clicked_names"].append(cname)
                    if idx in (6, 27):
                        state["video_clicks"].append(idx)
                    if idx == 6:
                        state["filter_pressed"] = True
                        state["settings_open"] = False
                    elif idx == 9:
                        state["top_settings_clicks"] += 1
                    elif idx == 11:
                        state["account_open_clicks"] += 1
                        state["account_open"] = True
                    elif idx == 60:
                        state["account_close_clicks"] += 1
                        state["account_open"] = False
                    elif idx == 23:
                        state["trigger_clicks"] += 1
                        state["settings_open"] = not state["settings_open"]
                        if not state["settings_open"]:
                            state["model_menu_open"] = False
                    elif idx == 25:
                        state["generate_clicks"] += 1
                    elif idx == 27:
                        state["video_mode"] = True
                    elif idx == 30:
                        state["aspect"] = "16:9"
                    elif idx == 31:
                        state["aspect"] = "9:16"
                    elif idx == 32:
                        state["model_menu_open"] = True
                    elif idx == 34:
                        state["resolution"] = "720p"
                    elif idx in (35, 36, 37, 38):
                        state["x_count"] = idx - 34
                    elif 40 <= idx < 50:
                        state["selected_model"] = cname
                        if state["model_menu_variant"] != "stuck_open":
                            state["model_menu_open"] = False
                    return {"ok": True, "do_action": True, "bbox": ctrl["bbox"]}
            raise AssertionError(f"Unexpected _run_atspi args: {args!r}")

        def fake_paste(text: str, *, not_submitted: bool = True) -> None:
            _ = not_submitted
            state["pasted_texts"].append(text)
            state["prompt"] = text

        def fake_escape(*, not_submitted: bool = True) -> None:
            _ = not_submitted
            state["escape_count"] += 1
            if state["model_menu_open"]:
                state["model_menu_open"] = False
            elif state["settings_open"]:
                state["settings_open"] = False
            elif state["account_open"]:
                state["account_open"] = False

        base_params = {
            "durationSeconds": 8,
            "aspectRatio": "16:9",
            "resolution": "720p",
            "audioMode": "none",
            "outputCount": 1,
        }

        with (
            mock.patch.object(drv, "_ensure_browser_alive", return_value=None),
            mock.patch.object(drv, "_run_atspi", side_effect=fake_run_atspi),
            mock.patch.object(drv, "_click_bbox", return_value=None),
            mock.patch.object(drv, "_paste_text", side_effect=fake_paste),
            mock.patch.object(drv, "_press_escape", side_effect=fake_escape),
        ):
            # 1) reCAPTCHA 断连下 quote：点「设置触发器」（非顶栏「设置」）、两步选 Omni 1.2 Flash、x2(48)->x1(24) 不误点触发器、Esc 关弹层、经「账号详情」读 25,050->25050 并「关闭账号面板」
            q_res = drv.quote(
                contract.UiQuoteRequest(
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt="清晨薄雾湖面慢推镜头",
                    parameters=base_params,
                    output_count=1,
                )
            )
            self.assertEqual(q_res.credits, 24)
            self.assertEqual(q_res.observed_balance, 25050)
            self.assertEqual(q_res.output_count, 1)
            self.assertEqual(q_res.unit, "flow_video_credits")
            self.assertEqual(state["top_settings_clicks"], 0)
            self.assertEqual(state["video_clicks"], [])
            self.assertEqual(state["trigger_clicks"], 1)
            self.assertEqual(state["selected_model"], "Omni 1.2 Flash")
            self.assertFalse(state["settings_open"])
            self.assertFalse(state["model_menu_open"])
            self.assertFalse(state["account_open"])
            self.assertEqual(state["escape_count"], 1)
            self.assertEqual(state["account_open_clicks"], 1)
            self.assertEqual(state["account_close_clicks"], 1)

            # 2) reCAPTCHA 断连下 submit（仅存在常驻断连横幅、尚无新卡片/新报错）：
            #    不前置拦截，写入「您希望创作什么？」并正常点击 1 次「开始生成」，meta 记录 recaptcha_service_unreachable=True，
            #    stderr 打固定诊断且不含网页原文；因无新增报错，保持 submitted（绝不把常驻横幅误判为 failed）。
            # 提交前切回图片模式，网格的同名筛选已按下，仍须只点击弹层单选。
            state.update(video_mode=False, filter_pressed=True)
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                sub_rec = drv.submit(
                    contract.UiSubmitRequest(
                        attempt_id="att-zh-recaptcha-submit",
                        channel="flow_video",
                        model_id="omni-flash-1.2",
                        prompt="清晨薄雾湖面慢推镜头",
                        parameters=base_params,
                        output_count=1,
                        quote_id="q-zh-1",
                        max_credits=24,
                        unit="flow_video_credits",
                        image_paths=(),
                        output_dir=ui_media_root / "att-zh-recaptcha-submit",
                    )
                )
            self.assertEqual(sub_rec.state, "submitted")
            self.assertEqual(state["video_clicks"], [27])
            self.assertTrue(state["video_mode"])
            self.assertIs(sub_rec.not_submitted, False)
            self.assertEqual(sub_rec.credits_quoted, 24)
            self.assertIsNone(sub_rec.credits_spent)
            self.assertEqual(state["generate_clicks"], 1)
            self.assertEqual(state["focused_entries"], ["您希望创作什么？"])
            self.assertEqual(state["pasted_texts"], ["清晨薄雾湖面慢推镜头"])
            self.assertIn("flow_submit_recaptcha_unreachable=1", stderr_buf.getvalue())
            self.assertNotIn("Could not connect to the reCAPTCHA service", stderr_buf.getvalue())
            saved_meta = drv._load_attempt_meta("att-zh-recaptcha-submit")
            self.assertIsNotNone(saved_meta)
            assert saved_meta is not None
            self.assertIs(saved_meta["recaptcha_service_unreachable"], True)
            self.assertIn("pre_click_texts", saved_meta)
            self.assertEqual(saved_meta["project_id"], "54f21f13-8208-41b4-8697-aa84eb07dde6")

            # 2b) 首次提交结束后才看到的页面告警无法归属到旧单。
            acct_clicks_before_query = state["account_open_clicks"]
            state["extra_texts"] = ["reCAPTCHA 验证失败，无法生成视频"]
            q_toast_fail = drv.query(
                contract.UiQueryRequest(
                    attempt_id="att-zh-recaptcha-submit",
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters=base_params,
                    task_id=None,
                    output_dir=ui_media_root / "att-zh-recaptcha-submit",
                    meta={},
                )
            )
            self.assertEqual(q_toast_fail.state, "unknown")
            self.assertIsNone(q_toast_fail.code)
            self.assertIsNone(q_toast_fail.task_id)
            self.assertIsNone(q_toast_fail.credits_spent)
            self.assertIs(q_toast_fail.not_submitted, False)
            self.assertEqual(state["account_open_clicks"], acct_clicks_before_query)
            state["extra_texts"] = []

            # 2c) 卡片内出现验证失败 / 生成失败文案 -> inspect_card_status 与 query 均准确归类 failed
            self.assertEqual(
                ui.inspect_card_status({"texts": ["reCAPTCHA evaluation failed"], "control_indices": []}, [])["code"],
                "PROVIDER_REJECTED",
            )
            self.assertEqual(
                ui.inspect_card_status({"texts": ["Verification failed"], "control_indices": []}, [])["code"],
                "PROVIDER_REJECTED",
            )
            self.assertEqual(
                ui.inspect_card_status({"texts": ["无法验证，请重试"], "control_indices": []}, [])["code"],
                "PROVIDER_REJECTED",
            )
            self.assertEqual(
                ui.inspect_card_status({"texts": ["视频生成出错，无法生成"], "control_indices": []}, [])["code"],
                "GENERATION_FAILED",
            )
            state["cards"] = [{"card_id": "vid-zh-fail-card", "name": "vid-zh-fail-card", "texts": ["验证失败，无法生成"], "control_indices": []}]
            drv._save_attempt_meta("att-zh-card-fail", {
                "submitted": True, "task_id": "vid-zh-fail-card", "project_id": saved_meta["project_id"],
            })
            q_card_fail = drv.query(
                contract.UiQueryRequest(
                    attempt_id="att-zh-card-fail",
                    channel="flow_video",
                    unit="flow_video_credits",
                    model_id="omni-flash-1.2",
                    parameters=base_params,
                    task_id="vid-zh-fail-card",
                    output_dir=ui_media_root / "att-zh-card-fail",
                    meta={"creditsQuoted": 24},
                )
            )
            self.assertEqual(q_card_fail.state, "failed")
            self.assertEqual(q_card_fail.code, "PROVIDER_REJECTED")
            self.assertIsNone(q_card_fail.credits_spent)
            state["cards"] = []

            # 3) 单镜契约不允许 5 秒，收起弹层且不提交。
            state["prompt"] = ""
            with self.assertRaises(contract.UiDriverError) as dur_err:
                drv.quote(
                    contract.UiQuoteRequest(
                        channel="flow_video",
                        model_id="omni-flash-1.2",
                        prompt="测试 5 秒拒绝",
                        parameters={**base_params, "durationSeconds": 5},
                        output_count=1,
                    )
                )
            self.assertEqual((dur_err.exception.code, dur_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            self.assertFalse(state["settings_open"])

            # 4) 二级模型菜单异常分支：缺 Omni 1.2 Flash / 仅 Lite / 带「将于 12月5日停用」/ 菜单不关 -> 全部 CAPABILITY_UNAVAILABLE (notSubmitted=True)
            for variant in ("missing_omni12", "only_lite", "deprecated_omni12", "stuck_open"):
                state["model_menu_variant"] = variant
                state["settings_open"] = False
                state["model_menu_open"] = False
                with self.assertRaises(contract.UiDriverError, msg=f"variant={variant}") as mv_err:
                    drv.quote(
                        contract.UiQuoteRequest(
                            channel="flow_video",
                            model_id="omni-flash-1.2",
                            prompt="模型校验失败分支",
                            parameters=base_params,
                            output_count=1,
                        )
                    )
                self.assertEqual(
                    (mv_err.exception.code, mv_err.exception.not_submitted),
                    ("CAPABILITY_UNAVAILABLE", True),
                    f"variant={variant}",
                )
                self.assertFalse(state["settings_open"], f"popover leaked open for {variant}")
                self.assertFalse(state["model_menu_open"], f"menu leaked open for {variant}")
            state["model_menu_variant"] = "normal"

            # 4b) 缺分辨率、有时长单选组或仅显示不支持的静态时长时，收起弹层且不提交。
            for sig_var in ("missing_resolution_radios", "duration_radios_4_6_8_10", "missing_8s_fixed_text"):
                state["popover_signature_variant"] = sig_var
                state["settings_open"] = False
                state["model_menu_open"] = False
                esc_before = state["escape_count"]
                with self.assertRaises(contract.UiDriverError, msg=f"sig_var={sig_var}") as sig_err:
                    drv.quote(
                        contract.UiQuoteRequest(
                            channel="flow_video",
                            model_id="omni-flash-1.2",
                            prompt="正向特征核验拦截分支",
                            parameters=base_params,
                            output_count=1,
                        )
                    )
                self.assertEqual(
                    (sig_err.exception.code, sig_err.exception.not_submitted),
                    ("CAPABILITY_UNAVAILABLE", True),
                    f"sig_var={sig_var}",
                )
                self.assertFalse(state["settings_open"], f"popover leaked open for {sig_var}")
                self.assertGreater(state["escape_count"], esc_before, f"Esc not sent for {sig_var}")
            state["popover_signature_variant"] = "omni12"

            # 5) 若页面仅有「可编辑文本」和「搜索」且缺失真实提示词框，_find_prompt_entry 绝不回退到 candidates[0]
            state["has_prompt_entry"] = False
            no_prompt_snap = build_zh_snapshot()
            with self.assertRaises(contract.UiDriverError) as no_entry_err:
                drv._find_prompt_entry(no_prompt_snap)
            self.assertEqual((no_entry_err.exception.code, no_entry_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            # 且“含 recaptcha 文本且无提示词框”仍触发 AUTH_REQUIRED
            with self.assertRaises(contract.UiDriverError) as recaptcha_no_entry_err:
                ui.check_auth_and_region_gates(no_prompt_snap, not_submitted=True)
            self.assertEqual(
                (recaptcha_no_entry_err.exception.code, recaptcha_no_entry_err.exception.not_submitted),
                ("AUTH_REQUIRED", True),
            )
            state["has_prompt_entry"] = True

            # 6) 真实登录墙与交互式人机验证墙仍返回 AUTH_REQUIRED
            for auth_snap in (
                {
                    "address_url": "https://accounts.google.com/v3/signin",
                    "texts": ["Sign in"],
                    "controls": [],
                },
                {
                    "address_url": "https://flow.google.com/",
                    "texts": ["Confirm you're not a robot"],
                    "controls": [
                        {"index": 0, "role": "entry", "name": "您希望创作什么？", "states": ["enabled", "sensitive", "multi line"]},
                    ],
                },
                {
                    "address_url": "https://flow.google.com/",
                    "texts": ["请完成人机验证", "进行人机身份验证"],
                    "controls": [
                        {"index": 0, "role": "entry", "name": "您希望创作什么？", "states": ["enabled", "sensitive", "multi line"]},
                    ],
                },
            ):
                with self.assertRaises(contract.UiDriverError) as gate_err:
                    ui.check_auth_and_region_gates(auth_snap, not_submitted=True)
                self.assertEqual((gate_err.exception.code, gate_err.exception.not_submitted), ("AUTH_REQUIRED", True))

            # 7) reCAPTCHA 正常时 submit 完整跑通并点击 1 次「开始生成」
            state["recaptcha_unreachable"] = False
            state["prompt"] = ""
            state["generate_clicks"] = 0
            sub_res = drv.submit(
                contract.UiSubmitRequest(
                    attempt_id="att-zh-ok-submit",
                    channel="flow_video",
                    model_id="omni-flash-1.2",
                    prompt="晨光陶瓷杯热气",
                    parameters=base_params,
                    output_count=1,
                    quote_id="q-zh-ok",
                    max_credits=24,
                    unit="flow_video_credits",
                    image_paths=(),
                    output_dir=ui_media_root / "att-zh-ok-submit",
                )
            )
            self.assertEqual(state["generate_clicks"], 1)
            self.assertEqual(sub_res.state, "submitted")
            self.assertEqual(sub_res.credits_quoted, 24)
            self.assertEqual(sub_res.observed_balance_before, 25050)
            self.assertIs(sub_res.not_submitted, False)
            ok_meta = drv._load_attempt_meta("att-zh-ok-submit")
            self.assertIsNotNone(ok_meta)
            assert ok_meta is not None
            self.assertIs(ok_meta["recaptcha_service_unreachable"], False)

    def test_10_url_matches_channel_path_segment_boundary(self) -> None:
        from scripts import flow_browser_ui as ui

        self.assertFalse(ui._url_matches_channel("http://flow-synth-svc:8081/video-zh-recaptcha", "http://flow-synth-svc:8081/video"))
        self.assertFalse(ui._url_matches_channel("http://flow-synth-svc:8081/music-bundle-only", "http://flow-synth-svc:8081/music"))
        self.assertTrue(ui._url_matches_channel("http://flow-synth-svc:8081/video", "http://flow-synth-svc:8081/video"))
        self.assertTrue(ui._url_matches_channel("http://flow-synth-svc:8081/video/x", "http://flow-synth-svc:8081/video"))
        self.assertTrue(ui._url_matches_channel("http://flow-synth-svc:8081/video/x", "http://flow-synth-svc:8081/video/"))
        self.assertTrue(
            ui._url_matches_channel(
                "flow.google.com/project/54f21f13-8208-41b4-8697-aa84eb07dde6?pli=1",
                "https://flow.google.com/",
            )
        )
        self.assertTrue(ui._url_matches_channel("https://www.flowmusic.app/create", "https://www.flowmusic.app/"))
        self.assertFalse(ui._url_matches_channel("https://accounts.google.com/v3/signin", "https://flow.google.com/"))


class FlowBrowserUiRegressionTest(unittest.TestCase):
    def setUp(self) -> None:
        from scripts import flow_browser_ui as ui

        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.driver = ui.OfficialFlowUiDriver(
            state_dir=self.root / "state", media_root=self.root / "media", home_override=str(self.root),
        )

    def _write_editor_video(self, dest: pathlib.Path, duration: int, height: int = 720) -> None:
        fixture = self.root / f"{duration}s-{height}p.mp4"
        if not fixture.exists():
            ffmpeg = shutil.which("ffmpeg")
            if not ffmpeg:
                self.skipTest("验证官方详情下载的实际时长和分辨率需要 ffmpeg")
            subprocess.run([
                ffmpeg, "-v", "error", "-f", "lavfi", "-i", f"color=s={height * 16 // 9}x{height}:r=1:d={duration}",
                "-c:v", "libx264", "-preset", "ultrafast", str(fixture),
            ], check=True)
        shutil.copyfile(fixture, dest)

    def test_unverified_image_requests_stop_before_browser_interaction(self) -> None:
        from scripts.flow_browser_contract import UiDriverError, UiSubmitRequest

        first = self.root / "00_first_frame.png"
        last = self.root / "01_last_frame.png"
        first.touch()
        last.touch()
        for paths, params in (
            ((("first_frame", first),), {}),
            ((("first_frame", first), ("last_frame", last)), {}),
            ((("reference", first), ("reference", last)), {}),
            ((), {"hasFirstFrame": True}), ((), {"hasLastFrame": True}), ((), {"referenceImageCount": 2}),
        ):
            req = UiSubmitRequest(
                attempt_id="images", channel="flow_video", model_id="omni-flash-1.2", prompt="Pan",
                parameters=params, output_count=1, quote_id="q-images", max_credits=24,
                unit="flow_video_credits", image_paths=paths, output_dir=self.root,
            )
            with (self.subTest(paths=paths, params=params), mock.patch.object(self.driver, "_navigate_to_channel") as nav,
                  mock.patch.object(self.driver, "_run_atspi") as action):
                with self.assertRaises(UiDriverError) as error:
                    self.driver.submit(req)
                self.assertEqual((error.exception.code, error.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                nav.assert_not_called()
                action.assert_not_called()
                self.assertIsNone(self.driver._load_attempt_meta("images"))

    def test_ordinary_receipt_download_gates_on_submit_query_and_staged_replay(self) -> None:
        from scripts.flow_browser_contract import UiQueryRequest, UiSubmitRequest

        for channel, fmt, model in (("flow_music", "wav", "flow-lyria"), ("flow_video", "mp4", "omni-flash-1.2")):
            label = f"Download original {fmt.upper()}"
            for index, (name, text, desc, ready, *notices) in enumerate((
                ("Download 4K 50 credits", "", "", False), ("Download", "", "", False),
                (f"Download {fmt.upper()}", "", "", False), (label, "Upgrade", "", False),
                (label, "", "50 credits", False), (label, "", "", False, "Downloading this original costs 50 credits"),
                (label, "", "", False, "Upgrade to download the original"),
                (label, "", "", False, "Downloading this original", "costs 50 credits"),
                (label, "", "", False, "Downloading this original costs 0 credits",
                 "A fee of 50 credits applies when you download the original."),
                (label, "", "", True),
                (label, "", "", True, "Generation cost: 8 credits"),
                (label, "", "", True, "Downloading this original costs 0 credits"),
            )):
                attempt = f"{channel}-{index}"
                params = {"format": fmt} if channel == "flow_music" else {}
                req = UiSubmitRequest(attempt, channel, model, "Quiet lake", params, 1, "quote", 8,
                                      f"{channel}_credits", (), self.root)
                query = UiQueryRequest(attempt, channel, req.unit, model, params, None, self.root, {})
                state = ["enabled", "sensitive"]
                generate = {"index": 0, "role": "button", "name": "Generate 8 credits", "states": state}
                prompt_entry = {"index": 2, "role": "entry", "name": "Prompt", "text": req.prompt, "states": ["enabled", "editable", "sensitive"]}
                before = {"texts": [], "controls": [generate, prompt_entry], "cards": [], "address_url": self.driver._urls[channel]}
                download = {**generate, "index": 1, "name": name, "text": text, "description": desc}
                page = {**before, "controls": [generate, download, prompt_entry],
                        "cards": [{"card_id": "vid-order", "control_indices": [1], "texts": ["Ready", *notices]}]}
                media = self.root / f"{attempt}.{fmt}"
                media.touch()
                with (self.subTest(channel=channel, name=name, text=text, desc=desc, notices=notices),
                      mock.patch.object(self.driver, "_navigate_to_channel", side_effect=[before, page]),
                      mock.patch.object(self.driver, "_ensure_settings_and_apply_parameters", return_value=(before, model, False)),
                      mock.patch.object(self.driver, "_enter_prompt", return_value=before),
                      mock.patch("scripts.flow_browser_ui.extract_verifiable_quote", return_value={
                          "credits": 8, "observed_balance": None, "observed_output_count": 1}),
                      mock.patch.object(self.driver, "_snapshot", return_value=page),
                      mock.patch.object(self.driver, "_click_control") as click,
                      mock.patch.object(self.driver, "_download_bound_card_to_output_dir", return_value=(
                          media, "audio/wav" if channel == "flow_music" else "video/mp4")) as fetch):
                    for task in (self.driver.submit(req), self.driver.query(query)):
                        self.assertEqual(task.state, "succeeded" if ready else "unknown")
                        self.assertEqual(task.credits_quoted, 8)
                        self.assertIsNone(task.credits_spent)
                        self.assertIsNone(task.observed_balance_after)
                    click.assert_called_once_with(generate, not_submitted=False, submitting=True)
                    self.assertEqual(fetch.call_count, int(ready))
                    if ready:
                        self.assertEqual(fetch.call_args.kwargs["download_controls"][0]["receipt_id"], "vid-order")

    def test_receipt_changed_at_dispatch_returns_unknown_without_retry(self) -> None:
        from scripts import flow_browser_api as api
        from scripts.ultra_media_common import TaskLedger

        ledger = TaskLedger(self.root / "tasks.db")
        service = api.FlowBrowserApiService(ledger=ledger, driver=self.driver, media_root=self.root / "media")
        ledger.create_or_get(task_id="receipt-changed", kind="flow_music", idempotency_key="receipt-changed",
                             request={"modelId": "flow-lyria", "parameters": {"format": "wav"}},
                             external_meta={"unit": "flow_music_credits", "creditsQuoted": 8})
        ledger.update("receipt-changed", status="submitted", external_id="track-1")
        snap = {"address_url": self.driver._urls["flow_music"], "texts": [],
                "cards": [{"card_id": "track-1", "control_indices": [0], "texts": ["Ready"]}],
                "controls": [{"index": 0, "role": "button", "name": "Download original WAV",
                              "states": ["enabled", "sensitive"]}]}
        with (mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap),
              mock.patch.object(self.driver, "_run_atspi", return_value={"do_action": False}) as action,
              mock.patch.object(self.driver, "_click_bbox") as mouse):
            status, result = service.handle_get_task("receipt-changed")
            self.assertEqual((status, result["state"], result["code"]), (200, "unknown", "MEDIA_UNAVAILABLE"))
            self.assertEqual(result["creditsQuoted"], 8)
            self.assertNotIn("creditsSpent", result)
            action.assert_called_once_with("download_receipt", "track-1", snap["address_url"], "0",
                                           "button", "Download original WAV", "wav", not_submitted=False)
            mouse.assert_not_called()

    def test_staged_recovery_separates_quote_balance_and_recorded_charge(self) -> None:
        from scripts import flow_browser_api as api
        from scripts.ultra_media_common import TaskLedger

        ledger = TaskLedger(self.root / "tasks.db")
        service = api.FlowBrowserApiService(ledger=ledger, driver=self.driver, media_root=self.root / "media")
        for case, after, charge in (
            ("legacy-quote-only", None, None), ("observed-delta", 25019, None), ("unattributed-legacy-charge", 25026, 24),
        ):
            with self.subTest(case=case), mock.patch.object(self.driver, "_navigate_to_channel") as navigate:
                staged = self.root / "media" / case / "raw" / "original.mp4"
                staged.parent.mkdir(parents=True)
                copy_sample_mp4_or_minimal(staged)
                record = {"task_id": "vid-order", "credits_quoted": 24, "observed_balance_before": 25050,
                          "staged_media_path": str(staged), "content_type": "video/mp4"}
                if after is not None:
                    record["observed_balance_after"] = after
                self.driver._save_attempt_meta(case, record)
                meta = {"unit": "flow_video_credits", "creditsQuoted": 24}
                if charge is not None:
                    meta["creditsSpent"] = charge
                ledger.create_or_get(task_id=case, kind="flow_video", idempotency_key=case,
                                     request={"modelId": "omni-flash-1.2", "parameters": {}}, external_meta=meta)
                for _ in range(2):
                    status, result = service.handle_get_task(case)
                    self.assertEqual((status, result["state"], result["creditsQuoted"]), (200, "succeeded", 24))
                    self.assertNotIn("creditsSpent", result)
                    if after is not None:
                        self.assertEqual(result["observedBalanceDelta"], after - 25050)
                    else:
                        self.assertNotIn("observedBalanceDelta", result)
                if charge is not None:
                    self.assertEqual(ledger.get(case)["external_meta"]["creditsSpent"], charge)
                navigate.assert_not_called()

    def test_unpriced_member_music_and_title_bound_download(self) -> None:
        from scripts.flow_browser_contract import UiQuoteRequest, UiDriverError

        title = "Frame abcdef0123456789"
        def ctl(role, name, index=1, *extra):
            return dict(role=role, name=name, states=["enabled", "sensitive", *extra], index=index, text="", description="")
        base = dict(address_url="flowmusic.app/session/abc", texts=["MEMBER"], cards=[],
                    controls=[ctl("button", "Generate"), ctl("entry", "Sound description", 2)])
        req = UiQuoteRequest("flow_music", "flow-lyria", "Piano", {"format":"mp3"})
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=base),
            mock.patch.object(self.driver, "_ensure_settings_and_apply_parameters", return_value=(base, "Lyria 3.5", False)),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(650, base)) as balance,
        ):
            self.assertIsNone(self.driver.quote(req).credits)
            for value in (0, None):
                balance.return_value = (value, base)
                with self.assertRaises(UiDriverError):
                    self.driver.quote(req)
            balance.return_value = (650, base)
            base["texts"] = []
            with self.assertRaises(UiDriverError):
                self.driver.quote(req)
        song = dict(base, controls=[ctl("button", "Open details for " + title),
                                    ctl("button", "More options for " + title, 5),
                                    ctl("button", "More options for Other", 6)])
        menu = dict(base, controls=[ctl("menu item", "Download", 10, "expandable")])
        formats = dict(base, controls=[ctl("menu item", "MP3", 12), ctl("menu item", "WAV", 13)])
        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=[menu, formats]),
            mock.patch.object(self.driver, "_click_control") as click,
        ):
            self.assertIsNone(self.driver._music_take_download(base, title, "mp3")[0])
            choice, _ = self.driver._music_take_download(song, title, "mp3")
            self.assertEqual(choice["index"], 12)
            self.assertEqual([call.args[0]["index"] for call in click.call_args_list], [5, 10])
        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=[menu, dict(formats, texts=["Pay 10 credits"]), base]),
            mock.patch.object(self.driver, "_click_control"), mock.patch.object(self.driver, "_press_escape"),
        ):
            self.assertIsNone(self.driver._music_take_download(song, title, "wav")[0])

    def test_music_progress_and_balance_after_dismissing_download_menu(self) -> None:
        from scripts.flow_browser_contract import UiQueryRequest

        title = "Frame abcdef0123456789"
        page = "flowmusic.app/session/example"
        menu = dict(address_url=page, texts=[], cards=[], controls=[])
        query = UiQueryRequest("att-music", "flow_music", "flow_music_credits", "flow-lyria",
                               {"format": "mp3"}, None, self.root / "audio", {})
        meta = {"music_page": page, "music_title": title, "requested_format": "mp3", "observed_balance_before": 100}
        with (
            mock.patch.object(self.driver, "_load_attempt_meta", return_value=meta),
            mock.patch.object(self.driver, "_resolve_bound_card", return_value=(None, None)),
            mock.patch.object(self.driver, "_navigate_to_channel") as navigate,
        ):
            for text in (f'Creating "{title}"...', f"Generating {title}..."):
                navigate.return_value = dict(menu, texts=[text])
                self.assertEqual(self.driver.query(query).state, "submitted")
            navigate.return_value = dict(menu, texts=["Generating Frame 0123456789abcdef..."])
            self.assertEqual(self.driver.query(query).state, "unknown")
            navigate.return_value = dict(menu, address_url=page + "-other", texts=[f"Generating {title}..."])
            self.assertEqual(self.driver.query(query).state, "unknown")

        # 真机下载菜单只包含格式选项，关闭后账号按钮才重新进入可访问树。
        settings = {"name": "Settings menu", "role": "button", "index": 7, "states": ["enabled"]}
        composer = dict(menu, controls=[settings])
        panel = dict(menu, controls=[{"role": "link", "name": "95 credits"}])
        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=[composer, panel, composer]),
            mock.patch.object(self.driver, "_click_control") as click,
            mock.patch.object(self.driver, "_press_escape"),
        ):
            balance, _ = self.driver._read_balance_from_account_panel(menu, not_submitted=False, refresh_before_click=True)
            self.assertEqual(balance, 95)
            click.assert_called_once_with(settings, not_submitted=False)

    def test_music_quote_requires_price_on_generation_control(self) -> None:
        from scripts import flow_browser_ui as ui

        generate = {"index": 1, "role": "button", "name": "Generate", "states": ["enabled", "sensitive"]}
        download = {**generate, "index": 2, "name": "Download cost: 0 credits"}
        base = {"texts": ["Model: Lyria 3 Pro"], "controls": [generate]}
        for case, change in (
            ("bare balance", {"texts": [*base["texts"], "30620 credits"]}),
            ("download button", {"controls": [download, generate]}),
            ("download text", {"texts": [*base["texts"], download["name"]]}),
            ("membership", {"controls": [generate, {**download, "name": "Membership cost: 299 credits"}]}),
            ("member total", {"controls": [{**generate, "text": "Total cost: 299 credits", "description": "Annual membership"}]}),
            ("other operation", {"texts": [*base["texts"], "Total operation cost: 17 credits"]}),
            ("separate chip", {"texts": [*base["texts"], "This generation will cost", "30620 credits"],
                               "controls": [generate, {**download, "role": "link", "name": "30620 credits"}]}),
            ("download description", {"controls": [{**generate, "description": download["name"]}]}),
            ("download price", {"controls": [{**generate, "name": "Create", "text": "Total cost: 4 credits",
                                              "description": "Download price"}]}),
            ("bare description", {"controls": [{**generate, "description": "30620 credits"}]}),
            ("bundle", {"controls": [{**generate, "name": "Generate 6000 credits per month"}]}),
            ("conflicting prices", {"controls": [{**generate, "name": "Create 12 credits", "description": "Total cost: 5 credits"}]}),
            ("old card action", {"controls": [{**download, "name": "Generate 8 credits"}, generate],
                                 "cards": [{"card_id": "old", "control_indices": [2]}]}),
        ):
            with self.subTest(case=case):
                with self.assertRaises(ui.UiDriverError) as error:
                    ui.extract_verifiable_quote({**base, **change}, channel="flow_music", model_id="flow-lyria")
                self.assertEqual((error.exception.code, error.exception.not_submitted), ("QUOTE_UNAVAILABLE", True))

        for label, description, expected in (
            ("Create 8 credits", "", 8),
            ("Generate (Total cost: 12 credits)", "", 12),
            ("Generate music", "Total operation cost: 0 credits", 0),
            ("Create", "This generation will cost 6 credits", 6),
            ("Generate 2 tracks", "Total cost: 14 credits", 14),
        ):
            with self.subTest(label=label):
                snap = {**base, "controls": [download, {**generate, "name": label, "description": description}]}
                quote = ui.extract_verifiable_quote(snap, channel="flow_music", model_id="flow-lyria")
                self.assertEqual(quote["credits"], expected)
        priced = {**generate, "name": "Create 8 credits"}
        for texts in (["30620 credits"], ["Membership includes Lyria 3 Pro"], ["Membership model: Lyria 3 Pro"]):
            with self.subTest(texts=texts):
                with self.assertRaises(ui.UiDriverError) as error:
                    ui.extract_verifiable_quote({"controls": [priced], "texts": texts}, channel="flow_music", model_id="flow-lyria")
                self.assertEqual((error.exception.code, error.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))

    def test_music_submit_rechecks_the_enabled_button(self) -> None:
        from scripts.flow_browser_contract import UiDriverError, UiSubmitRequest

        button = {"index": 0, "role": "button", "name": "Create 8 credits", "states": []}
        prompt_entry = {"index": 1, "role": "entry", "name": "Sound description", "text": "Quiet guitar", "states": ["enabled", "editable", "sensitive"]}
        priced = {"texts": ["Model: Lyria 3 Pro", "Balance: 50 credits"], "controls": [button, prompt_entry], "cards": []}
        req = UiSubmitRequest(
            attempt_id="changed-button", channel="flow_music", model_id="flow-lyria", prompt="Quiet guitar",
            parameters={"format": "wav"}, output_count=1, quote_id="q-music", max_credits=8,
            unit="flow_music_credits", image_paths=(), output_dir=self.root / "raw",
        )
        for fields, code in (
            ({"name": "Create"}, "QUOTE_UNAVAILABLE"),
            ({"name": "Create 12 credits"}, "PRICE_EXCEEDED"),
            ({"name": "Create 7 credits"}, "QUOTE_MISMATCH"),
            ({"name": "Create", "text": "Total cost: 4 credits", "description": "Download price"}, "QUOTE_UNAVAILABLE"),
        ):
            enabled = {**button, **fields, "states": ["enabled", "sensitive"]}
            with (
                self.subTest(fields=fields),
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=priced),
                mock.patch.object(self.driver, "_enter_prompt", return_value=priced),
                mock.patch.object(self.driver, "_snapshot", return_value={**priced, "controls": [enabled, prompt_entry]}),
                mock.patch.object(self.driver, "_click_control") as click,
            ):
                with self.assertRaises(UiDriverError) as error:
                    self.driver.submit(req)
                self.assertEqual((error.exception.code, error.exception.not_submitted), (code, True))
                click.assert_not_called()
                self.assertIsNone(self.driver._load_attempt_meta(req.attempt_id))

    def test_generate_dispatch_and_replay(self) -> None:
        from scripts import flow_browser_api as api
        from scripts.ultra_media_common import TaskLedger

        button = {"index": 0, "role": "button", "name": "Create 8 credits", "states": ["enabled", "sensitive"],
                  "bbox": [10, 10, 80, 30]}
        prompt_entry = {"index": 1, "role": "entry", "name": "Sound description", "text": "Quiet guitar",
                        "states": ["enabled", "editable", "sensitive"]}
        before = {"texts": ["Model: Lyria 3 Pro", "Balance: 50 credits"], "controls": [button, prompt_entry], "cards": []}
        pending_card = {"card_id": "new-track", "texts": ["Generating"], "control_indices": []}
        after = {**before, "cards": [pending_card]}
        service = api.FlowBrowserApiService(
            ledger=TaskLedger(self.root / "tasks.db"), driver=self.driver, media_root=self.root / "media",
        )
        body = {"channel": "flow_music", "modelId": "flow-lyria", "prompt": "Quiet guitar",
                "parameters": {"format": "wav"}, "outputCount": 1}
        for case, reply, expected in (
            ("lost-reply", {"do_action": False, "action_attempted": True}, "unknown"),
            ("no-action", {"do_action": False, "action_attempted": False}, "submitted"),
        ):
            with (
                self.subTest(case=case),
                mock.patch.object(self.driver, "_navigate_to_channel", return_value=before) as navigate,
                mock.patch.object(self.driver, "_enter_prompt", return_value=before),
                mock.patch.object(self.driver, "_run_atspi", return_value=reply) as atspi,
                mock.patch.object(self.driver, "_click_bbox") as mouse,
                mock.patch.object(self.driver, "_snapshot", return_value=after),
            ):
                _, quote = service.handle_quote(body)
                task = {**body, "attemptId": case, "quoteId": quote["quoteId"], "unit": quote["unit"], "maxCredits": 8}
                status, result = service.handle_create_task(task)
                self.assertEqual((status, result["state"], result["notSubmitted"]), (202, expected, False))
                if expected == "submitted":
                    self.assertEqual(result["taskId"], pending_card["card_id"])
                    navigate.return_value = after
                else:
                    self.assertEqual(result["code"], "BROWSER_UNAVAILABLE")
                    self.assertIsNone(result.get("taskId"))
                replay_status, replay = service.handle_create_task(task)
                self.assertEqual((replay_status, replay["state"]), (200, expected))
                atspi.assert_called_once_with("act", "0", "click", not_submitted=False)
                if expected == "submitted":
                    mouse.assert_called_once_with(button["bbox"], not_submitted=False)
                else:
                    mouse.assert_not_called()

        with (
            mock.patch.object(self.driver, "_run_atspi", return_value={"do_action": False, "action_attempted": True}),
            mock.patch.object(self.driver, "_click_bbox") as mouse,
        ):
            from scripts.flow_browser_contract import UiDriverError
            with self.assertRaises(UiDriverError) as error:
                self.driver._click_control({
                    **button, "name": "Download original WAV", "receipt_id": "track-1",
                    "receipt_url": self.driver._urls["flow_music"], "format": "wav",
                }, not_submitted=False)
            self.assertEqual(error.exception.state, "unknown")
            mouse.assert_not_called()

    def test_video_multiline_history_and_pending_hd_stay_on_verified_editor(self) -> None:
        from scripts import flow_browser_ui as ui
        from scripts.flow_browser_contract import UiQueryRequest

        prompt = "第2镜，跟拍小船\n同一片湖面\n光线连续。"
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        addr = "flow.google.com/project/sail/edit/asset"
        meta = {"project_id": "sail", "verified_asset_id": "asset", "verified_tile_id": "clip-two",
                "duration_seconds": 15, "submitted": True, "task_id": bound, "is_grid_tile": True,
                "pre_click_cards_observed": True, "pre_click_card_ids": []}
        req = UiQueryRequest(attempt_id="two", channel="flow_video", unit="flow_video_credits",
                             model_id="omni-flash-1.2", parameters={"durationSeconds": 15}, task_id=bound,
                             output_dir=self.driver._media_root / "two" / "raw", meta={}, prompt=prompt)
        hd = {"role": "menu item", "name": "1080p 已高清重塑", "text": "1080p 已高清重塑",
              "description": "0 点", "in_menu": True, "states": ["enabled", "sensitive"]}
        hd_unpriced = {**hd, "description": ""}
        original = {**hd_unpriced, "name": "720p 原始尺寸", "text": "720p 原始尺寸"}
        ready = {"address_url": addr, "history_texts": [prompt], "video_duration_seconds": 15,
                 "controls": [original, hd]}
        waiting = {**ready, "controls": [original, {**hd, "states": ["showing"]}]}
        # 无价 1080p（含禁用态）必须立刻回退原生 720p，不触发 pending_hd 轮询也不点 1080p。
        for unpriced_ctrls in ([original, hd_unpriced], [original, {**hd_unpriced, "states": ["showing"]}]):
            with (mock.patch.object(self.driver, "_snapshot") as read,
                  mock.patch.object(self.driver, "_click_control") as click):
                choice, _ = self.driver._renamed_video_download(req, {**ready, "controls": unpriced_ctrls}, meta, bound)
                self.assertEqual(choice and choice["name"], original["name"])
                self.assertEqual(choice and choice["download_option"], "720p_original")
                read.assert_not_called()
                click.assert_not_called()
        collapsed = "  ".join(prompt.splitlines())
        for history, expected in (
            ([prompt], hd), ([collapsed], hd), ([prompt.replace("\n", "\r\n\t")], hd),
            (prompt.splitlines(), None), ([prompt[:-1]], None), ([collapsed + " 多余文本"], None),
            ([prompt.replace("2镜", "1镜")], None), ([prompt.replace("\n", "")], None),
            ([collapsed, collapsed], None), ("前缀" + prompt, None),
        ):
            with (self.subTest(history=history), mock.patch.object(self.driver, "_snapshot") as read,
                  mock.patch.object(self.driver, "_click_control") as click):
                choice, _ = self.driver._renamed_video_download(req, {**ready, "history_texts": history}, meta, bound)
                self.assertEqual(choice and choice["name"], expected and expected["name"])
                read.assert_not_called()
                click.assert_not_called()
        for changes, expected in (
            ({}, hd), ({"history_texts": [collapsed]}, hd), ({"history_texts": prompt.splitlines()}, None),
            ({"address_url": addr + "2"}, None), ({"address_url": addr.replace("sail", "other")}, None),
            ({"video_duration_seconds": 8}, None), ({"controls": []}, None),
            ({"controls": [original, {**hd, "description": "Costs 5 credits"}]}, original),
            ({"controls": [original, hd, hd]}, original),
        ):
            with (self.subTest(changes=changes), mock.patch.object(ui.time, "sleep"),
                  mock.patch.object(self.driver, "_snapshot", return_value={**ready, **changes}) as read,
                  mock.patch.object(self.driver, "_click_control") as click):
                choice, _ = self.driver._renamed_video_download(req, waiting, meta, bound)
                self.assertEqual(choice and choice["name"], expected and expected["name"])
                self.assertEqual(read.call_count, 1)
                self.assertLessEqual(read.call_args.kwargs["timeout_s"], ui.FLOW_VIDEO_HD_MENU_WAIT_S)
                self.assertGreaterEqual(read.call_args.kwargs["timeout_s"], 7.0)
                click.assert_not_called()
        with (mock.patch.object(ui.time, "monotonic", side_effect=[0, 0, ui.FLOW_VIDEO_HD_MENU_WAIT_S + 1]), mock.patch.object(ui.time, "sleep"),
              mock.patch.object(self.driver, "_snapshot") as read):
            choice, _ = self.driver._renamed_video_download(req, waiting, meta, bound)
            self.assertIsNone(choice)
            read.assert_not_called()

        # 下载回执未到时，同一镜再次查询不能重开菜单或补点 720p。
        download = {"role": "button", "name": "下载媒体内容", "states": ["enabled", "sensitive"]}
        detail = {**ready, "history_texts": [collapsed], "controls": [download], "cards": [], "texts": []}
        menu = {**detail, "controls": ready["controls"]}
        self.driver._save_attempt_meta(req.attempt_id, meta)
        self.driver._download_timeout_s = 0
        with (mock.patch.object(self.driver, "_navigate_to_channel", return_value=detail),
              mock.patch.object(self.driver, "_snapshot", side_effect=[waiting, menu, menu]),
              mock.patch.object(self.driver, "_click_control") as click,
              mock.patch.object(self.driver, "_press_key") as keyboard, mock.patch.object(ui.time, "sleep")):
            for _ in range(2):
                with self.assertRaises(ui.UiDriverError) as timeout:
                    self.driver.query(req)
                self.assertEqual(timeout.exception.code, "MEDIA_UNAVAILABLE")
            self.assertEqual([call.args[0]["name"] for call in click.call_args_list], [download["name"], hd["name"]])
            keyboard.assert_not_called()

    def test_renamed_video_query_and_recovery(self) -> None:
        from scripts.flow_browser_contract import UiQueryRequest

        prompt = "A paper sailboat drifting across calm water, ending beside the pier."
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        project = "https://flow.google.com/project/sail"
        title = "Paper sailboat floating in water"
        card = {"name": title, "is_grid_tile": True, "card_id": "tile-2d68085a14d4c277-1", "video_thumbnail": True, "bbox": [40, 60, 300, 180]}
        grid = {"address_url": project, "controls": [], "texts": [], "cards": [card]}
        meta = {"submitted": True, "task_id": bound, "project_id": "sail", "pre_click_cards_observed": True,
                "pre_click_card_ids": [], "credits_quoted": 24}
        def button(label, role="button"):
            return {"role": role, "name": label, "text": label, "description": "", "index": 0,
                    "states": ["enabled", "sensitive"], "in_menu": role == "menu item"}
        back = button("返回按钮，用于前往上一页")
        download = button("下载媒体内容")
        original = button("720p 原始尺寸", "menu item")
        paid = button("4K 已高清重塑 · 消耗 50 个点数", "menu item")
        hd_unpriced = button("1080p 已高清重塑", "menu item")
        hd_en_unpriced = button("1080p Upscaled", "menu item")
        hd = {**hd_unpriced, "description": "0 点"}
        hd_en = {**hd_en_unpriced, "description": "Already included"}
        title_entry = {**button("可编辑文本", "entry"), "text": title}
        old_title = "Earlier sailboat"
        old_id = "tile-" + hashlib.sha256(old_title.encode()).hexdigest()[:16] + "-1"
        old = {**card, "name": old_title, "card_id": old_id}
        multi = {**meta, "pre_click_card_ids": [old_id]}
        multi_grid = {**grid, "cards": [old, card]}
        paid_grid = button("Download 4K 50 credits")
        other_prompt = prompt[:48] + " other"
        other_id = "tile-" + hashlib.sha256(other_prompt.encode()).hexdigest()[:16] + "-1"
        reused = {**grid, "controls": [paid_grid], "cards": [
            {**card, "name": prompt, "card_id": bound, "control_indices": [0]}]}
        detail = {**grid, "cards": [], "address_url": project + "/edit/asset", "history_texts": [prompt],
                  "eight_seconds": True, "controls": [title_entry, download, back]}
        menu = {**detail, "controls": [paid, original]}
        covered_grid = {**reused, "controls": [{**paid_grid, "in_grid": True, "bbox": card["bbox"]}]}
        hover_grid = {**grid, "controls": [{**paid_grid, "in_grid": True, "bbox": card["bbox"]}]}
        second_title = "Another distinct sailboat"
        second_id = "tile-" + hashlib.sha256(second_title.encode()).hexdigest()[:16] + "-1"
        second_ready = {**card, "name": second_title, "card_id": second_id}
        long_meta = {**meta, "duration_seconds": 15}
        late_meta = {**long_meta, "task_id": None, "expected_tile_id": bound}
        long_detail = {**detail, "video_duration_seconds": 15, "eight_seconds": False}
        long_menu = {**long_detail, "controls": [original, hd, paid]}
        disabled = {**long_menu, "controls": [original, {**hd, "states": ["showing"]}, paid]}
        for case, record, start, snapshots, expected_controls, boxes, success in (
            ("long-hd", long_meta, grid, [long_detail, long_menu], [download, hd], 1, True),
            ("late-renamed", late_meta, grid, [long_detail, long_menu], [download, hd], 1, True),
            ("late-renamed-foreign", late_meta, grid, [{**long_detail, "history_texts": [other_prompt]}], [], 1, False),
            ("late-renamed-wrong-duration", late_meta, grid, [detail], [], 1, False),
            ("late-renamed-duplicate", late_meta, {**grid, "cards": [card, second_ready]}, [], [], 0, False),
            ("long-en", long_meta, grid, [long_detail, {**long_menu, "controls": [paid, hd_en, original]}],
             [download, hd_en], 1, True),
            ("long-old-player", long_meta, grid, [detail], [], 1, False),
            ("old-long-player", meta, grid, [long_detail], [], 1, False),
            ("long-menu-drift", long_meta, grid, [long_detail, menu], [download], 1, False),
            ("long-bound", {**long_meta, "verified_asset_id": "asset", "verified_tile_id": card["card_id"]},
             {**grid, "cards": [{**second_ready, "bbox": [400, 60, 300, 180]}, card]},
             [long_detail, long_menu], [download, hd], 1, True),
            ("hd-disabled", long_meta, grid, [long_detail, *([disabled] * 5)], [download, original], 1, True),
            *[(f"hd-fallback-{i}", long_meta, grid,
               [long_detail, {**long_menu, "controls": [original, *items, paid]}], [download, original], 1, True)
              for i, items in enumerate((
                  [], [hd, hd_en], [hd_unpriced], [hd_en_unpriced],
                  [button("1080p 已高清重塑 · 消耗 10 个点数", "menu item")],
                  [{**hd, "description": "Upgrade to Pro"}], [{**hd, "text": "Costs 5 credits"}],
                  [button("1080p HD", "menu item")],
                  [{**hd, "in_menu": False}], [{**hd, "in_grid": True}], [{**hd, "text": ""}],
              ))],
            ("grid", meta, grid, [detail, menu], [download, original], 1, True),
            ("multiple-distinct", multi, multi_grid, [detail, menu], [download, original], 1, True),
            ("reordered", multi, multi_grid, [{**detail, "address_url": project + "/edit/old-asset",
                "controls": [{**title_entry, "text": old_title}, download]}], [], 1, False),
            ("missing-old", multi, grid, [detail, menu], [download, original], 1, True),
            ("additional-pending", meta, {**grid, "cards": [card, {**old, "video_thumbnail": False}]}, [detail, menu], [download, original], 1, True),
            ("multi-output-distinct", multi, {**grid, "cards": [card, second_ready, old]}, [detail, menu], [download, original], 1, True),
            ("duplicate-old-title", multi, {**grid, "cards": [old, {**old, "card_id": old_id[:-1] + "2"}]}, [], [], 0, False),
            ("covered-center", meta, covered_grid, [covered_grid], [], 0, False),
            ("hover-cleared", meta, hover_grid, [grid, detail, menu], [download, original], 1, True),
            ("reused-paid", meta, reused, [{**detail, "controls": [title_entry, download]}], [], 1, False),
            ("same-id-original", meta, reused, [{**detail, "controls": [{**title_entry, "text": prompt}, download]}, menu],
             [download, original], 1, True),
            ("unbound-prefix", {**meta, "task_id": None, "prompt_snippet": prompt[:48]}, {**reused, "cards": [
                {**card, "name": other_prompt, "card_id": other_id, "control_indices": [0]}]},
             [], [], 0, False),
            ("mounting-detail", meta, grid, [{**detail, "history_texts": []}, detail, menu], [download, original], 1, True),
            ("unverified-detail", meta, detail, [grid, detail, menu], [back, download, original], 1, True),
            ("legacy-detail", {**meta, "verified_asset_id": "asset"}, detail, [grid, detail, menu],
             [back, download, original], 1, True),
            ("verified-detail", {**meta, "verified_asset_id": "asset", "verified_tile_id": card["card_id"]}, detail, [menu], [download, original], 0, True),
            ("open-menu", {**meta, "verified_asset_id": "asset", "verified_tile_id": card["card_id"]}, menu, [], [original], 0, True),
            ("missing-baseline", {**meta, "pre_click_cards_observed": False}, grid, [], [], 0, False),
            ("missing-project", {**meta, "project_id": None}, grid, [], [], 0, False),
            ("unrelated-project", meta, {**grid, "address_url": project + "2"}, [], [], 0, False),
            ("insecure", meta, {**grid, "address_url": project.replace("https:", "http:")}, [], [], 0, False),
            ("wrong-hash", {**meta, "task_id": "tile-0000000000000000-1"}, grid, [], [], 0, False),
            ("old", {**meta, "pre_click_card_ids": [card["card_id"]]}, grid, [], [], 0, False),
            ("duplicate", meta, {**grid, "cards": [card, {**card, "card_id":card["card_id"][:-1] + "2"}]}, [], [], 0, False),
            ("two-ready", meta, {**grid, "cards": [card, {**card, "card_id":"tile-1111111111111111-1"}]}, [], [], 0, False),
            ("no-image", meta, {**grid, "cards": [{**card, "video_thumbnail": False}]}, [], [], 0, False),
            ("wrong-detail", meta, grid, [{**detail, "address_url":project + "2/edit/asset"}], [], 1, False),
            ("textbox", meta, grid, [{**detail, "controls": [button(prompt, "entry"), download],
                                      "history_texts": [prompt[:-1]], "texts": [prompt]}], [], 1, False),
            ("duration", meta, grid, [{**detail, "eight_seconds": False}], [], 1, False),
            ("paid-description", meta, grid, [detail, {**menu, "controls": [
                {**original, "description": "此选项消耗 50 点"}]}], [download], 1, False),
            ("paid-text", meta, grid, [detail, {**menu, "controls": [
                {**original, "text": "This option costs 50 credits"}]}], [download], 1, False),
            ("hd-description", meta, grid, [detail, {**menu, "controls": [
                {**original, "description": "1080p HD"}]}], [download], 1, False),
            ("paid-only", meta, grid, [detail, {**menu, "controls": [paid]}], [download], 1, False),
            ("outside-menu", meta, grid, [detail, {**menu, "controls": [{**original, "in_menu": False}]}], [download], 1, False),
        ):
            with self.subTest(case=case):
                self.driver._save_attempt_meta(case, dict(record))
                req = UiQueryRequest(attempt_id=case, channel="flow_video", unit="flow_video_credits",
                                     model_id="omni-flash-1.2", parameters=(
                                         {"durationSeconds": 15} if "duration_seconds" in record else {}
                                     ), task_id=record["task_id"],
                                     output_dir=self.driver._media_root / case / "raw", meta={}, prompt=prompt)
                def click(ctrl, *, not_submitted):
                    self.assertEqual(ctrl["verified_editor"], "flow.google.com/project/sail/edit/asset")
                    if ctrl["name"] in (original["name"], hd["name"], hd_en["name"]):
                        self._write_editor_video(self.driver._browser_downloads_dir / "sail.mp4",
                                                 record.get("duration_seconds", 8), 1080 if ctrl["name"] == hd["name"] else 720)
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", return_value=start) as navigate,
                    mock.patch.object(self.driver, "_snapshot", side_effect=snapshots),
                    mock.patch.object(self.driver, "_move_mouse") as move_mouse,
                    mock.patch.object(self.driver, "_click_bbox") as mouse,
                    mock.patch.object(self.driver, "_click_control", side_effect=click) as controls,
                ):
                    result = self.driver.query(req)
                    self.assertEqual(result.task_id, card["card_id"] if case == "late-renamed" else req.task_id)
                    self.assertEqual(result.state, "succeeded" if success else "unknown")
                    if case in ("unbound-prefix", "reordered", "reused-paid"):
                        self.assertEqual(self.driver._load_attempt_meta(case), record)
                    if success:
                        facts = verify_media_file(result.media_path, "video")
                        if "height" in facts:
                            measured = self.driver._load_attempt_meta(case)["download_facts"]
                            self.assertEqual(measured["height"], 1080 if case in ("long-hd", "late-renamed", "long-bound") else 720)
                            self.assertEqual(measured["duration_ms"], record.get("duration_seconds", 8) * 1000)
                        self.assertEqual(self.driver.query(req).media_path, result.media_path)
                        wrong = dataclasses.replace(req, parameters={"durationSeconds": 8 if req.parameters else 15})
                        self.assertEqual(self.driver.query(wrong).state, "unknown")
                    navigate.assert_called_once()
                    self.assertEqual([c.args[0]["name"] for c in controls.call_args_list], [c["name"] for c in expected_controls])
                    self.assertEqual(mouse.call_args_list, [mock.call(card["bbox"], not_submitted=False)] * boxes)
                    if boxes or case == "covered-center":
                        move_mouse.assert_called_once_with(4, 4, not_submitted=False)

    def test_legacy_receipt_requires_evidence_and_ignores_other_card_errors(self) -> None:
        from scripts.flow_browser_contract import UiQueryRequest

        prompt = "Slow pan over a quiet lake"
        failed = {"card_id": "tile-old-1", "texts": ["Another prompt", "Verification failed"], "control_indices": []}
        ready = {"card_id": "old-media", "texts": ["Another prompt", "Ready"], "control_indices": [0]}
        download = {"index": 0, "role": "button", "name": "Download original MP4", "states": ["enabled", "sensitive"]}
        matched = {**failed, "card_id": "tile-match-1", "name": prompt, "texts": [prompt, "Verification failed"]}
        matched_ready = {**ready, "name": prompt, "texts": [prompt, "Ready"]}
        for case, baseline, cards, extra_texts, state, task_id, code in (
            ("missing", {}, [ready], [], "unknown", None, None),
            ("empty", {"pre_click_card_ids": []}, [failed], [], "unknown", None, None),
            ("incomplete-baseline", {"pre_click_card_ids": [None]}, [failed], [], "unknown", None, None),
            ("native-baseline", {"pre_click_card_ids": ["old-native-id"]}, [failed], [], "unknown", None, None),
            ("known-old", {"pre_click_card_ids": [failed["card_id"]]}, [failed], [], "unknown", None, None),
            ("unscoped-cache", {"post_click_failure_code": "PROVIDER_REJECTED"}, [failed], [], "unknown", None, None),
            ("legacy-page-cache", {"page_failure_code": "GENERATION_FAILED"}, [], [], "unknown", None, None),
            ("submit-page-cache", {"submit_page_failure_code": "GENERATION_FAILED"}, [], [], "failed", None, "GENERATION_FAILED"),
            ("no-hint", {"prompt_snippet": ""}, [failed], [], "unknown", None, None),
            ("unique-hint", {"pre_click_card_ids": ["tile-before"]}, [failed, matched], [], "failed", matched["card_id"], "PROVIDER_REJECTED"),
            ("ready-hint", {}, [matched_ready], [], "unknown", None, None),
            ("bound-ready", {"task_id": ready["card_id"]}, [matched_ready], [], "succeeded", ready["card_id"], None),
            ("labelled-hint", {"pre_click_card_ids": ["tile-before"]}, [{**failed, "texts": ["Prompt: " + prompt, "Verification failed"]}],
             [], "failed", failed["card_id"], "PROVIDER_REJECTED"),
            ("ambiguous-hint", {"pre_click_card_ids": ["tile-before"]}, [matched, {**matched, "card_id": "tile-match-2"}], [], "unknown", None, None),
            ("bound", {"task_id": failed["card_id"]}, [failed], [], "failed", failed["card_id"], "PROVIDER_REJECTED"),
            ("new-grid-id", {"pre_click_card_ids": ["tile-before"], "prompt_snippet": "lake"},
             [{**failed, "card_id": "tile-other", "name": "desert"}], [], "unknown", None, None),
            ("page-toast", {}, [failed], ["Generation failed"], "unknown", None, None),
            ("bound-missing", {"task_id": "original"}, [failed], ["Generation failed"], "unknown", "original", None),
        ):
            with self.subTest(case=case):
                meta = {"submitted": True, "task_id": None, "prompt_snippet": prompt, "pre_click_texts": [prompt], **baseline}
                self.driver._save_attempt_meta(case, meta)
                snap = {"address_url": self.driver._urls["flow_video"], "cards": cards, "controls": [download],
                        "texts": [prompt, *(t for card in cards for t in card["texts"]), *extra_texts]}
                req = UiQueryRequest(attempt_id=case, channel="flow_video", unit="flow_video_credits",
                                     model_id="omni-flash-1.2", parameters={}, task_id=None, output_dir=self.root / case, meta={})
                with (
                    mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap),
                    mock.patch.object(self.driver, "_download_bound_card_to_output_dir",
                                      return_value=(req.output_dir / "media.mp4", "video/mp4")) as fetch,
                ):
                    result = self.driver.query(req)
                    if state == "succeeded":
                        fetch.assert_called_once()
                        self.assertEqual(fetch.call_args.kwargs["download_controls"], [
                            {**download, "format": "mp4", "receipt_id": task_id, "receipt_url": snap["address_url"]}
                        ])
                    else:
                        fetch.assert_not_called()
                    if extra_texts:
                        snap["texts"].remove(extra_texts[0])
                        self.assertEqual(self.driver.query(req).code, code)
                self.assertEqual((result.state, result.task_id, result.code), (state, task_id, code))
                self.assertIs(result.not_submitted, False)
                self.assertIsNone(result.credits_spent)
                if state == "unknown":
                    self.assertEqual(self.driver._load_attempt_meta(case), meta)

    def test_verify_media_file_webm_and_64b_head_read_and_ledger_wal(self) -> None:
        from ultra_media_common import MediaValidationError, TaskLedger

        # 1) verify_media_file 放行 EBML/WebM 且绝不整文件 read_bytes（仅读前 64B 防大视频 OOM）
        webm = self.root / "clip.webm"
        webm.write_bytes(b"\x1a\x45\xdf\xa3" + b"\x00" * 60)
        bad_webm = self.root / "bad.webm"
        bad_webm.write_bytes(b"NOT_EBML_HEADER" + b"\x00" * 40)

        with (
            mock.patch("ultra_media_common.shutil.which", return_value=None),
            mock.patch.object(pathlib.Path, "read_bytes", side_effect=AssertionError("must not read whole file into RAM")),
        ):
            facts = verify_media_file(webm, "video")
            self.assertEqual(facts["mime_type"], "video/webm")
            self.assertEqual(facts["size_bytes"], 64)
            with self.assertRaises(MediaValidationError):
                verify_media_file(bad_webm, "video")

        # 2) TaskLedger._connect 启用 WAL + synchronous=FULL + foreign_keys=ON + busy_timeout=10000
        ledger = TaskLedger(self.root / "wal_ledger" / "tasks.db")
        with ledger._connect() as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")
            self.assertEqual(conn.execute("PRAGMA synchronous").fetchone()[0], 2)
            self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
            self.assertEqual(conn.execute("PRAGMA busy_timeout").fetchone()[0], 10000)

    def test_entrypoint_zero_fork_process_alive_posix(self) -> None:
        entrypoint_path = REPO_ROOT / "docker" / "flow-browser-entrypoint.sh"
        sleeping = self.root / "status_s"
        sleeping.write_text("Name:\tchromium\nState:\tS (sleeping)\nPid:\t123\n", encoding="utf-8")
        running = self.root / "status_r"
        running.write_text("Name:\tchromium\nState:   R (running)\n", encoding="utf-8")
        zombie = self.root / "status_z"
        zombie.write_text("Name:\tchromium\nState:\tZ (zombie)\n", encoding="utf-8")
        empty_state = self.root / "status_empty"
        empty_state.write_text("Name:\tchromium\nState:\t\n", encoding="utf-8")
        missing = self.root / "status_missing"

        for target, expected_rc in (
            (sleeping, 0),
            (running, 0),
            (zombie, 1),
            (empty_state, 1),
            (missing, 1),
        ):
            with self.subTest(target=target.name):
                proc = subprocess.run(
                    ["/bin/sh", "-c", f'. "{entrypoint_path}"\nprocess_alive 123 "{target}"\n'],
                    env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "FLOW_BROWSER_SOURCE_ONLY": "1"},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, expected_rc, proc.stderr)

    def test_healthcheck_uds_probe_real_and_stale_socket(self) -> None:
        import socket as sock_mod
        from scripts import flow_browser_api as api
        from ultra_media_common import TaskLedger

        sock_path = self.root / "api.sock"
        service = api.FlowBrowserApiService(
            ledger=TaskLedger(self.root / "hc" / "tasks.db"),
            driver=self.driver,
            media_root=self.root / "hc" / "media",
        )
        server = api.FlowBrowserUdsServer(socket_path=sock_path, service=service, socket_mode=0o600)
        server.start_background()
        try:
            self.assertTrue(p0.probe_uds_health(sock_path, timeout_s=2.0))
            fake_rt = {"local_runtime_ready": True, "profile_dir": str(self.root / "prof")}
            buf = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"FLOW_BROWSER_API_SOCKET": str(sock_path)}),
                mock.patch.object(p0, "inspect_runtime", return_value=fake_rt),
                mock.patch.object(p0, "browser_main_pids", return_value=[1234]),
                contextlib.redirect_stdout(buf),
            ):
                rc = p0.main(["healthcheck"])
            self.assertEqual(rc, 0)
            self.assertTrue(json.loads(buf.getvalue())["api_socket_ready"])
        finally:
            server.close()

        # 残留无监听 socket 文件必须判为不健康
        stale_sock_path = self.root / "stale.sock"
        raw_sock = sock_mod.socket(sock_mod.AF_UNIX, sock_mod.SOCK_STREAM)
        raw_sock.bind(str(stale_sock_path))
        raw_sock.close()
        self.assertTrue(stale_sock_path.is_socket())
        self.assertFalse(p0.probe_uds_health(stale_sock_path, timeout_s=0.5))

    def test_terminal_query_and_cancel_sample_account_panel_and_compute_delta(self) -> None:
        from scripts import flow_browser_api as api
        from scripts.flow_browser_contract import UiCancelRequest, UiQueryRequest, UiSubmitRequest
        from ultra_media_common import TaskLedger

        # 1) 非 popover submit 缺失内联余额时回退账号面板读取 observed_balance_before
        acct_btn = {"index": 0, "role": "button", "name": "账号详情", "text": "", "states": ["enabled", "sensitive"]}
        gen_btn = {"index": 1, "role": "button", "name": "Create 8 credits", "text": "", "states": ["enabled", "sensitive"]}
        prompt_entry = {"index": 2, "role": "entry", "name": "Sound description", "text": "Warm piano", "states": ["enabled", "editable", "sensitive"]}
        snap_no_bal = {
            "address_url": self.driver._urls["flow_music"],
            "has_document": True,
            "texts": ["Model: Lyria 3 Pro"],
            "controls": [acct_btn, gen_btn, prompt_entry],
            "cards": [],
        }
        req_sub = UiSubmitRequest(
            attempt_id="nonpop-bal", channel="flow_music", model_id="flow-lyria", prompt="Warm piano",
            parameters={"format": "wav"}, output_count=1, quote_id="q-np", max_credits=8,
            unit="flow_music_credits", image_paths=(), output_dir=self.root / "raw_np",
        )
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=snap_no_bal),
            mock.patch.object(self.driver, "_ensure_settings_and_apply_parameters", return_value=(snap_no_bal, "Lyria 3 Pro", False)),
            mock.patch.object(self.driver, "_enter_prompt", return_value=snap_no_bal),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(500, snap_no_bal)) as read_bal,
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(self.driver, "_snapshot", return_value={**snap_no_bal, "cards": [{"card_id": "mus-1", "texts": ["Generating"], "control_indices": []}]}),
        ):
            sub_res = self.driver.submit(req_sub)
        self.assertEqual(sub_res.observed_balance_before, 500)
        read_bal.assert_called_once_with(snap_no_bal, not_submitted=True)

        # 2) 终态 query(succeeded) 与 staged 缓存回放：通过账号面板采回 observed_balance_after -> 计算 observedBalanceDelta
        ledger = TaskLedger(self.root / "delta_state" / "tasks.db")
        service = api.FlowBrowserApiService(ledger=ledger, driver=self.driver, media_root=self.root / "media")
        ledger.create_or_get(
            task_id="att-delta-q",
            kind="flow_video",
            idempotency_key="flow-attempt:att-delta-q",
            request={"modelId": "omni-flash-1.2", "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1}},
            external_meta={"unit": "flow_video_credits", "creditsQuoted": 24, "observedBalanceBefore": 25050},
        )
        ledger.update("att-delta-q", status="submitted", external_id="vid-delta-1")
        self.driver._save_attempt_meta("att-delta-q", {
            "attempt_id": "att-delta-q",
            "channel": "flow_video",
            "submitted": True,
            "task_id": "vid-delta-1",
            "credits_quoted": 24,
            "observed_balance_before": 25050,
            "credits_spent": 24,
        })
        dl_btn = {"index": 1, "role": "button", "name": "Download original MP4", "text": "", "description": "", "states": ["enabled", "sensitive"]}
        ready_snap = {
            "address_url": self.driver._urls["flow_video"],
            "has_document": True,
            "texts": ["Ready"],
            "controls": [acct_btn, dl_btn],
            "cards": [{"card_id": "vid-delta-1", "texts": ["Ready"], "control_indices": [1]}],
        }
        staged_mp4 = self.root / "media" / "att-delta-q" / "raw" / "receipt_att-delta-q.mp4"
        staged_mp4.parent.mkdir(parents=True, exist_ok=True)
        copy_sample_mp4_or_minimal(staged_mp4)
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=ready_snap),
            mock.patch.object(self.driver, "_download_bound_card_to_output_dir", return_value=(staged_mp4, "video/mp4")),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(25026, ready_snap)) as q_bal,
        ):
            st_q, body_q = service.handle_get_task("att-delta-q")
        self.assertEqual(st_q, 200)
        self.assertEqual(body_q["state"], "succeeded")
        self.assertEqual(body_q["observedBalanceBefore"], 25050)
        self.assertEqual(body_q["observedBalanceAfter"], 25026)
        self.assertEqual(body_q["observedBalanceDelta"], -24)
        q_bal.assert_called_once_with(ready_snap, not_submitted=False, refresh_before_click=True)

        # 命中 staged_media_path 缓存早退时一并返回已保存的 observed_balance_after 与 credits_spent
        cached_res = self.driver.query(UiQueryRequest(
            attempt_id="att-delta-q", channel="flow_video", unit="flow_video_credits",
            model_id="omni-flash-1.2", parameters={}, task_id="vid-delta-1",
            output_dir=staged_mp4.parent, meta={},
        ))
        self.assertEqual(cached_res.observed_balance_after, 25026)
        self.assertEqual(cached_res.credits_spent, 24)

        # 3) cancel() 发现已完成卡片时采样账号面板余额、持久化 staged_media_path/content_type/余额并返回完整字段
        self.driver._save_attempt_meta("att-cancel-done", {
            "attempt_id": "att-cancel-done",
            "channel": "flow_video",
            "submitted": True,
            "task_id": "vid-cancel-1",
            "credits_quoted": 24,
            "observed_balance_before": 25026,
        })
        cancel_snap = {
            **ready_snap,
            "cards": [{"card_id": "vid-cancel-1", "texts": ["Ready"], "control_indices": [1]}],
        }
        cancel_mp4 = self.root / "media" / "att-cancel-done" / "raw" / "receipt_att-cancel-done.mp4"
        cancel_mp4.parent.mkdir(parents=True, exist_ok=True)
        copy_sample_mp4_or_minimal(cancel_mp4)
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=cancel_snap),
            mock.patch.object(self.driver, "_download_bound_card_to_output_dir", return_value=(cancel_mp4, "video/mp4")),
            mock.patch.object(self.driver, "_read_balance_from_account_panel", return_value=(25002, cancel_snap)) as c_bal,
        ):
            c_res = self.driver.cancel(UiCancelRequest(
                attempt_id="att-cancel-done", channel="flow_video", unit="flow_video_credits",
                task_id="vid-cancel-1", meta={"creditsQuoted": 24, "observedBalanceBefore": 25026},
            ))
        self.assertEqual(c_res.state, "succeeded")
        self.assertEqual(c_res.observed_balance_before, 25026)
        self.assertEqual(c_res.observed_balance_after, 25002)
        self.assertEqual(c_res.credits_quoted, 24)
        self.assertEqual(c_res.content_type, "video/mp4")
        c_bal.assert_called_once_with(cancel_snap, not_submitted=False, refresh_before_click=True)
        saved_cancel = self.driver._load_attempt_meta("att-cancel-done")
        assert saved_cancel is not None
        self.assertEqual(saved_cancel["staged_media_path"], str(cancel_mp4))
        self.assertEqual(saved_cancel["content_type"], "video/mp4")
        self.assertEqual(saved_cancel["observed_balance_after"], 25002)

    def test_reuse_video_project_from_home_requires_clear_source_and_verified_destination(self) -> None:
        from scripts import flow_browser_ui as ui

        home = {"address_url": ui.FLOW_VIDEO_URL, "has_document": True, "texts": ["Flow"], "controls": []}
        project = {**home, "address_url": "flow.google.com/project/p123"}
        draft = {"role": "entry", "text": "draft", "states": ["editable", "multi line"]}
        challenge = {**home, "texts": ["Confirm you're not a robot"]}
        tab = {"matched": True, "do_action": True, "bbox": [10, 5, 180, 30]}
        with (
            mock.patch.object(self.driver, "_snapshot") as snapshot,
            mock.patch.object(self.driver, "_run_atspi", return_value=tab) as select,
            mock.patch.object(self.driver, "_click_bbox") as click,
            mock.patch.object(ui, "detect_browser") as detect,
            mock.patch.object(ui.time, "sleep"),
        ):
            for ctrl in (draft, {"role": "entry", "name": "Prompt", "text": "", "states": ["sensitive"]},
                         {"role": "button", "name": "设置触发器", "states": ["enabled"]}):
                snapshot.return_value = {**home, "controls": [ctrl]}
                self.assertIs(self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True,
                                                              not_submitted=True), snapshot.return_value)
            snapshot.return_value = challenge
            with self.assertRaises(ui.UiDriverError) as auth:
                self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
            self.assertEqual(auth.exception.code, "AUTH_REQUIRED")
            select.assert_not_called()

            # 同源根地址可能是切换前的旧快照，只有项目 URL 可确认切换完成。
            snapshot.side_effect = [home, home, project]
            self.assertIs(self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True,
                                                          not_submitted=True), project)
            select.assert_called_once()
            for wrong in (home, {**project, "address_url": "http://flow.google.com/project/p123"},
                          {**project, "address_url": "https://other.example/project/p123"},
                          {**project, "address_url": "flow.google.com/other?next=/project/p123"},
                          {**project, "controls": [draft]}):
                snapshot.side_effect = [home, wrong]
                with mock.patch.object(ui.time, "monotonic", side_effect=[0, 1, 4]), self.assertRaises(ui.UiDriverError) as err:
                    self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            click.assert_not_called()
            detect.assert_not_called()

    def test_submit_captures_project_id_redirect_and_query_navigates_back(self) -> None:
        from scripts import flow_browser_ui as ui
        from scripts.flow_browser_contract import UiQueryRequest, UiSubmitRequest

        gen_btn = {"index": 0, "role": "button", "name": "Generate 24 credits", "text": "", "states": ["enabled", "sensitive"]}
        prompt_entry = {"index": 1, "role": "entry", "name": "请描述视频内容", "text": "Desert sunrise", "states": ["enabled", "editable", "sensitive"]}
        home_snap = {
            "address_url": "https://flow.google.com/",
            "has_document": True,
            "texts": ["Model: Omni 1.2 Flash", "Balance: 1000"],
            "controls": [gen_btn, prompt_entry],
            "cards": [],
        }
        expected_tile = "tile-" + hashlib.sha256(b"Desert sunrise").hexdigest()[:16] + "-1"
        redirected_snap = {
            "address_url": "https://flow.google.com/project/proj-new-777",
            "has_document": True,
            "texts": ["Model: Omni 1.2 Flash", "Balance: 976"],
            "controls": [gen_btn],
            "cards": [{"card_id": expected_tile, "name": "Desert sunrise", "is_grid_tile": True,
                       "texts": ["Generating"], "control_indices": []}],
        }
        req_sub = UiSubmitRequest(
            attempt_id="att-proj-redir", channel="flow_video", model_id="omni-flash-1.2", prompt="Desert sunrise",
            parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
            output_count=1, quote_id="q-redir", max_credits=24, unit="flow_video_credits",
            image_paths=(), output_dir=self.root / "redir_raw",
        )
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=home_snap),
            mock.patch.object(self.driver, "_ensure_settings_and_apply_parameters", return_value=(home_snap, "Omni 1.2 Flash", False)),
            mock.patch.object(self.driver, "_enter_prompt", return_value=home_snap),
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(self.driver, "_snapshot", return_value=redirected_snap),
        ):
            sub_res = self.driver.submit(req_sub)
        self.assertEqual(sub_res.task_id, expected_tile)
        saved = self.driver._load_attempt_meta("att-proj-redir")
        assert saved is not None
        self.assertEqual(saved["project_id"], "proj-new-777")

        # 当浏览器停留在另一项目页时，query 通过 _navigate_to_channel 主动导航回 https://flow.google.com/project/proj-new-777
        wrong_proj_snap = {
            "address_url": "https://flow.google.com/project/other-proj",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Other project"],
            "controls": [],
            "cards": [],
        }
        nav_cmds: list[list[str]] = []
        snaps_iter = iter([wrong_proj_snap, redirected_snap])

        def fake_sub_run(cmd: list[str], **_kwargs: Any) -> Any:
            nav_cmds.append(list(cmd))
            return mock.Mock(returncode=0)

        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted: next(snaps_iter)),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "matched": False}),
            mock.patch.object(ui, "detect_browser", return_value="/usr/bin/chromium"),
            mock.patch.object(ui.subprocess, "run", side_effect=fake_sub_run),
        ):
            q_res = self.driver.query(UiQueryRequest(
                attempt_id="att-proj-redir", channel="flow_video", unit="flow_video_credits",
                model_id="omni-flash-1.2", parameters={}, task_id=expected_tile,
                output_dir=self.root / "redir_raw", meta={},
            ))
        self.assertEqual(q_res.state, "submitted")
        self.assertEqual(len(nav_cmds), 1)
        self.assertEqual(nav_cmds[0][-1], "https://flow.google.com/project/proj-new-777")

    def test_video_same_prompt_tile_refused_before_submit_marker_and_click(self) -> None:
        from scripts.flow_browser_contract import UiDriverError, UiSubmitRequest

        prompt = "Desert sunrise"
        prefix = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-"
        for channel, suffix in (("flow_video", "1"), ("flow_video", "12"), ("flow_video", "2"), ("flow_music", "1")):
            video = channel == "flow_video"
            button = {"index": 0, "role": "button", "name": "Generate 8 credits", "states": ["enabled", "sensitive"]}
            req_prompt = "Desert\nsunrise" if suffix == "2" else prompt
            prompt_entry = {"index": 1, "role": "entry", "name": "Prompt", "text": req_prompt, "states": ["enabled", "editable", "sensitive"]}
            old = {"card_id": prefix + suffix, "name": prompt, "is_grid_tile": True, "video_thumbnail": True}
            page = {"address_url": "flow.google.com/project/pier" if video else self.driver._urls[channel],
                    "controls": [button, prompt_entry], "texts": [], "cards": [old]}
            start = {**page, "cards": []} if suffix == "12" else page
            new = {"card_id": "track-new", "texts": ["Generating"], "control_indices": []}
            req = UiSubmitRequest("same-" + channel + suffix, channel, "omni-flash-1.2" if video else "flow-lyria",
                                  req_prompt,
                                  {"durationSeconds": 15} if video else {"format": "wav"}, 1, "q", 8,
                                  f"{channel}_credits", (), self.root)
            with (self.subTest(channel=channel, suffix=suffix),
                  mock.patch.object(self.driver, "_navigate_to_channel", return_value=start),
                  mock.patch.object(self.driver, "_ensure_settings_and_apply_parameters", return_value=(start, req.model_id, False)),
                  mock.patch.object(self.driver, "_enter_prompt", return_value=page) as enter,
                  mock.patch("scripts.flow_browser_ui.extract_verifiable_quote", return_value={
                      "credits": 8, "observed_balance": 20, "observed_output_count": 1}),
                  mock.patch.object(self.driver, "_click_control") as click,
                  mock.patch.object(self.driver, "_snapshot", return_value={**page, "cards": [old, new]}),
                  mock.patch.object(self.driver, "_save_attempt_meta", wraps=self.driver._save_attempt_meta) as save):
                if video:
                    with self.assertRaises(UiDriverError) as caught:
                        self.driver.submit(req)
                    self.assertEqual((caught.exception.code, caught.exception.not_submitted), ("CONFLICT", True))
                    click.assert_not_called()
                    save.assert_not_called()
                    self.assertIsNone(self.driver._load_attempt_meta(req.attempt_id))
                    if suffix in ("1", "2"):
                        enter.assert_not_called()
                    else:
                        enter.assert_called_once_with(start, prompt)
                else:
                    self.assertEqual(self.driver.submit(req).task_id, "track-new")
                    enter.assert_called_once_with(page, prompt)
                    click.assert_called_once_with(button, not_submitted=False, submitting=True)

    def test_video_late_tile_after_other_shot_never_resubmits(self) -> None:
        from scripts import flow_browser_ui as ui
        from scripts.flow_browser_contract import UiSubmitRequest

        def tile(prompt: str) -> dict[str, Any]:
            return {"card_id": "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1",
                    "name": prompt, "texts": ["Generating"], "is_grid_tile": True, "control_indices": []}

        prefix = "This same opening sentence is longer than the stored snippet. "
        old, current = tile(prefix + "Shot one"), tile(prefix + "Shot two")
        generate = {"index": 0, "role": "button", "name": "Generate 60 credits", "states": ["enabled", "sensitive"]}
        prompt_entry = {"index": 1, "role": "entry", "name": "请描述视频内容", "text": current["name"], "states": ["enabled", "editable", "sensitive"]}
        project = {"address_url": "flow.google.com/project/desert", "controls": [generate, prompt_entry], "cards": [],
                   "texts": ["Model: Omni 1.2 Flash", "15s", "Balance: 1000"]}
        req = UiSubmitRequest(
            attempt_id="att-late", channel="flow_video", model_id="omni-flash-1.2", prompt=current["name"],
            parameters={"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none"},
            output_count=1, quote_id="q-late", max_credits=60, unit="flow_video_credits",
            image_paths=(), output_dir=self.root / "late",
        )
        with (mock.patch.object(self.driver, "_navigate_to_channel", return_value=project) as navigate,
              mock.patch.object(self.driver, "_enter_prompt", return_value=project),
              mock.patch.object(self.driver, "_click_control") as click,
              mock.patch.object(self.driver, "_snapshot", side_effect=[
                  {**project, "address_url": "flow.google.com/project/other", "cards": [current]},
                  {**project, "cards": [old]},
              ]), mock.patch.object(ui.time, "sleep"),
              mock.patch.object(ui.time, "monotonic", side_effect=range(20))):
            result = self.driver.submit(req)
            self.assertEqual((result.state, result.task_id, result.not_submitted), ("submitted", None, False))
            navigate.return_value = {**project, "cards": [old, {**current, "card_id": current["card_id"][:-1] + "2"}, current]}
            self.assertIsNone(self.driver.submit(req).task_id)
            navigate.return_value = {**project, "cards": [old, current]}
            recovered = self.driver.submit(req)
            self.assertEqual((recovered.state, recovered.task_id), ("submitted", current["card_id"]))
            click.assert_called_once_with(generate, not_submitted=False, submitting=True)

    def test_pre_submit_subprocess_translation_atspi_stderr_finally_and_pid_cache(self) -> None:
        from scripts import flow_browser_ui as ui
        from scripts.flow_browser_contract import UiDriverError

        # 1) _paste_text / _click_bbox / _press_escape / _move_mouse / _run_atspi 均将 SubprocessError/OSError 精准转译并保留 not_submitted
        for fn_call in (
            lambda ns: self.driver._paste_text("hello", not_submitted=ns),
            lambda ns: self.driver._click_bbox([10, 10, 20, 20], not_submitted=ns),
            lambda ns: self.driver._press_escape(not_submitted=ns),
            lambda ns: self.driver._move_mouse(4, 4, not_submitted=ns),
            lambda ns: self.driver._run_atspi("snapshot", not_submitted=ns),
        ):
            for err_obj in (subprocess.CalledProcessError(1, ["xdotool"]), OSError("missing binary")):
                with mock.patch.object(ui.subprocess, "run", side_effect=err_obj):
                    for not_sub in (True, False):
                        with self.assertRaises(UiDriverError) as ctx:
                            fn_call(not_sub)
                        self.assertEqual((ctx.exception.code, ctx.exception.not_submitted), ("BROWSER_UNAVAILABLE", not_sub))

        # 2) _run_atspi 非零 returncode 时将截断脱敏后的 stderr 输出到 sys.stderr
        bad_proc = subprocess.CompletedProcess(
            args=[],
            returncode=1,
            stdout='{"ok": false, "reason": "NO_CHROMIUM_WINDOW"}\n',
            stderr="pyatspi error https://example.com/?token=SECRET_VAL cookie=RAW_COOKIE " + ("x" * 300),
        )
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(ui.subprocess, "run", return_value=bad_proc),
            contextlib.redirect_stderr(stderr_buf),
            self.assertRaises(UiDriverError),
        ):
            self.driver._run_atspi("snapshot", not_submitted=True)
        logged = stderr_buf.getvalue()
        self.assertIn("atspi_failed cmd=snapshot rc=1", logged)
        self.assertNotIn("SECRET_VAL", logged)
        self.assertNotIn("RAW_COOKIE", logged)
        self.assertIn("<redacted-url>", logged)

        # 3) _read_balance_from_account_panel 的 finally 在外层异常时不覆盖原异常
        acct_snap = {
            "texts": [],
            "controls": [{"index": 0, "role": "button", "name": "账号详情", "text": "", "states": ["enabled"]}],
        }
        with (
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(self.driver, "_snapshot", side_effect=RuntimeError("outer_boom")),
            mock.patch.object(self.driver, "_press_escape", side_effect=UiDriverError("BROWSER_UNAVAILABLE", not_submitted=True)),
        ):
            with self.assertRaisesRegex(RuntimeError, "outer_boom"):
                self.driver._read_balance_from_account_panel(acct_snap, not_submitted=True)

        # 4) _navigate_to_channel 超时且页面未到目标页或仍 doc_busy 时抛 BROWSER_UNAVAILABLE
        self.driver._page_ready_timeout_s = 0.05
        busy_snap = {"address_url": "https://flow.google.com/", "has_document": True, "doc_busy": True, "texts": ["loading"]}
        with (
            mock.patch.object(self.driver, "_snapshot", return_value=busy_snap),
            mock.patch.object(self.driver, "_run_atspi", return_value={"ok": True, "matched": False}),
            mock.patch.object(ui, "detect_browser", return_value="/usr/bin/chromium"),
            mock.patch.object(ui.subprocess, "run", return_value=mock.Mock(returncode=0)),
        ):
            with self.assertRaises(UiDriverError) as nav_err:
                self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
            self.assertEqual((nav_err.exception.code, nav_err.exception.not_submitted), ("BROWSER_UNAVAILABLE", True))

        # 5) _ensure_browser_alive 命中缓存 PID 时 O(1) 返回不重复全扫 /proc
        with (
            mock.patch.object(ui, "browser_main_pids", return_value=[4242]) as scan_pids,
            mock.patch.object(self.driver, "_is_cached_chrome_pid_alive", side_effect=[True, False]),
        ):
            self.driver._ensure_browser_alive(not_submitted=True)
            self.assertEqual(self.driver._cached_chrome_pid, 4242)
            self.assertEqual(scan_pids.call_count, 1)
            self.driver._ensure_browser_alive(not_submitted=True)
            self.assertEqual(scan_pids.call_count, 1)
            self.driver._ensure_browser_alive(not_submitted=True)
            self.assertEqual(scan_pids.call_count, 2)

    def test_run_atspi_pipes_oversized_helper_script_via_stdin_and_preserves_argv_and_smoke_parity(self) -> None:
        """_ATSPI_HELPER_SCRIPT exceeds Linux MAX_ARG_STRLEN (128 KiB): must launch python3 via stdin (`-`) with intact sys.argv."""
        import importlib.util

        from scripts import flow_browser_ui as ui

        # 构造超过 Linux 单参数 128 KiB（MAX_ARG_STRLEN）的合成脚本（含中文以覆盖 UTF-8 stdin 传递），验证真实子进程启动与 argv 完整保留
        oversized_script = (
            "import json, sys\n"
            "# 中文注释用于覆盖 UTF-8 stdin 管道\n"
            + ("# " + ("x" * 1000) + "\n") * 220
            + 'print(json.dumps({"ok": True, "argv0": sys.argv[0], "args": sys.argv[1:]}))\n'
        )
        self.assertGreater(len(oversized_script.encode("utf-8")), 200_000)

        drv = ui.OfficialFlowUiDriver(
            state_dir=self.root / "stdin-state",
            media_root=self.root / "stdin-media",
            home_override=str(self.root),
            atspi_python=sys.executable,
            atspi_timeout_s=15.0,
        )
        captured: list[tuple[list[str], dict[str, Any]]] = []
        real_run = subprocess.run

        def spy_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[Any]:
            captured.append((list(cmd), dict(kwargs)))
            return real_run(cmd, **kwargs)

        sample_args = ("picker_select_image_row", "proj-1", "00_ref_abcd1234_99887766.jpg", "00_ref_abcd1234_99887766", "action")
        with (
            mock.patch.object(ui, "_ATSPI_HELPER_SCRIPT", oversized_script),
            mock.patch.object(ui.subprocess, "run", side_effect=spy_run),
        ):
            res = drv._run_atspi(*sample_args, not_submitted=True, timeout_s=9.5)

        self.assertEqual(res, {"ok": True, "argv0": "-", "args": list(sample_args)})
        self.assertEqual(len(captured), 1)
        cmd, kwargs = captured[0]
        self.assertEqual(cmd, [sys.executable, "-", *sample_args])
        self.assertNotIn("-c", cmd)
        self.assertTrue(all(len(a.encode("utf-8")) <= 4096 for a in cmd))
        self.assertEqual(kwargs.get("input"), oversized_script)
        self.assertIs(kwargs.get("text"), True)
        self.assertIs(kwargs.get("capture_output"), True)
        self.assertEqual(kwargs.get("timeout"), 9.5)

        # 验证 scripts/smoke-flow-browser-container.py 的 INSPECT_SIGNIN_INTERNALS 同步改用 stdin `-` 启动且 argv 一致
        smoke_path = pathlib.Path(__file__).resolve().parent / "smoke-flow-browser-container.py"
        spec = importlib.util.spec_from_file_location("_smoke_atspi_check", smoke_path)
        assert spec is not None and spec.loader is not None
        smoke_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(smoke_mod)
        inspect_src = smoke_mod.INSPECT_SIGNIN_INTERNALS
        self.assertIn('["/usr/bin/python3", "-", *args]', inspect_src)
        self.assertIn("input=_ATSPI_HELPER_SCRIPT", inspect_src)
        self.assertNotIn('["/usr/bin/python3", "-c", _ATSPI_HELPER_SCRIPT', inspect_src)

        # 真实子进程执行提取出的 smoke run_atspi 函数（替换解释器为 sys.executable），验证 >200 KiB 脚本正常通过 stdin 启动并保留 argv
        ns: dict[str, Any] = {
            "json": json,
            "os": os,
            "subprocess": subprocess,
            "env": dict(os.environ),
            "_ATSPI_HELPER_SCRIPT": oversized_script,
        }
        fn_start = inspect_src.index("def run_atspi(")
        fn_end = inspect_src.index("\ndef parse_kv(")
        smoke_fn_src = inspect_src[fn_start:fn_end].replace('"/usr/bin/python3"', repr(sys.executable))
        exec(compile(smoke_fn_src, "<smoke_run_atspi>", "exec"), ns)
        smoke_res = ns["run_atspi"]("focus_address", "extra-arg")
        self.assertEqual(smoke_res, {"ok": True, "argv0": "-", "args": ["focus_address", "extra-arg"]})

    def test_hydrated_doc_busy_spa_and_whats_new_modal_dismissal(self) -> None:
        from scripts import flow_browser_ui as ui

        # 0) Chromium 地址栏省略 www. 时仍必须命中官方渠道（flowmusic.app <-> https://www.flowmusic.app/）
        self.assertTrue(ui._url_matches_channel("flowmusic.app", "https://www.flowmusic.app/"))
        self.assertTrue(ui._url_matches_channel("flowmusic.app/sessions/abc", "https://www.flowmusic.app/"))
        self.assertFalse(ui._url_matches_channel("evilflowmusic.app", "https://www.flowmusic.app/"))

        # 1) Flow Music 等长连接 SPA 即使 doc_busy=True，只要已水合（texts>=3 且 controls>=3）即直接放行
        music_hydrated = {
            "address_url": self.driver._urls["flow_music"],
            "has_document": True,
            "doc_busy": True,
            "texts": ["Google Flow Music", "MEMBER", "Sessions"],
            "controls": [
                {"index": 0, "role": "button", "name": "New session", "text": "", "states": ["enabled"]},
                {"index": 1, "role": "button", "name": "Settings menu", "text": "", "states": ["enabled"]},
                {"index": 2, "role": "entry", "name": "Chat message", "text": "", "states": ["enabled", "editable"]},
            ],
        }
        with mock.patch.object(self.driver, "_snapshot", return_value=music_hydrated):
            got = self.driver._navigate_to_channel("flow_music", preserve_if_same_origin=True, not_submitted=True)
        self.assertIs(got, music_hydrated)

        # 2) Flow Video 多页“最新资讯 / 更新日志”公告弹窗自动依次点击 Next -> 开始使用关闭
        slide1 = {
            "address_url": "https://flow.google.com/project/p1",
            "has_document": True,
            "doc_busy": False,
            "texts": ["最新资讯", "更新日志", "Next", "查看所有更新日志", "开始使用"],
            "controls": [
                {"index": 5, "role": "button", "name": "Next", "text": "", "states": ["enabled"], "bbox": [533, 690, 290, 37]},
                {"index": 7, "role": "button", "name": "开始使用", "text": "开始使用", "states": ["showing"], "bbox": [758, 757, 73, 35]},
            ],
        }
        slide2 = {
            "address_url": "https://flow.google.com/project/p1",
            "has_document": True,
            "doc_busy": False,
            "texts": ["最新资讯", "更新日志", "Back", "查看所有更新日志", "开始使用"],
            "controls": [
                {"index": 5, "role": "button", "name": "Back", "text": "", "states": ["enabled"], "bbox": [231, 690, 290, 37]},
                {"index": 7, "role": "button", "name": "开始使用", "text": "开始使用", "states": ["enabled"], "bbox": [758, 757, 73, 35]},
            ],
        }
        workspace = {
            "address_url": "https://flow.google.com/project/p1",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Flow", "视频"],
            "controls": [{"index": 0, "role": "entry", "name": "输入提示词", "text": "", "states": ["enabled", "editable"]}],
        }
        clicks: list[list[int]] = []
        snaps = iter([slide1, slide2, workspace])
        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted: next(snaps)),
            mock.patch.object(self.driver, "_click_bbox", side_effect=lambda bbox, *, not_submitted: clicks.append(list(bbox))),
        ):
            got_ws = self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
        self.assertIs(got_ws, workspace)
        self.assertEqual(clicks, [[533, 690, 290, 37], [758, 757, 73, 35]])

        # 3) 含计费/订阅/登录关键词的弹窗绝不自动点击关闭
        billing_modal = {
            "address_url": "https://flow.google.com/project/p1",
            "has_document": True,
            "doc_busy": False,
            "texts": ["最新资讯", "更新日志", "确认订阅付款"],
            "controls": [
                {"index": 7, "role": "button", "name": "开始使用", "text": "开始使用", "states": ["enabled"], "bbox": [758, 757, 73, 35]},
            ],
        }
        with (
            mock.patch.object(self.driver, "_snapshot", return_value=billing_modal),
            mock.patch.object(self.driver, "_click_bbox") as no_click,
        ):
            got_billing = self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
        self.assertIs(got_billing, billing_modal)
        no_click.assert_not_called()

    def test_detail_download_returns_to_project_grid_for_balance_after(self) -> None:
        self._check_grid_balance(announcement_visible=False)

    def test_detail_download_closes_new_release_notes_before_balance(self) -> None:
        self._check_grid_balance(announcement_visible=True)

    def _check_grid_balance(self, *, announcement_visible: bool) -> None:
        from scripts.flow_browser_contract import UiQueryRequest

        project = "https://flow.google.com/project/sail"
        prompt = "Paper sailboat drifts across a calm dawn pond"
        title = "Paper sailboat dawn"
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"

        def btn(label: str, role: str = "button") -> dict[str, object]:
            return {
                "role": role,
                "name": label,
                "text": label,
                "description": "",
                "index": 0,
                "states": ["enabled", "sensitive"],
                "in_menu": role == "menu item",
            }

        back = btn("返回按钮，用于前往上一页")
        download = btn("下载媒体内容")
        original = btn("720p 原始尺寸", "menu item")
        account = btn("账号详情")
        close_acct = btn("关闭账号面板")
        title_entry = {**btn("可编辑文本", "entry"), "text": title}

        detail = {
            "address_url": project + "/edit/asset",
            "has_document": True,
            "doc_busy": False,
            "texts": [prompt],
            "history_texts": [prompt],
            "eight_seconds": True,
            "cards": [],
            "controls": [title_entry, download, back],
        }
        menu = {**detail, "controls": [original]}
        grid_after = {
            "address_url": project,
            "has_document": True,
            "doc_busy": False,
            "texts": ["Flow"],
            "cards": [],
            "controls": [account],
        }
        acct_open = {
            "address_url": project,
            "has_document": True,
            "doc_busy": False,
            "texts": ["账号详情", "AI 积分余额", "25,026 个 Google Flow 点数"],
            "cards": [],
            "controls": [close_acct],
        }
        meta = {
            "submitted": True,
            "task_id": bound,
            "project_id": "sail",
            "verified_asset_id": "asset",
            "verified_tile_id": bound,
            "is_grid_tile": True,
            "pre_click_cards_observed": True,
            "pre_click_card_ids": [],
            "credits_quoted": 24,
            "observed_balance_before": 25050,
        }
        self.driver._save_attempt_meta("detail-balance-after", dict(meta))
        req = UiQueryRequest(
            attempt_id="detail-balance-after",
            channel="flow_video",
            unit="flow_video_credits",
            model_id="omni-flash-1.2",
            parameters={},
            task_id=bound,
            output_dir=self.driver._media_root / "detail-balance-after" / "raw",
            meta={},
            prompt=prompt,
        )
        clicked: list[str] = []

        def fake_click(ctrl, *, not_submitted):
            clicked.append(str(ctrl.get("name", "")))
            if ctrl.get("name") == original["name"]:
                self._write_editor_video(self.driver._browser_downloads_dir / "sail-bal.mp4", 8)

        # 实际回传后，项目地址已恢复，但“最新资讯”可能还盖住了账号入口。
        announcement = {**grid_after, "texts": ["Introducing a new model", "查看所有更新日志", "开始使用"],
                        "controls": [btn("查看所有更新日志"), btn("开始使用")]}
        snaps = iter([detail, *([announcement] if announcement_visible else []), grid_after, grid_after, acct_open, grid_after])
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=menu),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted: next(snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=fake_click),
            mock.patch.object(self.driver, "_press_escape") as dismiss,
        ):
            res = self.driver.query(req)

        if announcement_visible:
            dismiss.assert_called_once_with(not_submitted=False)
        else:
            dismiss.assert_not_called()
        self.assertEqual(res.state, "succeeded")
        self.assertEqual(res.observed_balance_before, 25050)
        self.assertEqual(res.observed_balance_after, 25026)
        self.assertEqual(
            clicked,
            ["720p 原始尺寸", "返回按钮，用于前往上一页", "账号详情", "关闭账号面板"],
        )

    def test_news_after_download_does_not_handle_consent_or_unrelated_pages(self) -> None:
        for text in ("登录", "同意条款", "payment", "Accept terms", "订阅", "授权", "privacy policy"):
            snap = {"address_url": "https://flow.google.com/project/sail",
                    "texts": ["查看所有更新日志", "开始使用", text],
                    "controls": [{"name": label, "role": "button", "states": ["enabled"]}
                                 for label in ("查看所有更新日志", "开始使用")]}
            with (self.subTest(text=text), mock.patch.object(self.driver, "_press_escape") as esc,
                  mock.patch.object(self.driver, "_click_control") as click):
                self.assertIs(self.driver._dismiss_whats_new_modal(snap, channel="flow_video", not_submitted=False), snap)
                esc.assert_not_called()
                click.assert_not_called()

    def test_project_whats_new_eight_controls_ultra_subscriber_esc_and_guards(self) -> None:
        live_states = ["enabled", "sensitive", "showing", "visible"]

        def make_live_snap(
            *,
            address_url: str = "https://flow.google.com/project/p-live",
            texts: list[str] | None = None,
            controls: list[dict[str, object]] | None = None,
            **extra: object,
        ) -> dict[str, object]:
            base_controls: list[dict[str, object]] = [
                {"index": 0, "role": "internal frame", "name": "更新日志", "text": "", "description": "", "states": list(live_states)},
                {"index": 1, "role": "list item", "name": "", "text": "", "description": "", "states": list(live_states)},
                {"index": 2, "role": "list item", "name": "", "text": "", "description": "", "states": list(live_states)},
                {"index": 3, "role": "list item", "name": "", "text": "", "description": "", "states": list(live_states)},
                {"index": 4, "role": "link", "name": "Discord", "text": "Discord", "description": "", "states": list(live_states)},
                {"index": 5, "role": "link", "name": "paid research study", "text": "paid research study", "description": "", "states": list(live_states)},
                {"index": 6, "role": "button", "name": "查看所有更新日志", "text": "查看所有更新日志", "description": "", "states": list(live_states), "bbox": [520, 720, 140, 36]},
                {"index": 7, "role": "button", "name": "开始使用", "text": "开始使用", "description": "", "states": list(live_states), "bbox": [700, 720, 96, 36]},
            ]
            snap: dict[str, object] = {
                "address_url": address_url,
                "has_document": True,
                "doc_busy": False,
                "texts": list(
                    texts
                    if texts is not None
                    else [
                        "最新资讯",
                        "更新日志",
                        "EARLY ACCESS · GOOGLE AI ULTRA",
                        "Flow Ultra subscriber",
                        "Discord",
                        "paid research study",
                        "查看所有更新日志",
                        "开始使用",
                    ]
                ),
                "controls": list(controls if controls is not None else base_controls),
            }
            snap.update(extra)
            return snap

        workspace = {
            "address_url": "https://flow.google.com/project/p-live",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Flow", "视频"],
            "controls": [{"index": 0, "role": "entry", "name": "输入提示词", "text": "", "states": ["enabled", "editable"]}],
        }

        # 1) 正例：真实 8 控件顺序（中文 + 无协议前缀 + 英文 + _navigate_to_channel 入口），仅按 Esc 退出且不点链接或“开始使用”。
        en_snap = make_live_snap(
            texts=[
                "What's New",
                "Changelog",
                "EARLY ACCESS · GOOGLE AI ULTRA",
                "Google AI Ultra subscriber",
                "Discord",
                "paid research study",
                "View all updates",
                "Get started",
            ],
            controls=[
                {"index": 0, "role": "internal frame", "name": "Changelog", "text": "", "description": "", "states": list(live_states)},
                {"index": 1, "role": "list item", "name": "", "text": "", "description": "", "states": list(live_states)},
                {"index": 2, "role": "list item", "name": "", "text": "", "description": "", "states": list(live_states)},
                {"index": 3, "role": "list item", "name": "", "text": "", "description": "", "states": list(live_states)},
                {"index": 4, "role": "link", "name": "Discord", "text": "Discord", "description": "", "states": list(live_states)},
                {"index": 5, "role": "link", "name": "paid research study", "text": "paid research study", "description": "", "states": list(live_states)},
                {"index": 6, "role": "button", "name": "View all updates", "text": "View all updates", "description": "", "states": list(live_states), "bbox": [520, 720, 140, 36]},
                {"index": 7, "role": "button", "name": "Get started", "text": "Get started", "description": "", "states": list(live_states), "bbox": [700, 720, 96, 36]},
            ],
        )
        for label, modal in (
            ("zh_https", make_live_snap()),
            ("zh_bare_url", make_live_snap(address_url="flow.google.com/project/p-live")),
            ("en_https", en_snap),
        ):
            with (
                self.subTest(positive=label),
                mock.patch.object(self.driver, "_press_escape") as esc,
                mock.patch.object(self.driver, "_click_control") as click_ctrl,
                mock.patch.object(self.driver, "_click_bbox") as click_bbox,
                mock.patch.object(self.driver, "_snapshot", return_value=workspace),
                mock.patch("scripts.flow_browser_ui.time.sleep"),
            ):
                got = self.driver._dismiss_whats_new_modal(modal, channel="flow_video", not_submitted=True)
                self.assertIs(got, workspace)
                esc.assert_called_once_with(not_submitted=True)
                click_ctrl.assert_not_called()
                click_bbox.assert_not_called()

        live_snaps = iter([make_live_snap(), workspace])
        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted: next(live_snaps)),
            mock.patch.object(self.driver, "_press_escape") as esc,
            mock.patch.object(self.driver, "_click_control") as click_ctrl,
            mock.patch.object(self.driver, "_click_bbox") as click_bbox,
            mock.patch("scripts.flow_browser_ui.time.sleep"),
        ):
            got_nav = self.driver._navigate_to_channel("flow_video", preserve_if_same_origin=True, not_submitted=True)
        self.assertIs(got_nav, workspace)
        esc.assert_called_once_with(not_submitted=True)
        click_ctrl.assert_not_called()
        click_bbox.assert_not_called()

        # 2) 反例：以下均须原样返回且 0 Esc、0 点击（包括绝不兜底点击“开始使用”）。
        def assert_blocked(case: str, snap: dict[str, object], *, channel: str = "flow_video") -> None:
            with (
                self.subTest(blocked=case),
                mock.patch.object(self.driver, "_press_escape") as esc,
                mock.patch.object(self.driver, "_click_control") as click_ctrl,
                mock.patch.object(self.driver, "_click_bbox") as click_bbox,
                mock.patch("scripts.flow_browser_ui.time.sleep"),
            ):
                got = self.driver._dismiss_whats_new_modal(snap, channel=channel, not_submitted=True)
                self.assertIs(got, snap)
                esc.assert_not_called()
                click_ctrl.assert_not_called()
                click_bbox.assert_not_called()

        for sensitive in (
            "Subscribe",
            "Subscribe now",
            "Become a Flow Ultra subscriber",
            "Flow Ultra subscriber payment",
            "payment",
            "billing",
            "terms",
            "privacy policy",
            "consent",
            "accept",
            "agree",
            "sign in",
            "password",
            "登录",
            "付款",
            "订阅",
            "购买",
            "条款",
            "同意",
            "授权",
            "隐私政策",
        ):
            base = make_live_snap()
            base["texts"] = [*base["texts"], sensitive]
            assert_blocked(f"sensitive_text:{sensitive}", base)

        # 控件文本中的 subscriber / subscribe 绝不豁免
        link_sub = make_live_snap()
        link_sub["controls"][4] = {"index": 4, "role": "link", "name": "Flow Ultra subscriber", "text": "Flow Ultra subscriber", "description": "", "states": list(live_states)}
        assert_blocked("link_subscriber", link_sub)

        list_item_sub = make_live_snap()
        list_item_sub["controls"][1] = {"index": 1, "role": "list item", "name": "", "text": "Subscribe now", "description": "", "states": list(live_states)}
        assert_blocked("list_item_subscribe_text", list_item_sub)

        # 缺少“最新资讯 + 更新日志”标题时，静态会员身份不得豁免
        assert_blocked(
            "missing_news_header_with_subscriber",
            make_live_snap(texts=["EARLY ACCESS · GOOGLE AI ULTRA", "Flow Ultra subscriber", "查看所有更新日志", "开始使用"]),
        )

        # 禁用按钮、额外按钮、输入框或未知角色，绝不按 Esc 也绝不兜底点击“开始使用”
        disabled_updates = make_live_snap()
        disabled_updates["controls"][6] = {**disabled_updates["controls"][6], "states": ["showing", "visible"]}
        assert_blocked("disabled_view_updates_no_fallthrough", disabled_updates)

        disabled_start = make_live_snap()
        disabled_start["controls"][7] = {**disabled_start["controls"][7], "states": ["showing", "visible"]}
        assert_blocked("disabled_start_no_fallthrough", disabled_start)

        for label, extra_ctrl in (
            ("disabled_extra_button", {"index": 8, "role": "button", "name": "Next", "text": "", "states": ["showing"]}),
            ("extra_enabled_button", {"index": 8, "role": "button", "name": "关闭", "text": "关闭", "states": list(live_states)}),
            ("duplicate_start_button", {"index": 8, "role": "button", "name": "开始使用", "text": "开始使用", "states": list(live_states)}),
            ("editable_entry", {"index": 8, "role": "entry", "name": "输入", "text": "", "states": ["enabled", "editable"]}),
            ("readonly_entry", {"index": 8, "role": "entry", "name": "邮箱", "text": "", "states": ["enabled"]}),
            ("password_text", {"index": 8, "role": "password text", "name": "密码", "text": "", "states": ["enabled"]}),
            ("checkbox", {"index": 8, "role": "check box", "name": "不再显示", "text": "", "states": list(live_states)}),
            ("radio_button", {"index": 8, "role": "radio button", "name": "选项", "text": "", "states": list(live_states)}),
            ("toggle_button", {"index": 8, "role": "toggle button", "name": "开关", "text": "", "states": list(live_states)}),
            ("combo_box", {"index": 8, "role": "combo box", "name": "国家", "text": "", "states": list(live_states)}),
            ("menu_item", {"index": 8, "role": "menu item", "name": "菜单", "text": "", "states": list(live_states)}),
            ("named_list_item", {"index": 8, "role": "list item", "name": "Plan A", "text": "", "states": list(live_states)}),
            ("unknown_internal_frame", {"index": 8, "role": "internal frame", "name": "reCAPTCHA", "text": "", "states": list(live_states)}),
            ("unknown_role_panel", {"index": 8, "role": "panel", "name": "验证区", "text": "", "states": list(live_states)}),
        ):
            extra_snap = make_live_snap()
            extra_snap["controls"] = [*extra_snap["controls"], extra_ctrl]
            assert_blocked(label, extra_snap)

        # 非项目根页、异常状态与非 flow_video 通道
        assert_blocked("home_url", make_live_snap(address_url="https://flow.google.com/"))
        assert_blocked("edit_subroute", make_live_snap(address_url="https://flow.google.com/project/p-live/edit/asset1"))
        assert_blocked("http_url", make_live_snap(address_url="http://flow.google.com/project/p-live"))
        assert_blocked("music_channel", make_live_snap(), channel="flow_music")
        assert_blocked("no_document", make_live_snap(has_document=False))
        assert_blocked("doc_busy", make_live_snap(doc_busy=True))
        assert_blocked("file_dialog", make_live_snap(file_dialogs=["Open"]))
        assert_blocked("non_str_url", make_live_snap(address_url=None))  # type: ignore[arg-type]
        assert_blocked("bad_states_type", make_live_snap(controls=[{"role": "button", "name": "开始使用", "states": "enabled"}]))

        # 旧多页点击路径不放宽 subscriber 豁免
        legacy_with_sub = {
            "address_url": "https://flow.google.com/project/p-live",
            "has_document": True,
            "doc_busy": False,
            "texts": ["最新资讯", "更新日志", "Flow Ultra subscriber", "Next", "开始使用"],
            "controls": [
                {"index": 5, "role": "button", "name": "Next", "text": "", "states": ["enabled"], "bbox": [533, 690, 290, 37]},
                {"index": 7, "role": "button", "name": "开始使用", "text": "开始使用", "states": ["showing"], "bbox": [758, 757, 73, 35]},
            ],
        }
        assert_blocked("legacy_multislide_does_not_allow_subscriber", legacy_with_sub)

    def test_stalled_verified_editor_refreshes_once_and_never_clicks_generate(self) -> None:
        from scripts.flow_browser_contract import UiDriverError
        prompt = "Coffee by a river"
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        addr = "flow.google.com/project/sail/edit/asset"
        meta = {"project_id": "sail", "verified_asset_id": "asset", "verified_tile_id": "clip-one",
                "task_id": bound, "submitted": True}
        snap = {"address_url": addr, "history_texts": [prompt], "eight_seconds": True,
                "texts": [], "controls": []}
        original = {"verified_editor": addr, "name": "720p 原始尺寸", "format": "mp4"}
        self.driver._download_timeout_s = 0
        def timeout():
            with self.assertRaises(UiDriverError) as caught:
                self.driver._download_bound_card_to_output_dir(download_controls=[original],
                                                             output_dir=self.driver._media_root / "stalled" / "raw",
                                                             attempt_id="stalled", channel="flow_video", verified_prompt=prompt)
            self.assertEqual(caught.exception.code, "MEDIA_UNAVAILABLE")
        with (mock.patch.object(self.driver, "_snapshot", return_value=snap) as read,
              mock.patch.object(self.driver, "_click_control") as click,
              mock.patch("subprocess.run") as keyboard):
            self.driver._save_attempt_meta("stalled", dict(meta))
            timeout()
            keyboard.assert_not_called()
            for invalid in ({"address_url": addr+"2"}, {"history_texts": ["another"]}, {"eight_seconds": False},
                            {"texts": ["正在下载视频…"]}, {"controls": [{"states": ["focused", "editable"]}]},
                            {"controls": [{"states": ["multi line"], "text": "unsaved"}]}):
                read.return_value = {**snap, **invalid}
                timeout()
                keyboard.assert_not_called()
            read.return_value = snap
            with mock.patch.object(self.driver, "_snapshot_browser_downloads", return_value={"pending.crdownload": (1,2,3)}):
                timeout()
            with mock.patch.object(self.driver, "_snapshot_browser_downloads", side_effect=[{}, {}, {"late.mp4": (1,2,3)}]):
                timeout()
            keyboard.assert_not_called()
            timeout()
            self.assertEqual(keyboard.call_count, 1)
            self.assertEqual(keyboard.call_args.args[0][-1], "ctrl+r")
            timeout()
            self.assertEqual(keyboard.call_count, 1)
            click.assert_called_once_with(original, not_submitted=False)
            self.assertEqual(self.driver._load_attempt_meta("stalled")["task_id"], bound)

    def _pending_editor_video(self, attempt: str):
        from scripts.flow_browser_contract import UiQueryRequest

        prompt = "Shot one at the pier"
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        raw = self.driver._media_root / attempt / "raw"
        raw.mkdir(parents=True)
        req = UiQueryRequest(attempt, "flow_video", "flow_video_credits", "omni-flash-1.2",
                             {"durationSeconds": 15}, bound, raw, {}, prompt=prompt)
        meta = {"attempt_id": attempt, "channel": req.channel, "model_id": req.model_id, "submitted": True,
                "project_id": "sail", "verified_asset_id": "asset", "verified_tile_id": "tile-2d68085a14d4c277-1",
                "duration_seconds": 15, "task_id": bound, "expected_tile_id": bound, "is_grid_tile": True,
                "pre_click_cards_observed": True, "pre_click_card_ids": [], "staged_media_path": None,
                "credits_quoted": 60, "observed_balance_before": 1000}
        self.driver._save_attempt_meta(attempt, meta)
        marker = {"attempt_id": attempt, "editor": "flow.google.com/project/sail/edit/asset",
                  "name": "1080p 已高清重塑", "before": {}}
        self.driver._save_private_json(self.driver._pending_video_path, marker)
        return req, meta, marker, raw / f"receipt_{attempt}.mp4"

    def test_moved_video_recovered_before_browser_and_pending_released_after_receipt(self) -> None:
        from scripts import flow_browser_ui as ui
        from scripts.flow_browser_contract import UiSubmitRequest

        req, meta, marker, staged = self._pending_editor_video("moved")
        self._write_editor_video(staged, 15)
        restarted = ui.OfficialFlowUiDriver(state_dir=self.root / "state", media_root=self.root / "media",
                                            home_override=str(self.root))
        with (mock.patch.object(restarted, "_navigate_to_channel", side_effect=AssertionError("unexpected browser")),
              mock.patch.object(restarted, "_click_control") as click):
            with mock.patch.object(restarted, "_save_attempt_meta", side_effect=OSError("write failure")):
                with self.assertRaises(OSError):
                    restarted.query(req)
            self.assertTrue(staged.is_file())
            self.assertTrue(restarted._pending_video_path.is_file())
            result = restarted.submit(UiSubmitRequest(req.attempt_id, req.channel, req.model_id, req.prompt,
                                                      req.parameters, 1, "q", 60, req.unit, (), req.output_dir))
            self.assertEqual((result.state, result.task_id, result.media_path, result.content_type),
                             ("succeeded", req.task_id, staged, "video/mp4"))
            self.assertEqual((result.credits_quoted, result.observed_balance_before, result.credits_spent), (60, 1000, None))
            saved = restarted._load_attempt_meta(req.attempt_id)
            self.assertEqual(saved["staged_media_path"], str(staged))
            self.assertEqual(saved["downloaded_tile_ids"], [meta["verified_tile_id"]])
            self.assertEqual(saved["download_facts"], {"duration_ms": 15000, "height": 720, "width": 1280})
            self.assertFalse(restarted._pending_video_path.exists())
            # 回执已落盘、删除标记前再次退出，原任务重查也必须清理。
            restarted._save_private_json(restarted._pending_video_path, marker)
            self.assertEqual(restarted.query(req).media_path, staged)
            self.assertFalse(restarted._pending_video_path.exists())
            self.assertEqual(restarted._load_attempt_meta(req.attempt_id)["downloaded_tile_ids"], [meta["verified_tile_id"]])
            click.assert_not_called()

    def test_next_video_reconciles_moved_file_only_for_original_attempt(self) -> None:
        req, _, marker, staged = self._pending_editor_video("original")
        self._write_editor_video(staged, 15)
        self.assertIsNone(self.driver._pending_video_download("next", marker["editor"] + "2"))
        self.assertEqual(self.driver._load_attempt_meta(req.attempt_id)["staged_media_path"], str(staged))
        self.assertFalse(self.driver._pending_video_path.exists())
        self.assertIsNone(self.driver._load_attempt_meta("next"))

    def test_moved_legacy_video_requires_matching_duration_and_resumes_without_download(self) -> None:
        req, meta, marker, staged = self._pending_editor_video("legacy-moved")
        del meta["duration_seconds"]
        self.driver._save_attempt_meta(req.attempt_id, meta)
        self._write_editor_video(staged, 8)
        with (mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("unexpected browser")),
              mock.patch.object(self.driver, "_snapshot_browser_downloads") as downloads,
              mock.patch.object(self.driver, "_click_control") as click):
            self.assertEqual(self.driver.query(req).state, "unknown")
            self.assertTrue(self.driver._pending_video_path.exists())
            self.assertIsNone(self.driver._load_attempt_meta(req.attempt_id)["staged_media_path"])
            choice = {"verified_editor": marker["editor"], "name": marker["name"], "resume": True}
            result = self.driver._download_bound_card_to_output_dir(
                download_controls=[choice], output_dir=req.output_dir, attempt_id=req.attempt_id,
                channel=req.channel, verified_prompt=req.prompt, editor_meta=meta)
            self.assertEqual(result, (staged, "video/mp4"))
            self.assertFalse(self.driver._pending_video_path.exists())
            self.assertEqual(self.driver._load_attempt_meta(req.attempt_id)["download_facts"]["duration_ms"], 8000)
            downloads.assert_not_called()
            click.assert_not_called()

    def test_interrupted_move_recovers_only_the_captured_video(self) -> None:
        from scripts.flow_browser_contract import UiDriverError

        req, meta, marker, staged = self._pending_editor_video("interrupted")
        self.driver._pending_video_path.unlink()
        choice = {"verified_editor": marker["editor"], "name": marker["name"]}
        move = shutil.move

        def interrupt(src, dest):
            move(src, dest)
            raise OSError("stopped after move")

        def download(ctrl, *, not_submitted):
            self._write_editor_video(self.driver._browser_downloads_dir / "clip.mp4", 15)

        with (mock.patch.object(self.driver, "_click_control", side_effect=download) as click,
              mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("unexpected browser"))):
            with mock.patch("shutil.move", side_effect=interrupt), self.assertRaisesRegex(OSError, "stopped after move"):
                self.driver._download_bound_card_to_output_dir(
                    download_controls=[choice], output_dir=req.output_dir, attempt_id=req.attempt_id,
                    channel=req.channel, verified_prompt=req.prompt, editor_meta=meta)
            tmp = staged.with_name(f".{staged.name}.tmp")
            original = tmp.read_bytes()
            self._write_editor_video(tmp, 15, 1080)
            with self.assertRaises(UiDriverError):
                self.driver.query(req)
            self.assertTrue(self.driver._pending_video_path.exists())
            self.assertFalse(staged.exists())
            tmp.write_bytes(original)
            self.assertEqual(self.driver.query(req).media_path, staged)
            self.assertFalse(tmp.exists())
            self.assertFalse(self.driver._pending_video_path.exists())
            click.assert_called_once_with(choice, not_submitted=False)

    def test_moved_video_refuses_unsafe_or_unowned_media_without_releasing_marker(self) -> None:
        from scripts.flow_browser_contract import UiDriverError

        for case in ("attempt", "project", "asset", "task", "before", "channel", "unsubmitted", "no-tile",
                     "wrong-dir", "symlink", "raw-link", "hardlink", "multiple", "foreign-path",
                     "damaged", "mime", "duration", "no-probe", "no-capture", "no-marker", "other-marker"):
            with (self.subTest(case=case),
                  mock.patch.object(self.driver, "_navigate_to_channel", side_effect=AssertionError("unexpected browser")),
                  mock.patch.object(self.driver, "_click_control") as click):
                req, meta, marker, staged = self._pending_editor_video(case)
                actual = req.output_dir.parent / "other.mp4"
                self._write_editor_video(actual, 8 if case == "duration" else 15)
                if case == "raw-link":
                    req.output_dir.rename(req.output_dir.parent / "other")
                    req.output_dir.symlink_to(req.output_dir.parent / "other", target_is_directory=True)
                if case == "symlink":
                    staged.symlink_to(actual)
                elif case == "hardlink":
                    staged.hardlink_to(actual)
                elif case == "foreign-path":
                    meta["staged_media_path"] = str(actual)
                elif case == "damaged":
                    staged.write_bytes(b"not a video")
                elif case == "mime":
                    shutil.copyfile(actual, staged.with_suffix(".webm"))
                else:
                    shutil.copyfile(actual, staged)
                if case == "multiple":
                    staged.with_suffix(".webm").touch()
                if case == "wrong-dir":
                    req = dataclasses.replace(req, output_dir=self.root / "another" / "raw")
                meta.update({
                    "attempt": {"attempt_id": "another"}, "project": {"project_id": "other"},
                    "asset": {"verified_asset_id": "other"}, "task": {"task_id": None},
                    "before": {"pre_click_card_ids": [req.task_id]}, "no-tile": {"verified_tile_id": None},
                    "channel": {"channel": "flow_music"}, "unsubmitted": {"submitted": False},
                }.get(case, {}))
                self.driver._save_attempt_meta(req.attempt_id, meta)
                if case == "no-marker":
                    self.driver._pending_video_path.unlink()
                elif case == "other-marker":
                    self.driver._save_private_json(self.driver._pending_video_path, {**marker, "attempt_id": "other"})
                elif case == "no-capture":
                    self.driver._save_private_json(self.driver._pending_video_path, {**marker, "capture_sha256": None})
                with contextlib.ExitStack() as stack:
                    if case == "no-probe":
                        stack.enter_context(mock.patch("shutil.which", return_value=None))
                    with self.assertRaises(UiDriverError) as error:
                        self.driver.query(req)
                    self.assertEqual((error.exception.code, error.exception.not_submitted), ("MEDIA_UNAVAILABLE", False))
                    if case not in ("wrong-dir", "no-marker"):
                        with self.assertRaises(UiDriverError):
                            self.driver._pending_video_download("next", marker["editor"] + "2")
                self.assertEqual(self.driver._load_attempt_meta(req.attempt_id), meta)
                self.assertEqual(self.driver._pending_video_path.exists(), case != "no-marker")
                click.assert_not_called()

    def test_hd_download_late_file_belongs_to_original_attempt_even_after_restart(self) -> None:
        from scripts import flow_browser_ui as ui
        from scripts.flow_browser_contract import UiDriverError, UiQueryRequest

        prompt = "Shot one at the pier"
        bound = "tile-" + hashlib.sha256(prompt.encode()).hexdigest()[:16] + "-1"
        addr = "flow.google.com/project/sail/edit/asset"
        meta = {"project_id": "sail", "verified_asset_id": "asset", "verified_tile_id": "clip-one",
                "duration_seconds": 15, "submitted": True, "task_id": bound, "is_grid_tile": True,
                "pre_click_cards_observed": True, "pre_click_card_ids": []}
        hd = {"index": 2, "role": "menu item", "name": "1080p 已高清重塑", "text": "1080p 已高清重塑",
              "description": "免费", "in_menu": True, "states": ["enabled", "sensitive"]}
        detail = {"address_url": addr, "history_texts": [prompt], "video_duration_seconds": 15,
                  "texts": ["Balance: 9940"], "controls": [], "cards": []}
        req = UiQueryRequest(attempt_id="late-hd", channel="flow_video", unit="flow_video_credits",
                             model_id="omni-flash-1.2", parameters={"durationSeconds": 15}, task_id=bound,
                             output_dir=self.driver._media_root / "late-hd" / "raw", meta={}, prompt=prompt)
        self.driver._save_attempt_meta(req.attempt_id, meta)
        self.driver._download_timeout_s = 0
        with (mock.patch.object(self.driver, "_navigate_to_channel", return_value={**detail, "controls": [hd]}),
              mock.patch.object(self.driver, "_run_atspi", return_value={"do_action": False, "action_attempted": True}) as act,
              mock.patch.object(self.driver, "_click_bbox") as mouse):
            with self.assertRaises(UiDriverError) as err:
                self.driver.query(req)
            self.assertEqual((err.exception.state, err.exception.not_submitted), ("unknown", False))
            act.assert_called_once_with("act", "2", "click", "menu item", hd["name"], addr, "15", not_submitted=False)
            mouse.assert_not_called()

        recovered = ui.OfficialFlowUiDriver(state_dir=self.root / "state", media_root=self.root / "media",
                                            home_override=str(self.root), download_timeout_s=0)
        with (mock.patch.object(recovered, "_navigate_to_channel", return_value=detail) as navigate,
              mock.patch.object(recovered, "_snapshot", return_value={**detail, "video_duration_seconds": 8}) as live,
              mock.patch.object(recovered, "_press_key") as key,
              mock.patch.object(recovered, "_click_control") as click):
            for _ in range(2):
                with self.assertRaises(UiDriverError) as timeout:
                    recovered.query(req)
                self.assertEqual(timeout.exception.code, "MEDIA_UNAVAILABLE")
            key.assert_not_called()
            live.return_value = detail
            with self.assertRaises(UiDriverError):
                recovered.query(req)
            key.assert_called_once_with("ctrl+r", not_submitted=False)
            # 另一镜不能借用共享下载目录，也不能重触发上一镜的下载。
            with self.assertRaises(UiDriverError):
                recovered._download_bound_card_to_output_dir(
                    download_controls=[{**hd, "verified_editor": addr + "2"}], output_dir=recovered._media_root / "other" / "raw",
                    attempt_id="other", channel="flow_video", verified_prompt="Shot two")
            pending = recovered._pending_video_path.read_bytes()
            recovered._download_timeout_s = 2
            if shutil.which("ffprobe"):
                self._write_editor_video(recovered._browser_downloads_dir / "wrong.mp4", 8)
                with self.assertRaises(UiDriverError) as wrong:
                    recovered.query(req)
                self.assertEqual(wrong.exception.code, "MEDIA_UNAVAILABLE")
                self.assertFalse(recovered._load_attempt_meta(req.attempt_id).get("staged_media_path"))
            self._write_editor_video(recovered._browser_downloads_dir / "late.mp4", 15, 1080)
            navigate.return_value = {**detail, "video_duration_seconds": 8}
            self.assertEqual(recovered.query(req).state, "unknown")
            navigate.return_value = detail
            result = recovered.query(req)
            self.assertEqual((result.state, result.task_id), ("succeeded", bound))
            self.assertEqual((result.download_option, result.download_balance_before), ("1080p_free", 9940))
            self.assertEqual(recovered.query(req).media_path, result.media_path)
            click.assert_not_called()
            key.assert_called_once()
            # 已落盘并写入原任务后，在删除下载标记前退出。下一镜应能辨认陈旧标记。
            recovered._pending_video_path.write_bytes(pending)
            self.assertIsNone(recovered._pending_video_download("other", addr + "2"))
            self.assertFalse(recovered._pending_video_path.exists())

    def test_flow_music_producer_ui_model_verification_and_settings_menu_exclusion(self) -> None:
        from scripts import flow_browser_ui as ui
        from scripts.flow_browser_contract import UiDriverError, UiQuoteRequest

        # 1) _find_settings_trigger_button 不得误点 flowmusic.app 左下角 Settings menu
        music_controls = [
            {"index": 1, "role": "button", "name": "Settings menu", "text": "", "description": "", "states": ["enabled"]},
            {"index": 2, "role": "button", "name": "Account settings", "text": "", "description": "", "states": ["enabled"]},
            {"index": 3, "role": "button", "name": "Chat settings", "text": "", "description": "", "states": ["enabled"]},
        ]
        self.assertEqual(ui._find_settings_trigger_button(music_controls), (None, False))

        # 2) 新版 Producer UI：Chat settings -> Instrument (Lyria 3.5) -> Toggle compose panel；
        #    无价格标签时严格返回 QUOTE_UNAVAILABLE（绝不编造）；有明确价格时返回完整报价与余额 30650。
        base_controls = [
            {"index": 1, "role": "button", "name": "Settings menu", "text": "", "states": ["enabled", "sensitive"], "bbox": [22, 794, 232, 44]},
            {"index": 2, "role": "button", "name": "Toggle compose panel", "text": "", "states": ["enabled", "sensitive"], "bbox": [882, 121, 40, 40]},
            {"index": 3, "role": "button", "name": "Chat settings", "text": "", "states": ["enabled", "sensitive"], "bbox": [342, 726, 34, 34]},
            {"index": 4, "role": "entry", "name": "Sound description", "text": "", "states": ["editable", "enabled", "sensitive"], "bbox": [2130, 673, 0, 4968]},
            {"index": 5, "role": "toggle button", "name": "Toggle instrumental mode", "text": "", "states": ["enabled", "sensitive"], "bbox": [1147, 276, 45, 24]},
            {"index": 6, "role": "button", "name": "Generate", "text": "Generate", "states": ["enabled", "sensitive"], "bbox": [1120, 754, 118, 32]},
        ]
        session_collapsed = {
            "address_url": "https://www.flowmusic.app/session/abc",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Google Flow Music", "Compose"],
            "controls": base_controls,
        }
        chat_settings_open = {
            "address_url": "https://www.flowmusic.app/session/abc",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Google Flow Music", "Chat settings", "Instrument", "Lyria 3.5"],
            "controls": [
                {"index": 10, "role": "menu item", "name": "Instrument Frontier music models Lyria 3.5", "text": "", "states": ["enabled", "sensitive"]},
            ],
        }
        compose_open_unpriced = {
            **session_collapsed,
            "controls": [
                *base_controls[:3],
                {"index": 4, "role": "entry", "name": "Sound description", "text": "", "states": ["editable", "enabled", "sensitive"], "bbox": [838, 385, 163, 312]},
                {"index": 5, "role": "toggle button", "name": "Toggle instrumental mode", "text": "", "states": ["enabled", "sensitive", "checked"], "bbox": [957, 276, 44, 24]},
                {"index": 6, "role": "button", "name": "Generate", "text": "Generate", "states": ["enabled", "sensitive"], "bbox": [902, 754, 118, 32]},
            ],
        }
        req = UiQuoteRequest(
            channel="flow_music",
            model_id="flow-lyria",
            prompt="Warm felt piano miniature",
            parameters={"format": "mp3", "instrumental": True},
            output_count=1,
        )
        snaps_unpriced = iter([chat_settings_open, session_collapsed, compose_open_unpriced])
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=session_collapsed),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted: next(snaps_unpriced)),
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(self.driver, "_press_escape"),
        ):
            with self.assertRaises(UiDriverError) as err:
                self.driver.quote(req)
        self.assertEqual((err.exception.code, err.exception.not_submitted), ("QUOTE_UNAVAILABLE", True))

        # 若官方 Generate 按钮展示明确单次积分，则通过 Settings menu 采回余额并成功报价
        compose_open_priced = {
            **compose_open_unpriced,
            "controls": [
                *compose_open_unpriced["controls"][:-1],
                {"index": 6, "role": "button", "name": "Generate - 5 credits", "text": "Generate - 5 credits", "states": ["enabled", "sensitive"], "bbox": [902, 754, 118, 32]},
            ],
        }
        settings_menu_open = {
            "address_url": "https://www.flowmusic.app/session/abc",
            "has_document": True,
            "doc_busy": False,
            "texts": ["Google Flow Music", "30650 credits"],
            "controls": [{"index": 20, "role": "link", "name": "30650 credits", "text": "", "states": ["enabled"]}],
        }
        snaps_priced = iter([chat_settings_open, session_collapsed, compose_open_priced, settings_menu_open, compose_open_priced])
        with (
            mock.patch.object(self.driver, "_navigate_to_channel", return_value=session_collapsed),
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted: next(snaps_priced)),
            mock.patch.object(self.driver, "_click_control"),
            mock.patch.object(self.driver, "_press_escape"),
        ):
            quote_res = self.driver.quote(req)
        self.assertEqual(quote_res.credits, 5)
        self.assertEqual(quote_res.observed_balance, 30650)

    def test_video_mode_rejects_grid_only_and_ambiguous_but_accepts_settings_toggles(self) -> None:
        from scripts import flow_browser_ui as ui

        grid = {"index": 6, "role": "toggle button", "name": "Video", "states": ["enabled"]}
        trigger = {"index": 23, "role": "button", "name": "Settings trigger", "states": ["enabled"]}
        image = {**grid, "index": 26, "name": "Image"}
        video = {**grid, "index": 27}
        radio = {**video, "role": "radio button"}
        count = {**radio, "index": 30, "name": "x1", "states": ["enabled", "checked"]}
        page = {"texts": ["Model: Omni 1.2 Flash"]}
        args = dict(channel="flow_video", model_id="omni-flash-1.2", parameters={}, output_count=1)
        with (mock.patch.object(self.driver, "_click_control") as click,
              mock.patch.object(self.driver, "_close_settings_popover")):
            for controls in (
                [grid, trigger], [{**grid, "index": 5, "name": "All media"}, image, grid],
                [grid, trigger, radio, {**radio, "index": 28}], [grid, trigger, {**radio, "states": ["showing"]}],
            ):
                with self.assertRaises(ui.UiDriverError) as err:
                    self.driver._ensure_settings_and_apply_parameters({**page, "controls": [*controls, count]}, **args)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            click.assert_not_called()
            for prefix in ([grid, trigger], [image]):
                before = {**page, "controls": [*prefix, video, count]}
                after = {**page, "controls": [*prefix, {**video, "states": ["enabled", "pressed"]}, count]}
                with mock.patch.object(self.driver, "_snapshot", return_value=after):
                    self.driver._ensure_settings_and_apply_parameters(before, **args)
                click.assert_called_once_with(video, not_submitted=True)
                click.reset_mock()

    def test_quote_flow_video_exits_stranded_asset_detail_route(self) -> None:
        from scripts.flow_browser_contract import UiQuoteRequest

        project = "flow.google.com/project/sail"
        detail_url = f"{project}/edit/asset123"
        back = {"index": 1, "role": "button", "name": "返回按钮，用于前往上一页", "text": "", "states": ["enabled", "sensitive"]}
        settings_trigger = {"index": 2, "role": "button", "name": "设置触发器", "text": "视频 · 720p · 8 秒x1", "states": ["enabled", "sensitive"]}
        video_radio = {"index": 3, "role": "radio button", "name": "视频", "text": "视频", "states": ["enabled", "checked"]}
        aspect_radio = {"index": 4, "role": "radio button", "name": "16:9", "text": "16:9", "states": ["enabled", "checked"]}
        res_radio = {"index": 5, "role": "radio button", "name": "720p", "text": "720p", "states": ["enabled", "checked"]}
        count_radio = {"index": 6, "role": "radio button", "name": "x1", "text": "x1", "states": ["enabled", "checked"]}
        model_btn = {"index": 7, "role": "button", "name": "选择模型系列", "text": "Omni 1.2 Flash", "states": ["enabled", "sensitive", "showing"]}
        model_opt = {"index": 8, "role": "menu item", "name": "Omni 1.2 Flash", "text": "Omni 1.2 Flash", "states": ["enabled", "sensitive", "showing", "visible"], "in_menu": True}
        account = {"index": 9, "role": "button", "name": "账号详情", "text": "", "states": ["enabled", "sensitive"]}
        close_acct = {"index": 10, "role": "button", "name": "关闭账号面板", "text": "", "states": ["enabled", "sensitive"]}

        stranded_detail = {
            "address_url": detail_url,
            "has_document": True,
            "doc_busy": False,
            "texts": ["返回按钮，用于前往上一页", "完成场景编辑", "描述如何编辑此视频…"],
            "cards": [],
            "controls": [back],
        }
        grid_home = {
            "address_url": project,
            "has_document": True,
            "doc_busy": False,
            "texts": ["Flow", "视频 · 720p · 8 秒x1"],
            "cards": [],
            "controls": [settings_trigger, account],
        }
        popover_open = {
            "address_url": project,
            "has_document": True,
            "doc_busy": False,
            "texts": ["模式", "视频", "模型", "Omni 1.2 Flash", "视频分辨率", "720p", "时长", "8 秒", "时长 8 秒 生成将消耗", "生成将消耗", "24 个点数", "x1"],
            "cards": [],
            "controls": [video_radio, model_btn, aspect_radio, res_radio, count_radio, account],
        }
        family_menu_open = {
            "address_url": project,
            "has_document": True,
            "doc_busy": False,
            "texts": ["Omni 1.2 Flash"],
            "cards": [],
            "controls": [video_radio, model_btn, model_opt],
        }
        acct_open = {
            "address_url": project,
            "has_document": True,
            "doc_busy": False,
            "texts": ["账号详情", "AI 积分余额", "25,050 个 Google Flow 点数"],
            "cards": [],
            "controls": [close_acct],
        }

        clicked: list[str] = []
        snaps = iter([stranded_detail, grid_home, popover_open, family_menu_open, popover_open, grid_home, acct_open, grid_home])
        req = UiQuoteRequest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Calm sunlit mountain lake",
            parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none"},
            output_count=1,
        )
        with (
            mock.patch.object(self.driver, "_snapshot", side_effect=lambda *, not_submitted: next(snaps)),
            mock.patch.object(self.driver, "_click_control", side_effect=lambda ctrl, *, not_submitted: clicked.append(str(ctrl.get("name", "")))),
            mock.patch.object(self.driver, "_press_escape"),
        ):
            res = self.driver.quote(req)

        self.assertEqual(res.credits, 24)
        self.assertEqual(res.observed_balance, 25050)
        self.assertEqual(clicked[0], "返回按钮，用于前往上一页")

    def test_quote_rejects_reference_and_frame_images_before_browser_interaction(self) -> None:
        from scripts.flow_browser_contract import UiDriverError, UiQuoteRequest

        for params in (
            {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "hasFirstFrame": True},
            {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "hasLastFrame": True},
            {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "referenceImageCount": 1},
        ):
            req = UiQuoteRequest(
                channel="flow_video",
                model_id="omni-flash-1.2",
                prompt="Sunrise over misty harbour",
                parameters=params,
                output_count=1,
            )
            with (
                self.subTest(params=params),
                mock.patch.object(self.driver, "_navigate_to_channel") as nav,
                mock.patch.object(self.driver, "_run_atspi") as atspi,
            ):
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                nav.assert_not_called()
                atspi.assert_not_called()

    def test_static_recaptcha_footer_vs_mixed_and_with_prompt_challenges(self) -> None:
        import scripts.flow_browser_ui as ui
        from scripts.flow_browser_contract import UiDriverError

        # 1) 无输入框但仅有静态底栏说明：不误报 AUTH_REQUIRED
        for footer in (
            "本网站受 reCAPTCHA 保护并适用 Google",
            "本网站受 reCAPTCHA 保护并适用 Google 隐私权政策和服务条款。",
            "This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.",
        ):
            ui.check_auth_and_region_gates(
                {"address_url": "https://flow.google.com/project/p-static", "texts": ["ULTRA", footer], "controls": []},
                not_submitted=True,
            )

        prompt_ctrl = {
            "index": 0,
            "role": "entry",
            "name": "您希望创作什么？",
            "text": "",
            "description": "",
            "states": ["editable", "enabled", "multi line", "sensitive", "showing", "visible"],
            "bbox": [300, 800, 340, 24],
        }

        # 2) 同行混杂静态说明与真实挑战、或已有输入框但出现真实挑战文本/交互控件：一律拦截 AUTH_REQUIRED
        for bad_snap in (
            {
                "address_url": "https://flow.google.com/project/p-mixed",
                "texts": ["本网站受 reCAPTCHA 保护并适用 Google 隐私权政策和服务条款 请完成 reCAPTCHA 验证"],
                "controls": [prompt_ctrl],
            },
            {
                "address_url": "https://flow.google.com/project/p-mixed-no-prompt",
                "texts": ["本网站受 reCAPTCHA 保护并适用 Google reCAPTCHA blocked"],
                "controls": [],
            },
            {
                "address_url": "https://flow.google.com/project/p-prompt-challenge",
                "texts": ["Please complete the reCAPTCHA verification to continue"],
                "controls": [prompt_ctrl],
            },
            {
                "address_url": "https://flow.google.com/project/p-iframe-challenge",
                "texts": ["本网站受 reCAPTCHA 保护并适用 Google"],
                "controls": [
                    prompt_ctrl,
                    {"index": 1, "role": "internal frame", "name": "reCAPTCHA", "text": "", "description": "", "states": ["showing", "visible"]},
                ],
            },
        ):
            with self.assertRaises(UiDriverError) as err:
                ui.check_auth_and_region_gates(bad_snap, not_submitted=True)
            self.assertEqual(err.exception.code, "AUTH_REQUIRED")

        # 3) 已有输入框时孤立的「reCAPTCHA 验证失败，无法生成视频」属于生成侧拒单告警而非登录/交互挑战墙，不可误判 AUTH_REQUIRED
        ui.check_auth_and_region_gates(
            {
                "address_url": "https://flow.google.com/project/p-orphan-toast",
                "texts": ["reCAPTCHA 验证失败，无法生成视频"],
                "controls": [prompt_ctrl],
            },
            not_submitted=False,
        )

    def test_real_atspi_three_layer_flow_agent_recovery_and_ufffc_draft_guards(self) -> None:
        import types
        import scripts.flow_browser_ui as ui
        from scripts.flow_browser_contract import UiDriverError, UiQuoteRequest

        action_log: list[tuple[str, str]] = []

        class _StateSet:
            def __init__(self, items: list[str]) -> None:
                self._items = list(items)

            def getStates(self) -> list[str]:  # noqa: N802
                return list(self._items)

        class _TextIface:
            def __init__(self, val: str) -> None:
                self._val = val

            @property
            def characterCount(self) -> int:  # noqa: N802
                return len(self._val)

            def getText(self, start: int, end: int) -> str:  # noqa: N802
                return self._val[start:end]

        class _CompIface:
            def __init__(self, node: FakeNode) -> None:
                self._node = node

            def getExtents(self, _coord: int) -> Any:  # noqa: N802
                b = self._node._bbox
                return types.SimpleNamespace(x=b[0], y=b[1], width=b[2], height=b[3])

            def grabFocus(self) -> bool:  # noqa: N802
                if self._node.on_focus is not None:
                    self._node.on_focus()
                return True

        class _ActIface:
            def __init__(self, node: FakeNode) -> None:
                self._node = node

            @property
            def nActions(self) -> int:  # noqa: N802
                return len(self._node.actions)

            def getName(self, idx: int) -> str:  # noqa: N802
                return self._node.actions[idx]

            def doAction(self, idx: int) -> bool:  # noqa: N802
                act_name = self.getName(idx)
                action_log.append((act_name, self._node.name))
                if self._node.on_action is not None:
                    self._node.on_action(act_name)
                return True

        class DurationValue:
            minimumValue, maximumValue, minimumIncrement = 0, 12, 1
            currentValue = 5

        value = DurationValue()

        class FakeNode:
            def __init__(
                self,
                role: str,
                name: str = "",
                *,
                description: str = "",
                text: str = "",
                states: list[str] | None = None,
                bbox: list[int] | None = None,
                actions: tuple[str, ...] = ("click",),
                children: list[FakeNode] | None = None,
                on_action: Any = None,
                on_focus: Any = None,
            ) -> None:
                self._role = role
                self.name = name
                self.description = description
                self._text = text
                self._states = list(states or ["enabled", "sensitive", "showing", "visible"])
                self._bbox = list(bbox or [100, 100, 80, 32])
                self.actions = actions
                self._children = list(children or [])
                self.on_action = on_action
                self.on_focus = on_focus

            @property
            def childCount(self) -> int:  # noqa: N802
                return len(self._children)

            def getChildAtIndex(self, idx: int) -> FakeNode:  # noqa: N802
                return self._children[idx]

            def getRoleName(self) -> str:  # noqa: N802
                return self._role

            def getState(self) -> _StateSet:  # noqa: N802
                return _StateSet(self._states)

            def queryText(self) -> _TextIface:  # noqa: N802
                return _TextIface(self._text)

            def queryComponent(self) -> _CompIface:  # noqa: N802
                return _CompIface(self)

            def queryAction(self) -> _ActIface:  # noqa: N802
                return _ActIface(self)

            def getAttributes(self) -> list[str]:  # noqa: N802
                return ["tag:input"] if self._role == "slider" else []

            def queryValue(self) -> DurationValue:  # noqa: N802
                if self._role != "slider":
                    raise NotImplementedError
                return value

        state: dict[str, Any] = {
            "account_open": True,
            "layer": "default_video",  # default_video -> parent_settings -> sidebar -> agent_bar -> native
            "popover_open": False,
            "model_menu_open": False,
            "draft_mode": "empty_ufffc",  # empty_ufffc | ufffc_paragraph | ufffc_image
            "native_prompt_text": "",
            "native_prompt_children": [],
            "hydrate_draft_on_click": False,
            "recaptcha_iframe": False,
            "inject_drift_once": True,
            "generate_clicks": 0,
        }

        def build_tree() -> FakeNode:
            doc_children: list[FakeNode] = []
            # 模拟快照与动作之间的动态节点插入（测试索引漂移防护绝不误点开始生成）
            if state.get("drift_active"):
                doc_children.append(FakeNode("push button", "动态提示横幅"))
            # 顶栏常驻单行项目标题与搜索框（含非空项目名，不得误判为用户草稿）
            doc_children.extend([
                FakeNode(
                    "entry",
                    "可编辑文本",
                    text="12月 15 - 10:20",
                    states=["editable", "enabled", "sensitive", "showing", "single line", "visible"],
                ),
                FakeNode(
                    "entry",
                    "搜索",
                    text="",
                    states=["editable", "enabled", "sensitive", "showing", "single line", "visible"],
                ),
                FakeNode("static", "ULTRA"),
                FakeNode("static", "25,050 个 Google Flow 点数"),
                FakeNode("static", "本网站受 reCAPTCHA 保护并适用 Google"),
            ])

            if state["layer"] != "native":
                # 普通智能体输入区与三层面板期间均常驻「智能体设置」按钮与 pressed Flow 智能体开关
                if state["draft_mode"] == "empty_ufffc":
                    editor_children = [FakeNode("paragraph", "", text="", states=["showing", "visible"])]
                elif state["draft_mode"] == "ufffc_paragraph":
                    editor_children = [FakeNode("paragraph", "", text="用户尚未发送的分镜草稿", states=["showing", "visible"])]
                else:
                    editor_children = [FakeNode("image", "已挂载人物参考图", states=["showing", "visible"])]

                doc_children.extend([
                    FakeNode("push button", "开始生成"),
                    FakeNode("push button", "智能体设置"),
                    FakeNode("static", "智能体设置"),
                    FakeNode(
                        "entry",
                        "向 Flow 智能体提问",
                        text="\ufffc",
                        states=["editable", "enabled", "focusable", "multi line", "sensitive", "showing", "visible"],
                        children=editor_children,
                    ),
                    FakeNode(
                        "toggle button",
                        "Flow 智能体",
                        description="关闭 Flow 智能体",
                        states=["pressed", "enabled", "showing", "visible"],
                        actions=("click", "uncheck"),
                        on_action=lambda act: state.__setitem__("layer", "native") if act == "uncheck" else (_ for _ in ()).throw(AssertionError("must use uncheck")),
                    ),
                ])

            if state["layer"] == "default_video":
                doc_children.extend([
                    FakeNode("static", "视频默认设置"),
                    FakeNode("push button", "返回", on_action=lambda _a: state.__setitem__("layer", "parent_settings")),
                    FakeNode("push button", "选择模型系列"),
                    FakeNode("radio button", "16:9", states=["checkable", "checked", "enabled", "showing", "visible"]),
                    FakeNode("radio button", "720p", states=["checkable", "checked", "enabled", "showing", "visible"]),
                    FakeNode("radio button", "x1", states=["checkable", "checked", "enabled", "showing", "visible"]),
                ])
            elif state["layer"] == "parent_settings":
                doc_children.extend([
                    FakeNode("static", "适用于此项目的智能体设置。"),
                    FakeNode("static", "图片默认设置"),
                    FakeNode("static", "视频默认设置"),
                    FakeNode("push button", "返回", on_action=lambda _a: state.__setitem__("layer", "sidebar")),
                ])
            elif state["layer"] == "sidebar":
                doc_children.extend([
                    FakeNode("push button", "打开会话历史记录"),
                    FakeNode("static", "调整智能体面板大小"),
                    FakeNode("push button", "关闭", on_action=lambda _a: state.__setitem__("layer", "agent_bar")),
                ])
            elif state["layer"] == "native":
                if state.get("recaptcha_iframe"):
                    doc_children.append(FakeNode("internal frame", "reCAPTCHA", states=[]))
                doc_children.extend([
                    FakeNode(
                        "entry",
                        "您希望创作什么？",
                        text=state["native_prompt_text"],
                        states=["editable", "enabled", "focusable", "multi line", "sensitive", "showing", "visible"],
                        bbox=[315, 816, 346, 24],
                        children=list(state["native_prompt_children"]),
                    ),
                    FakeNode(
                        "toggle button",
                        "Flow 智能体",
                        description="开启 Flow 智能体",
                        states=["enabled", "showing", "visible"],
                        actions=("click", "check"),
                    ),
                    FakeNode(
                        "push button",
                        "设置触发器",
                        text="视频 · 720p · 8 秒x1",
                        states=["enabled", "expandable", "has popup", "sensitive", "showing", "visible"],
                        on_action=lambda _a: state.__setitem__("popover_open", True),
                    ),
                    FakeNode(
                        "push button",
                        "开始生成",
                        states=(
                            ["enabled", "focusable", "sensitive", "showing", "visible"]
                            if state["native_prompt_text"].strip(" \n\t\r\ufffc\u200b")
                            else ["showing", "visible"]
                        ),
                        on_action=lambda _a: state.__setitem__("generate_clicks", state["generate_clicks"] + 1),
                    ),
                ])
                if state["popover_open"]:
                    duration = state.get("display_duration", value.currentValue + 3)
                    credits = "60 个点数" if duration == 15 else "24 个点数"
                    if state.get("delayed_price") and duration == 15:
                        state["delayed_price"] = False
                        credits = "24 个点数"
                    doc_children.extend([
                        FakeNode("radio button", "视频", states=["checkable", "checked", "enabled", "showing", "visible"]),
                        FakeNode(
                            "push button",
                            "选择模型系列",
                            states=["enabled", "expandable", "has popup", "showing", "visible"],
                            on_action=lambda _a: state.__setitem__("model_menu_open", True),
                        ),
                        FakeNode("radio button", "16:9", states=["checkable", "checked", "enabled", "showing", "visible"]),
                        FakeNode("radio button", "720p", states=["checkable", "checked", "enabled", "showing", "visible"]),
                        FakeNode("radio button", "x1", states=["checkable", "checked", "enabled", "showing", "visible"]),
                        FakeNode("static", "时长"),
                        FakeNode("static", f"{duration} 秒"),
                        *state.get("sliders", []),
                        FakeNode("static", f"时长 {duration} 秒 生成将消耗"),
                        FakeNode("link", credits, text=credits),
                    ])
                    if state["model_menu_open"]:
                        doc_children.append(
                            FakeNode(
                                "menu item",
                                "Omni 1.2 Flash",
                                text="Omni 1.2 Flash",
                                on_action=lambda _a: state.__setitem__("model_menu_open", False),
                            )
                        )

            if state["account_open"]:
                doc_children.append(
                    FakeNode("push button", "关闭账号面板", on_action=lambda _a: state.__setitem__("account_open", False))
                )

            addr = FakeNode(
                "entry",
                "Address and search bar",
                text="https://flow.google.com/project/proj-live-88",
                states=["enabled", "sensitive"],
            )
            doc = FakeNode("document web", "Flow", states=["showing", "visible"], children=doc_children)
            win = FakeNode("frame", "Google Flow - Chromium", states=["active"], children=[addr, doc])
            app = FakeNode("application", "chromium", children=[win])
            return FakeNode("desktop frame", "main", children=[app])

        def fake_run_atspi(*helper_args: str, not_submitted: bool) -> dict[str, Any]:
            if helper_args[0] == "recover_flow_video_panel" and state.get("inject_drift_once"):
                state["inject_drift_once"] = False
                state["drift_active"] = True
            fake_pyatspi = types.ModuleType("pyatspi")
            fake_pyatspi.DESKTOP_COORDS = 0
            fake_pyatspi.stateToString = lambda s: str(s)
            fake_pyatspi.Registry = types.SimpleNamespace(getDesktop=lambda _idx: build_tree())
            out_buf = io.StringIO()
            ns: dict[str, Any] = {"__name__": "__main__"}
            with (
                mock.patch.dict(sys.modules, {
                    "pyatspi": fake_pyatspi,
                    "gi.repository": types.SimpleNamespace(GLib=types.SimpleNamespace(Error=OSError)),
                }),
                mock.patch.object(sys, "argv", ["helper.py", *helper_args]),
                contextlib.redirect_stdout(out_buf),
            ):
                try:
                    exec(compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec"), ns)
                except SystemExit:
                    pass
            return json.loads(out_buf.getvalue().strip().splitlines()[-1])

        req = UiQuoteRequest(
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Quiet coastal lighthouse at dusk",
            parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
            output_count=1,
        )

        # (A) U+FFFC 包裹真实可见段落或已挂载图片时：判定非空草稿，0 点击立即拒绝 CAPABILITY_UNAVAILABLE
        for bad_draft in ("ufffc_paragraph", "ufffc_image"):
            state.update(account_open=True, layer="default_video", draft_mode=bad_draft, inject_drift_once=False, drift_active=False)
            action_log.clear()
            with (
                self.subTest(draft_mode=bad_draft),
                mock.patch.object(self.driver, "_ensure_browser_alive"),
                mock.patch.object(self.driver, "_run_atspi", side_effect=fake_run_atspi),
            ):
                with self.assertRaises(UiDriverError) as err:
                    self.driver.quote(req)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertEqual(action_log, [], "存在用户草稿文本或挂载图片时严禁执行任何关闭或 uncheck 操作")

        # (B) 空 U+FFFC 编辑器 + 账号面板 + ①视频默认设置 -> ②上级设置 -> ③侧边栏 -> 普通智能体栏 uncheck -> 复原原生控件并核出 24 点
        state.update(
            account_open=True,
            layer="default_video",
            popover_open=False,
            model_menu_open=False,
            draft_mode="empty_ufffc",
            inject_drift_once=True,
            drift_active=False,
        )
        action_log.clear()
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_run_atspi),
            mock.patch.object(self.driver, "_press_escape", side_effect=lambda *, not_submitted=True: state.__setitem__("popover_open", False)),
        ):
            init_snap = fake_run_atspi("snapshot", not_submitted=True)
            self.assertFalse(ui._is_settings_popover_open(init_snap), "绝不可将视频默认设置子面板误判为原生视频设置弹层")
            quote_res = self.driver.quote(req)

        self.assertEqual(quote_res.credits, 24)
        self.assertEqual(quote_res.observed_balance, 25050)
        self.assertEqual(
            action_log[:5],
            [
                ("click", "关闭账号面板"),
                ("click", "返回"),
                ("click", "返回"),
                ("click", "关闭"),
                ("uncheck", "Flow 智能体"),
            ],
        )
        self.assertNotIn(("click", "开始生成"), action_log)
        self.assertNotIn(("click", "智能体设置"), action_log)

        # 保持触发器旧摘要 8 秒，只有弹层正文、滑块和刷新后的费用可以确认切换。
        slider = FakeNode("slider", "时长", states=["enabled", "focusable", "showing", "visible"])
        state.update(sliders=[slider], delayed_price=True)
        longer = dataclasses.replace(req, parameters={**req.parameters, "durationSeconds": 15})
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_run_atspi),
            mock.patch.object(self.driver, "_click_bbox") as mouse,
            mock.patch.object(self.driver, "_press_escape", side_effect=lambda *, not_submitted=True: state.update(popover_open=False)),
        ):
            self.assertEqual(self.driver.quote(longer).credits, 60)
            self.assertEqual(value.currentValue, 12)
            slider.name = "Duration"
            self.assertEqual(self.driver.quote(req).credits, 24)
            self.assertEqual(value.currentValue, 5)
            for sliders in ([], [slider, slider], [FakeNode("slider", "Volume")],
                            [FakeNode("slider", "时长", states=["focusable", "showing"])]):
                state.update(sliders=sliders)
                with self.subTest(sliders=sliders), self.assertRaises(UiDriverError) as err:
                    self.driver.quote(longer)
                self.assertEqual((err.exception.code, err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertEqual(value.currentValue, 5)
            state.update(sliders=[slider])
            with mock.patch.object(value, "maximumValue", 13), self.assertRaises(UiDriverError):
                self.driver.quote(longer)
            self.assertEqual(value.currentValue, 5)
            mouse.assert_not_called()
        state.pop("sliders")

        # (C) 完整 AT-SPI walk/collect 链路：普通提示框 + 名为 reCAPTCHA 的 internal frame 必须在核价与提交时拦截 AUTH_REQUIRED
        from scripts.flow_browser_contract import UiSubmitRequest

        sub_req = UiSubmitRequest(
            attempt_id="att-audit-live-chain",
            channel="flow_video",
            model_id="omni-flash-1.2",
            prompt="Quiet coastal lighthouse at dusk",
            parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "outputCount": 1},
            output_count=1,
            quote_id="qt-audit-1",
            max_credits=24,
            unit="flow_video_credits",
            image_paths=(),
            output_dir=self.root / "audit-out",
        )
        pasted: list[str] = []

        state.update(
            account_open=False,
            layer="native",
            popover_open=False,
            model_menu_open=False,
            native_prompt_text="",
            native_prompt_children=[],
            recaptcha_iframe=True,
            inject_drift_once=False,
            drift_active=False,
            generate_clicks=0,
        )
        action_log.clear()
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_run_atspi),
            mock.patch.object(self.driver, "_paste_text", side_effect=lambda txt, *, not_submitted=True: pasted.append(txt)),
        ):
            live_snap = fake_run_atspi("snapshot", not_submitted=True)
            self.assertTrue(
                any(c.get("role") == "internal frame" and c.get("name") == "reCAPTCHA" for c in live_snap["controls"]),
                "AT-SPI walk 必须将 internal frame 采集进 controls",
            )
            with self.assertRaises(UiDriverError) as q_err:
                self.driver.quote(req)
            self.assertEqual((q_err.exception.code, q_err.exception.not_submitted), ("AUTH_REQUIRED", True))
            with self.assertRaises(UiDriverError) as s_err:
                self.driver.submit(sub_req)
            self.assertEqual((s_err.exception.code, s_err.exception.not_submitted), ("AUTH_REQUIRED", True))
            self.assertEqual(pasted, [])
            self.assertEqual(action_log, [])

        # (D) 退出智能体前空白，恢复普通创作页后出现真实非空草稿（纯文本或 U+FFFC 段落）：必须在恢复后/粘贴前停止，严禁调 _paste_text 清空原草稿
        for restored_text, restored_children in (
            ("用户原有未发送分镜草稿", []),
            ("\ufffc", [FakeNode("paragraph", "", text="U+FFFC 包裹的原生页草稿", states=["showing", "visible"])]),
        ):
            state.update(
                account_open=False,
                layer="agent_bar",
                popover_open=False,
                model_menu_open=False,
                draft_mode="empty_ufffc",
                native_prompt_text=restored_text,
                native_prompt_children=restored_children,
                hydrate_draft_on_click=False,
                recaptcha_iframe=False,
                inject_drift_once=False,
                drift_active=False,
                generate_clicks=0,
            )
            pasted.clear()
            with (
                self.subTest(restored_text=restored_text),
                mock.patch.object(self.driver, "_ensure_browser_alive"),
                mock.patch.object(self.driver, "_run_atspi", side_effect=fake_run_atspi),
                mock.patch.object(self.driver, "_click_bbox"),
                mock.patch.object(self.driver, "_paste_text", side_effect=lambda txt, *, not_submitted=True: pasted.append(txt)),
                mock.patch.object(self.driver, "_press_escape", side_effect=lambda *, not_submitted=True: state.__setitem__("popover_open", False)),
            ):
                with self.assertRaises(UiDriverError) as s_err:
                    self.driver.submit(sub_req)
                self.assertEqual((s_err.exception.code, s_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertEqual(pasted, [], "恢复普通创作页发现已有草稿时严禁调用 _paste_text 清空草稿")
                self.assertEqual(state["generate_clicks"], 0)

        # (E) 恢复后初始空白，但在点击聚焦输入框后惰性浮现草稿或状态未知：粘贴前刷新快照必须拦截，严禁 _paste_text
        state.update(
            account_open=False,
            layer="native",
            popover_open=False,
            model_menu_open=False,
            native_prompt_text="",
            native_prompt_children=[],
            hydrate_draft_on_click=True,
            recaptcha_iframe=False,
            inject_drift_once=False,
            drift_active=False,
            generate_clicks=0,
        )
        pasted.clear()
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_run_atspi),
            mock.patch.object(
                self.driver,
                "_click_bbox",
                side_effect=lambda _b, *, not_submitted=True: state.__setitem__("native_prompt_text", "聚焦后惰性恢复的本地草稿"),
            ),
            mock.patch.object(self.driver, "_paste_text", side_effect=lambda txt, *, not_submitted=True: pasted.append(txt)),
            mock.patch.object(self.driver, "_press_escape", side_effect=lambda *, not_submitted=True: state.__setitem__("popover_open", False)),
        ):
            with self.assertRaises(UiDriverError) as focus_err:
                self.driver.submit(sub_req)
            self.assertEqual((focus_err.exception.code, focus_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            self.assertEqual(pasted, [], "聚焦后浮现非空草稿时严禁调用 _paste_text")

        # 未知草稿状态（如缺 text 字段或裸 U+FFFC 无 has_draft=False 证明）同样阻断粘贴
        for unknown_entry in (
            {"index": 0, "role": "entry", "name": "您希望创作什么？", "states": ["editable", "enabled", "sensitive", "multi line"]},
            {"index": 0, "role": "entry", "name": "您希望创作什么？", "text": "\ufffc", "states": ["editable", "enabled", "sensitive", "multi line"]},
        ):
            pasted.clear()
            with (
                mock.patch.object(self.driver, "_paste_text", side_effect=lambda txt, *, not_submitted=True: pasted.append(txt)),
                self.assertRaises(UiDriverError) as unk_err,
            ):
                self.driver._enter_prompt({"address_url": "https://flow.google.com/project/p1", "texts": [], "controls": [unknown_entry]}, "New prompt")
            self.assertEqual((unk_err.exception.code, unk_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            self.assertEqual(pasted, [])

        # (F) 正常纯文本空白草稿下：退出智能体 -> 恢复原生页 -> 聚焦复核空白 -> 正常粘贴并点击 1 次开始生成（无退化）
        # 先验证：粘贴后立刻出现、或等待生成按钮启用轮询期间才出现 internal frame reCAPTCHA -> 均 0 次生成点击、不写已提交 meta！
        for challenge_phase in ("after_paste", "during_wait_generate"):
            wait_polls = {"n": 0}
            state.update(
                account_open=False,
                layer="native",
                popover_open=False,
                model_menu_open=False,
                native_prompt_text="",
                native_prompt_children=[],
                hydrate_draft_on_click=False,
                recaptcha_iframe=False,
                inject_drift_once=False,
                drift_active=False,
                generate_clicks=0,
            )

            def paste_with_phase(txt: str, *, not_submitted: bool = True, _phase: str = challenge_phase) -> None:
                _ = not_submitted
                pasted.append(txt)
                if _phase == "after_paste":
                    state["native_prompt_text"] = txt
                    state["recaptcha_iframe"] = True
                else:
                    # 首帧暂保持按钮未启用，促使进入 _wait_for_generate_button 轮询；轮询第 2 帧同时出现启用按钮与挑战框
                    state["native_prompt_text"] = ""

            def atspi_with_wait_challenge(*args: str, not_submitted: bool, _phase: str = challenge_phase) -> dict[str, Any]:
                if _phase == "during_wait_generate" and args[0] == "snapshot" and pasted:
                    wait_polls["n"] += 1
                    if wait_polls["n"] >= 2:
                        state["native_prompt_text"] = "Quiet coastal lighthouse at dusk"
                        state["recaptcha_iframe"] = True
                return fake_run_atspi(*args, not_submitted=not_submitted)

            pasted.clear()
            chal_req = UiSubmitRequest(
                attempt_id=f"att-post-paste-chal-{challenge_phase}",
                channel="flow_video",
                model_id="omni-flash-1.2",
                prompt="Quiet coastal lighthouse at dusk",
                parameters={"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "outputCount": 1},
                output_count=1,
                quote_id="qt-chal",
                max_credits=24,
                unit="flow_video_credits",
                image_paths=(),
                output_dir=self.root / f"chal-{challenge_phase}",
            )
            with (
                self.subTest(challenge_phase=challenge_phase),
                mock.patch.object(self.driver, "_ensure_browser_alive"),
                mock.patch.object(self.driver, "_run_atspi", side_effect=atspi_with_wait_challenge),
                mock.patch.object(self.driver, "_click_bbox"),
                mock.patch.object(self.driver, "_paste_text", side_effect=paste_with_phase),
                mock.patch.object(self.driver, "_press_escape", side_effect=lambda *, not_submitted=True: state.__setitem__("popover_open", False)),
            ):
                with self.assertRaises(UiDriverError) as c_err:
                    self.driver.submit(chal_req)
                self.assertEqual((c_err.exception.code, c_err.exception.not_submitted), ("AUTH_REQUIRED", True))
                self.assertEqual(state["generate_clicks"], 0, "粘贴后或等待按钮时出现挑战绝不可点击开始生成")
                self.assertIsNone(self.driver._load_attempt_meta(chal_req.attempt_id), "拦截在点击前不得写入已提交 meta")

        state.update(
            account_open=False,
            layer="agent_bar",
            popover_open=False,
            model_menu_open=False,
            draft_mode="empty_ufffc",
            native_prompt_text="",
            native_prompt_children=[],
            hydrate_draft_on_click=False,
            recaptcha_iframe=False,
            inject_drift_once=False,
            drift_active=False,
            generate_clicks=0,
        )
        pasted.clear()
        with (
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_run_atspi),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(
                self.driver,
                "_paste_text",
                side_effect=lambda txt, *, not_submitted=True: (pasted.append(txt), state.__setitem__("native_prompt_text", txt)),
            ),
            mock.patch.object(self.driver, "_press_escape", side_effect=lambda *, not_submitted=True: state.__setitem__("popover_open", False)),
        ):
            state.update(sliders=[slider], delayed_price=True)
            longer_sub = dataclasses.replace(sub_req, parameters=longer.parameters)
            with self.assertRaises(UiDriverError) as price:
                self.driver.submit(longer_sub)
            self.assertEqual((price.exception.code, price.exception.not_submitted), ("PRICE_EXCEEDED", True))
            self.assertEqual(state["generate_clicks"], 0)
            value.currentValue = 5
            sub_ok = self.driver.submit(dataclasses.replace(longer_sub, max_credits=60))
            self.assertEqual(value.currentValue, 12)
            self.assertEqual(self.driver._load_attempt_meta(sub_req.attempt_id)["duration_seconds"], 15)
            self.assertEqual(sub_ok.credits_quoted, 60)
            state.pop("sliders")
            value.currentValue = 5
        self.assertEqual(sub_ok.state, "submitted")
        self.assertIs(sub_ok.not_submitted, False)
        self.assertEqual(pasted, ["Quiet coastal lighthouse at dusk"])
        self.assertEqual(state["generate_clicks"], 1)

        # (G) 根可编辑 entry 读取 queryText/childCount 异常时 fail-closed（has_draft=True），而普通非文本装饰容器未实现 Text 仍判空
        class NoTextSection(FakeNode):
            def queryText(self) -> _TextIface:  # noqa: N802
                raise NotImplementedError("decorative container has no Text iface")

        class BrokenQueryTextEntry(FakeNode):
            def queryText(self) -> _TextIface:  # noqa: N802
                raise RuntimeError("D-Bus queryText failed on root entry")

        class BrokenChildrenEntry(FakeNode):
            @property
            def childCount(self) -> int:  # noqa: N802
                raise RuntimeError("D-Bus childCount failed on root entry")

        def eval_entry_snap(entry_node: FakeNode) -> dict[str, Any]:
            addr = FakeNode("entry", "Address and search bar", text="https://flow.google.com/project/proj-live-88", states=["enabled", "sensitive"])
            doc = FakeNode("document web", "Flow", states=["showing", "visible"], children=[entry_node])
            win = FakeNode("frame", "Flow - Chromium", states=["active"], children=[addr, doc])
            desktop = FakeNode("desktop frame", "main", children=[FakeNode("application", "chromium", children=[win])])
            fake_pyatspi = types.ModuleType("pyatspi")
            fake_pyatspi.DESKTOP_COORDS = 0
            fake_pyatspi.stateToString = lambda s: str(s)
            fake_pyatspi.Registry = types.SimpleNamespace(getDesktop=lambda _idx: desktop)
            out_buf = io.StringIO()
            ns: dict[str, Any] = {"__name__": "__main__"}
            with (
                mock.patch.dict(sys.modules, {
                    "pyatspi": fake_pyatspi,
                    "gi.repository": types.SimpleNamespace(GLib=types.SimpleNamespace(Error=OSError)),
                }),
                mock.patch.object(sys, "argv", ["helper.py", "snapshot"]),
                contextlib.redirect_stdout(out_buf),
            ):
                try:
                    exec(compile(ui._ATSPI_HELPER_SCRIPT, "<atspi_helper>", "exec"), ns)
                except SystemExit:
                    pass
            return json.loads(out_buf.getvalue().strip().splitlines()[-1])

        ok_decorated = eval_entry_snap(
            FakeNode(
                "entry",
                "您希望创作什么？",
                text="\ufffc",
                states=["editable", "enabled", "multi line", "sensitive", "showing", "visible"],
                children=[NoTextSection("section", "", states=["showing", "visible"], children=[FakeNode("paragraph", "", text="", states=["showing", "visible"])])],
            )
        )
        self.assertIs(ok_decorated["controls"][0]["has_draft"], False)
        self.assertFalse(ui._has_non_empty_user_draft(ok_decorated))

        for broken_entry in (
            BrokenQueryTextEntry("entry", "您希望创作什么？", states=["editable", "enabled", "multi line", "sensitive", "showing", "visible"]),
            BrokenChildrenEntry("entry", "您希望创作什么？", text="", states=["editable", "enabled", "multi line", "sensitive", "showing", "visible"]),
        ):
            broken_snap = eval_entry_snap(broken_entry)
            self.assertIs(broken_snap["controls"][0]["has_draft"], True, "根 entry 读取异常必须 fail-closed 标为 has_draft=True")
            self.assertTrue(ui._has_non_empty_user_draft(broken_snap))

        # (H) 未知扣点音乐：Details 初始折叠展开后露出已有曲名/聚焦浮现曲名均 0 粘贴拒绝；空白折叠展开成功写入且不跨请求残留
        music_state: dict[str, Any] = {
            "details_open": False,
            "title": "用户已写曲名",
            "hydrate_title_on_focus": False,
            "prompt": "",
            "gen_clicks": 0,
            "title_pastes": 0,
        }

        def build_music_snap() -> dict[str, Any]:
            controls: list[dict[str, Any]] = []
            if not music_state["details_open"]:
                controls.append({"index": 0, "role": "button", "name": "Expand Details section", "text": "", "description": "", "states": ["enabled", "sensitive"], "bbox": [10, 10, 60, 24]})
            else:
                controls.extend([
                    {"index": 0, "role": "button", "name": "Collapse Details section", "text": "", "description": "", "states": ["enabled", "sensitive"], "bbox": [10, 10, 60, 24]},
                    {"index": 1, "role": "button", "name": "Upload image", "text": "", "description": "", "states": ["enabled", "sensitive"], "bbox": [10, 40, 60, 24]},
                    {"index": 2, "role": "entry", "name": "", "text": music_state["title"], "description": "", "states": ["editable", "enabled", "sensitive", "single line"], "bbox": [10, 80, 160, 24]},
                ])
            base_idx = len(controls)
            controls.extend([
                {"index": base_idx, "role": "entry", "name": "Sound description", "text": music_state["prompt"], "description": "", "states": ["editable", "enabled", "sensitive"], "bbox": [10, 140, 260, 40]},
                {"index": base_idx + 1, "role": "button", "name": "Generate", "text": "Generate", "description": "", "states": ["enabled", "sensitive"], "bbox": [10, 210, 90, 32]},
            ])
            return {
                "ok": True,
                "has_document": True,
                "doc_busy": False,
                "address_url": "https://www.flowmusic.app/session/s-unpriced",
                "texts": ["MEMBER", "Model: Lyria 3.5", "Balance: 120 credits"],
                "cards": [],
                "controls": controls,
            }

        last_focused = {"name": None}

        def fake_music_atspi(*args: str, not_submitted: bool) -> dict[str, Any]:
            _ = not_submitted
            if args[0] == "snapshot":
                return build_music_snap()
            if args[0] == "act":
                idx, mode = int(args[1]), args[2]
                snap = build_music_snap()
                ctrl = snap["controls"][idx]
                if mode == "focus":
                    if ctrl["name"] == "" and music_state["hydrate_title_on_focus"]:
                        music_state["title"] = "聚焦后浮现的旧曲名"
                    last_focused["name"] = ctrl["name"]
                    cur_text = music_state["title"] if ctrl["name"] == "" else music_state["prompt"]
                    if len(args) >= 4 and args[3] == "require_blank" and cur_text:
                        return {"ok": True, "focused": False, "has_draft": True, "reason": "DRAFT_NOT_EMPTY", "bbox": ctrl["bbox"]}
                    return {"ok": True, "focused": True, "has_draft": bool(cur_text), "name": ctrl["name"], "bbox": ctrl["bbox"]}
                if mode == "click":
                    if ctrl["name"] == "Expand Details section":
                        music_state["details_open"] = True
                    elif ctrl["name"] == "Generate":
                        music_state["gen_clicks"] += 1
                    return {"ok": True, "do_action": True, "action_attempted": True, "bbox": ctrl["bbox"]}
            raise AssertionError(f"unexpected args {args}")

        def fake_music_paste(txt: str, *, not_submitted: bool = True) -> None:
            _ = not_submitted
            if last_focused["name"] == "":
                music_state["title_pastes"] += 1
                music_state["title"] = txt
            elif last_focused["name"] == "Sound description":
                music_state["prompt"] = txt

        with (
            mock.patch.object(self.driver, "_ensure_browser_alive"),
            mock.patch.object(self.driver, "_navigate_to_channel", side_effect=lambda *a, **k: build_music_snap()),
            mock.patch.object(self.driver, "_run_atspi", side_effect=fake_music_atspi),
            mock.patch.object(self.driver, "_click_bbox"),
            mock.patch.object(self.driver, "_paste_text", side_effect=fake_music_paste),
        ):
            # 1) Details 初始折叠，展开后露出已有曲名（或聚焦时浮现曲名）-> 0 次粘贴、不覆盖原曲名、不写 submitted meta
            for init_title, hydrate_on_focus in (("用户已写曲名", False), ("", True)):
                music_state.update(details_open=False, title=init_title, hydrate_title_on_focus=hydrate_on_focus, prompt="", gen_clicks=0, title_pastes=0)
                blocked_req = UiSubmitRequest(
                    attempt_id=f"att-music-collapsed-keep-{hydrate_on_focus}",
                    channel="flow_music",
                    model_id="flow-lyria",
                    prompt="Warm ambient piano",
                    parameters={"format": "wav"},
                    output_count=1,
                    quote_id="qt-music-keep",
                    max_credits=None,
                    unit="flow_music_credits",
                    image_paths=(),
                    output_dir=self.root / "music-keep",
                )
                with self.assertRaises(UiDriverError) as m_keep_err:
                    self.driver.submit(blocked_req)
                self.assertEqual((m_keep_err.exception.code, m_keep_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
                self.assertEqual(music_state["title_pastes"], 0, "展开 Details 后发现已有曲名严禁粘贴清空")
                self.assertEqual(music_state["gen_clicks"], 0)
                self.assertIsNone(self.driver._load_attempt_meta(blocked_req.attempt_id))

            # 2) Details 初始折叠且展开后曲名与描述均空白 -> 正常写入随机 Frame 标题并提交成功；重放旧单转只读 query 不重发
            music_state.update(details_open=False, title="", hydrate_title_on_focus=False, prompt="", gen_clicks=0, title_pastes=0)
            unpriced_music_req = UiSubmitRequest(
                attempt_id="att-music-unpriced-1",
                channel="flow_music",
                model_id="flow-lyria",
                prompt="Warm ambient piano",
                parameters={"format": "wav"},
                output_count=1,
                quote_id="qt-music-unpriced",
                max_credits=None,
                unit="flow_music_credits",
                image_paths=(),
                output_dir=self.root / "music-out",
            )
            m_res = self.driver.submit(unpriced_music_req)
            self.assertEqual(m_res.state, "submitted")
            self.assertIs(m_res.not_submitted, False)
            self.assertEqual(music_state["gen_clicks"], 1)
            self.assertTrue(music_state["title"].startswith("Frame "))
            self.assertEqual(music_state["prompt"], "Warm ambient piano")
            replay_res = self.driver.submit(unpriced_music_req)
            self.assertEqual(music_state["gen_clicks"], 1, "同一 attempt_id 重放不得二次点击生成")
            self.assertIs(replay_res.not_submitted, False)

            # 3) 下一笔新单：页面残留上一次的 Frame 标题（即使 Sound description 已空），跨请求不继承豁免，拒绝覆盖
            music_state["prompt"] = ""
            priced_music_req = UiSubmitRequest(
                attempt_id="att-music-next-2",
                channel="flow_music",
                model_id="flow-lyria",
                prompt="Next track",
                parameters={"format": "wav"},
                output_count=1,
                quote_id="qt-music-next",
                max_credits=8,
                unit="flow_music_credits",
                image_paths=(),
                output_dir=self.root / "music-out-2",
            )
            with self.assertRaises(UiDriverError) as next_err:
                self.driver.submit(priced_music_req)
            self.assertEqual((next_err.exception.code, next_err.exception.not_submitted), ("CAPABILITY_UNAVAILABLE", True))
            self.assertEqual(music_state["prompt"], "", "跨请求不保留旧 Frame 标题豁免，不得写入下一笔提示词")

    def test_cookie_service_concurrent_do_get_logs_one_json_per_line(self) -> None:
        """COOKIE_SERVICE do_GET 在多线程并发写入 stdout 时必须保持每条 JSON 完整独占一行。"""
        smoke_path = REPO_ROOT / "scripts" / "smoke-flow-browser-container.py"
        smoke_spec = importlib.util.spec_from_file_location("smoke_cookie_service_mod", smoke_path)
        self.assertIsNotNone(smoke_spec and smoke_spec.loader)
        smoke_mod = importlib.util.module_from_spec(smoke_spec)
        smoke_spec.loader.exec_module(smoke_mod)

        svc_src = smoke_mod.COOKIE_SERVICE
        self.assertIn("serve_forever()", svc_src)
        code = compile(svc_src.rsplit("http.server.ThreadingHTTPServer", 1)[0], "<cookie_service>", "exec")
        ns: dict = {}
        with mock.patch.object(sys, "argv", ["cookie_service", "m1"]):
            exec(code, ns)

        Handler = ns["Handler"]
        svc_time = ns["time"]
        chunks: list[str] = []

        class _YieldingStdout:
            def write(self, data: str) -> int:
                # 切分写入并在中间让出 GIL：只有 LOG_LOCK 覆盖整行写+刷新时，多线程输出才不会交错出 Extra data。
                half = len(data) // 2
                chunks.append(data[:half])
                svc_time.sleep(0.0005)
                chunks.append(data[half:])
                return len(data)

            def flush(self) -> None:
                pass

        errors: list[BaseException] = []
        barrier = threading.Barrier(8)

        def worker(tid: int) -> None:
            try:
                barrier.wait(timeout=5)
                for step in range(5):
                    h = Handler.__new__(Handler)
                    h.path = "/set" if step == 0 else f"/landing/{tid}/{step}"
                    h.headers = {"Cookie": "flowmarker=m1; flowsession=m1_sess"}
                    h.wfile = io.BytesIO()
                    h.send_response = lambda *_a, **_k: None
                    h.send_header = lambda *_a, **_k: None
                    h.end_headers = lambda *_a, **_k: None
                    h.do_GET()
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        with mock.patch.object(sys, "stdout", _YieldingStdout()):
            threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10)

        self.assertEqual(errors, [])
        lines = "".join(chunks).splitlines()
        self.assertEqual(len(lines), 40)
        parsed = [json.loads(line) for line in lines if line.startswith("{")]
        self.assertEqual(len(parsed), 40)
        self.assertEqual(sum(1 for rec in parsed if rec["set_cookie_sent"]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
