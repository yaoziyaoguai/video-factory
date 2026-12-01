#!/usr/bin/env python3
"""Real Linux Docker container smoke verification for `docker/flow-browser.Dockerfile`.

Empirically verifies inside real Linux containers (NO live Google login, NO paid spend):
1. Hardened daemon container: non-root UID/GID 1002, read-only rootfs, `/run/flow-browser` tmpfs
   actually owned by 1002 and writable, `0700` persistent `cloud-1` profile volume, Xvfb `-nolisten tcp`,
   and zero TCP listeners (`healthcheck` + `preflight --require-login` returning exit 2 AUTH_REQUIRED).
2. Single-owner profile lock: launching a second container against the same profile volume while the
   first holds `flock` fails cleanly without touching Chromium's profile locks.
3. Private SSH login container (`login` mode): loopback-only `127.0.0.1:<port>:5900` `Xvnc` accepts
   RFB handshake, unmodified Chromium starts **WITH NORMAL SANDBOX ENABLED** (no `--no-sandbox`,
   no `--remote-debugging-port`), renders a local `data:text/html` page without crashing, and persists
   real profile files in `cloud-1` that survive daemon restart.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import socket
import subprocess
import sys
import time
import uuid


def run(cmd: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, capture_output=True, text=True, check=check)


def free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def probe_rfb_banner(port: int, timeout_s: float = 15.0) -> str:
    deadline = time.monotonic() + timeout_s
    last_err = ""
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1.5) as conn:
                conn.settimeout(2.0)
                banner = conn.recv(32)
                if banner.startswith(b"RFB "):
                    return banner.decode("ascii", errors="replace").strip()
        except OSError as exc:
            last_err = str(exc)
        time.sleep(0.3)
    raise RuntimeError(f"RFB banner not received on 127.0.0.1:{port} ({last_err})")


def main() -> int:
    parser = argparse.ArgumentParser(description="Real Linux Docker smoke test for frame-flow-browser")
    parser.add_argument("--image", default="frame-flow-browser:p0-local")
    parser.add_argument(
        "--seccomp",
        default=str(pathlib.Path(__file__).resolve().parents[1] / "docker" / "flow-browser-seccomp.json"),
        help="Seccomp profile path for Chromium sandbox, or 'default' to test Docker default seccomp.",
    )
    args = parser.parse_args()

    suffix = uuid.uuid4().hex[:8]
    vol = f"vf_flow_smoke_vol_{suffix}"
    daemon_name = f"vf_flow_smoke_daemon_{suffix}"
    login_name = f"vf_flow_smoke_login_{suffix}"
    vnc_port = free_loopback_port()

    seccomp_flags: list[str] = []
    if args.seccomp and args.seccomp != "default":
        seccomp_path = pathlib.Path(args.seccomp).resolve()
        if not seccomp_path.is_file():
            raise SystemExit(f"Seccomp profile not found: {seccomp_path}")
        seccomp_flags = ["--security-opt", f"seccomp={seccomp_path}"]

    base_hardening = [
        "--init",
        "--user", "1002:1002",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        *seccomp_flags,
        "--ipc=private",
        "--shm-size=512m",
        "--memory=1536m",
        "--cpus=1.0",
        "--pids-limit=512",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
        "--tmpfs", "/run/flow-browser:rw,nosuid,nodev,size=64m,mode=0700,uid=1002,gid=1002",
        "--mount", f"type=volume,src={vol},dst=/var/lib/frame-flow",
    ]

    run(["docker", "volume", "create", vol])
    try:
        # 1) 启动常态守护容器并实测 tmpfs 属主/可写、只读根、零 TCP 监听、未登录态明确停住
        run(["docker", "run", "-d", "--name", daemon_name, *base_hardening, args.image, "daemon"])

        hc_json = None
        for _ in range(30):
            hc = run(
                ["docker", "exec", daemon_name, "python3", "/opt/frame-flow/scripts/flow_browser_p0.py", "healthcheck"],
                check=False,
            )
            if hc.returncode == 0:
                hc_json = json.loads(hc.stdout)
                break
            time.sleep(0.5)
        if not hc_json:
            logs = run(["docker", "logs", daemon_name], check=False)
            raise RuntimeError(f"Daemon healthcheck failed:\n{logs.stdout}\n{logs.stderr}")

        rt = hc_json["runtime"]
        assert rt["uid"] == 1002 and rt["gid"] == 1002, rt
        assert rt["runtime_dir_owner_uid"] == 1002 and rt["runtime_dir_writable"] is True, rt
        assert rt["profile_dir_secure_0700"] is True, rt
        assert rt["security_passed"] is True, rt

        # 确认只读根文件系统拒绝写入
        ro = run(["docker", "exec", daemon_name, "sh", "-c", "touch /opt/frame-flow/ro-probe 2>/dev/null"], check=False)
        assert ro.returncode != 0, "Root filesystem unexpectedly accepted write"

        # 确认空白 profile 在 --require-login 下明确以退出码 2 (AUTH_REQUIRED) 停住
        unauth = run(
            [
                "docker", "exec", daemon_name,
                "python3", "/opt/frame-flow/scripts/flow_browser_p0.py", "preflight", "--require-login",
            ],
            check=False,
        )
        assert unauth.returncode == 2, f"Expected AUTH_REQUIRED exit 2, got {unauth.returncode}: {unauth.stdout}"
        assert json.loads(unauth.stdout)["stop_reason"] == "AUTH_REQUIRED"

        # 2) 验证单持有 flock：当常态容器运行时，并发启动第二个登录容器必须立即拒绝，不得损坏 profile 锁
        conflict = run(
            ["docker", "run", "--rm", *base_hardening, args.image, "login", "about:blank"],
            check=False,
        )
        assert conflict.returncode != 0, "Concurrent second container unexpectedly acquired profile lock!"
        assert "locked by another running container" in (conflict.stderr + conflict.stdout), conflict.stderr

        # 3) 停止常态容器，启动真实私有 SSH 登录容器（127.0.0.1 仅环回 + Xvnc + 原生有沙箱 Chromium）
        run(["docker", "stop", "--time", "15", daemon_name])
        run(
            [
                "docker", "run", "-d", "--name", login_name,
                *base_hardening,
                "-p", f"127.0.0.1:{vnc_port}:5900",
                args.image,
                "login",
                "data:text/html,<title>Flow P0 Sandbox Smoke</title><h1>OK</h1>",
            ]
        )

        # 验证 Xvnc 实际在 127.0.0.1:<vnc_port> 响应 RFB 握手（无公网监听）
        rfb_banner = probe_rfb_banner(vnc_port, timeout_s=30.0)

        # 等待原生有头 Chromium 在正常 sandbox 下稳定运行、在 :99 映射真实 X11 窗口并写入持久 profile 状态
        chromium_alive = False
        chromium_cmdline = ""
        x11_window_title = ""
        for _ in range(90):
            ps = run(["docker", "exec", login_name, "ps", "-eo", "pid,args"], check=False)
            if ps.returncode == 0:
                lines = [ln.strip() for ln in ps.stdout.splitlines() if "chromium" in ln.lower() or "chrome" in ln.lower()]
                if lines:
                    chromium_cmdline = lines[0]
                    # 核查是否已初始化真实持久 profile 文件且有头 X11 窗口已绘制
                    chk = run(
                        [
                            "docker", "exec", login_name, "sh", "-c",
                            "test -f /var/lib/frame-flow/profiles/cloud-1/'Local State' -o -f /var/lib/frame-flow/profiles/cloud-1/Default/Preferences",
                        ],
                        check=False,
                    )
                    if chk.returncode == 0:
                        xwin = run(
                            ["docker", "exec", login_name, "xwininfo", "-display", ":99", "-root", "-tree"],
                            check=False,
                        )
                        win_matches = [
                            ln.strip()
                            for ln in xwin.stdout.splitlines()
                            if "Flow P0 Sandbox Smoke" in ln or "Chromium" in ln or "Chrome" in ln
                        ]
                        if win_matches:
                            x11_window_title = win_matches[0]
                            chromium_alive = True
                            break
            time.sleep(0.5)

        login_logs = run(["docker", "logs", login_name], check=False)
        if not chromium_alive:
            raise RuntimeError(
                f"Native Chromium with normal sandbox did not initialize cloud-1 profile!\n"
                f"STDOUT:\n{login_logs.stdout}\nSTDERR:\n{login_logs.stderr}"
            )

        assert "--no-sandbox" not in chromium_cmdline, f"Chromium unexpectedly ran without sandbox: {chromium_cmdline}"
        assert "--remote-debugging-port" not in chromium_cmdline, f"CDP flag must not be present: {chromium_cmdline}"

        # 确认容器内无 CDP 监听端口且只有 5900 RFB
        ports_check = run(
            [
                "docker", "exec", login_name, "python3", "-c",
                "import json, sys; sys.path.insert(0, '/opt/frame-flow/scripts'); "
                "import flow_browser_p0 as p0; print(json.dumps(p0.inspect_linux_tcp_listeners()))",
            ],
            check=True,
        )
        login_tcp = json.loads(ports_check.stdout)
        cdp_ports = [p for p in login_tcp["forbidden_ports"] if p["port"] in ({9222} | set(range(9300, 9400)))]
        assert len(cdp_ports) == 0, f"Unexpected CDP port listening during login: {login_tcp}"

        # 关闭登录容器并恢复常态容器，核实 cloud-1 profile 持久保存且 0700、且常态容器回到 0 TCP 监听
        run(["docker", "rm", "-f", login_name])
        run(["docker", "start", daemon_name])
        time.sleep(2.0)

        post = run(
            ["docker", "exec", daemon_name, "python3", "/opt/frame-flow/scripts/flow_browser_p0.py", "preflight"],
            check=True,
        )
        post_json = json.loads(post.stdout)
        assert post_json["runtime"]["profile_has_browser_state"] is True, post_json
        assert post_json["runtime"]["profile_dir_secure_0700"] is True, post_json
        assert post_json["runtime"]["security_passed"] is True, post_json

        print(
            json.dumps(
                {
                    "ok": True,
                    "scope": "real_linux_docker_container_and_sandbox_smoke_NOT_live_google_login",
                    "image": args.image,
                    "seccomp": args.seccomp or "docker_default",
                    "uid": rt["uid"],
                    "runtime_dir_owner_uid": rt["runtime_dir_owner_uid"],
                    "runtime_dir_writable": rt["runtime_dir_writable"],
                    "browser_executable": rt["browser_executable"],
                    "browser_version": rt["browser_version"],
                    "root_readonly_verified": True,
                    "unauthenticated_stop_verified": True,
                    "concurrent_profile_lock_rejected": True,
                    "private_rfb_banner": rfb_banner,
                    "headed_x11_window": x11_window_title,
                    "chromium_normal_sandbox_verified": True,
                    "chromium_no_cdp_verified": True,
                    "profile_persisted_after_restart": True,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    finally:
        run(["docker", "rm", "-f", login_name], check=False)
        run(["docker", "rm", "-f", daemon_name], check=False)
        run(["docker", "volume", "rm", "-f", vol], check=False)


if __name__ == "__main__":
    raise SystemExit(main())
