#!/usr/bin/env python3
"""Dedicated offline test suite for minimal P0 isolated Linux Flow browser setup.

Covers:
1. Container/Compose isolation, non-root tmpfs ownership, loopback-only login, zero CDP/private RPC.
2. Unauthenticated / missing-prerequisite hard stops (exit code 2, 0 spend).
3. Receipt persistence, anti-double-spend protection, cross-channel isolation, and Frame upload ingest.
"""

from __future__ import annotations

import contextlib
import email.parser
import email.policy
import http.server
import io
import json
import os
import pathlib
import re
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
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
        self.frame_server = MockFrameServer()

    def tearDown(self) -> None:
        self.frame_server.close()
        self.tmp.cleanup()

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
        self.assertIn("mem_limit: 1536m", compose)
        self.assertIn("--ipc=private", login_sh)
        self.assertIn("seccomp=", login_sh)
        self.assertNotIn("--no-sandbox", entrypoint)
        self.assertNotIn("--remote-debugging-port", entrypoint)
        self.assertNotIn("--remote-debugging-port", login_sh)
        self.assertIn("flock -n", entrypoint)
        self.assertIn("127.0.0.1:${FLOW_VNC_BIND_PORT}:5900", login_sh)
        self.assertNotIn("0.0.0.0:", login_sh)
        self.assertNotIn("batchexecute?rpcids=", p0_src)

        # 验证仅容器范围的最小 seccomp（基于 Moby default.json，保留默认拒绝与 mount/bpf/ptrace/reboot 拦截）
        seccomp = json.loads((REPO_ROOT / "docker" / "flow-browser-seccomp.json").read_text(encoding="utf-8"))
        self.assertEqual(seccomp["defaultAction"], "SCMP_ACT_ERRNO")
        unconditional_allow: set[str] = set()
        for rule in seccomp["syscalls"]:
            if rule.get("action") == "SCMP_ACT_ALLOW" and not rule.get("includes"):
                unconditional_allow.update(rule.get("names", []))
        for needed in ("chroot", "clone", "clone3", "setns", "unshare"):
            self.assertIn(needed, unconditional_allow)
        for still_blocked in ("mount", "umount2", "bpf", "ptrace", "init_module", "reboot"):
            self.assertNotIn(still_blocked, unconditional_allow)

        # 验证 /proc/net/tcp{,6} 环回判定兼容 Docker 内置 DNS 127.0.0.11，同时拦截 0.0.0.0 与容器网桥地址
        self.assertTrue(p0._is_proc_net_loopback("tcp", "0100007F"))
        self.assertTrue(p0._is_proc_net_loopback("tcp", "0B00007F"))
        self.assertFalse(p0._is_proc_net_loopback("tcp", "00000000"))
        self.assertFalse(p0._is_proc_net_loopback("tcp", "020012AC"))
        self.assertTrue(p0._is_proc_net_loopback("tcp6", "00000000000000000000000001000000"))
        self.assertFalse(p0._is_proc_net_loopback("tcp6", "00000000000000000000000000000000"))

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
        self.assertNotIn("FRAME_PASSWORD=", doc_text)
        self.assertNotIn("--password-stdin", doc_text)
        self.assertNotIn("--env-file", doc_text)
        self.assertNotIn("--local-only", doc_text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
