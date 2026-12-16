#!/usr/bin/env python3
"""Minimal P0 CLI for isolated Linux Flow browser preflight, stop-gates, anti-double-spend receipts,
and Frame media ingestion.

Scope (E3_P0_SCOPE):
- Pure Python 3.12 stdlib + reuses `scripts/ultra_media_common.py` (`TaskLedger`, `FrameClient`,
  `verify_media_file`).
- Zero speculative DOM automation, zero private `batchexecute`/`/__api` RPC calls, zero webdriver
  evasion, zero homemade X11 network proxy, zero real cookie/credential reading.
- Enforces explicit stop-gates (exit code 2) for missing auth, region, capability, quota, or
  pending recovery receipts, and strictly separates `flow_video_credits` vs `flow_music_credits`.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import http.client
import ipaddress
import json
import math
import os
import pathlib
import re
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator
from typing import Any

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from ultra_media_common import (  # noqa: E402
    DEFAULT_STATE_DIR,
    FrameClient,
    MediaProbeTimeoutError,
    MediaValidationError,
    TaskLedger,
    make_idempotency_key,
    make_task_id,
    utc_now_iso,
    verify_media_file,
)

FLOW_VIDEO_URL = "https://flow.google.com/"
FLOW_MUSIC_URL = "https://www.flowmusic.app/"
VIDEO_CREDIT_UNIT = "flow_video_credits"
MUSIC_CREDIT_UNIT = "flow_music_credits"
DEFAULT_PROFILE = "cloud-1"
# Flow 专用 ffprobe 有界超时（秒），避免低内存容器内长阻塞持锁；不改变 Colab 等其他调用默认行为。
FLOW_FFPROBE_TIMEOUT_S: float = 30.0

_PROFILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$")
FORBIDDEN_DAEMON_PORTS = set(range(5900, 6000)) | {6080, 9222} | set(range(9300, 9400))
FORBIDDEN_HOST_PATHS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("docker_socket_accessible", ("/var/run/docker.sock", "/run/docker.sock")),
    ("creative_runner_socket_accessible", ("/run/frame-creative/runner.sock",)),
    ("frame_app_data_accessible", ("/data/factory",)),
)

UPSTREAM_AUDIT: dict[str, Any] = {
    "upstream": "https://github.com/umutkocak/studiowright",
    "version": "0.2.13",
    "commit": "4f260a1",
    "uses_private_endpoints": True,
    "uses_service_protection_evasion": True,
    "tested_platforms": ["Windows 11"],
    "evidence": [
        "src/studiowright/studio.py:63-83,186-210 & flow/batchexecute.py:17-66 directly post undocumented batchexecute RPC jHPbke with WIZ_global_data CSRF.",
        "src/studiowright/chrome.py:3-11 & docs/notes/flow.md:9-12,26-28 avoid Playwright launch and attach via CDP specifically to keep navigator.webdriver false against reCAPTCHA Enterprise.",
        "README.md:616-617 & chrome.py:45-50 are Windows-tested only and ignore Debian chromium on Linux.",
    ],
    "p0_policy": "Do not install or extend StudioWright private RPC / webdriver-evasion paths; use unmodified Chromium + native web UI + existing TaskLedger/FrameClient.",
}


class FlowStopGate(RuntimeError):
    """Explicit stop gate (exit code 2) when prerequisites, auth, region, capability, or quota fail."""

    def __init__(self, reason_code: str, message: str, *, details: dict[str, Any] | None = None) -> None:
        super().__init__(f"[{reason_code}] {message}")
        self.reason_code = reason_code
        self.message = message
        self.details = details or {}

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": False,
            "status": "stopped",
            "stop_reason": self.reason_code,
            "message": self.message,
            "details": self.details,
        }


def resolve_home(override: str | None = None) -> pathlib.Path:
    raw = (override or os.environ.get("STUDIOWRIGHT_HOME") or "").strip()
    if raw:
        return pathlib.Path(raw).expanduser()
    if sys.platform == "darwin":
        return pathlib.Path.home() / "Library" / "Application Support" / "studiowright"
    return pathlib.Path(os.environ.get("XDG_DATA_HOME") or "~/.local/share").expanduser() / "studiowright"


def resolve_profile_dir(profile: str = DEFAULT_PROFILE, home_override: str | None = None) -> pathlib.Path:
    if not _PROFILE_RE.match(profile):
        raise ValueError(f"Invalid Flow profile name: {profile!r}")
    return resolve_home(home_override) / "profiles" / profile


def detect_browser(channel: str | None = None) -> str | None:
    override = (os.environ.get("FLOW_BROWSER_BIN") or "").strip()
    if override:
        p = pathlib.Path(override)
        return str(p) if p.is_file() and os.access(p, os.X_OK) else None
    eff = (channel or os.environ.get("FLOW_BROWSER_CHANNEL") or "chromium").strip().lower()
    names = (
        ("google-chrome-stable", "google-chrome")
        if eff == "chrome"
        else ("chromium", "chromium-browser", "google-chrome-stable", "google-chrome")
    )
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    if sys.platform == "darwin":
        mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        if pathlib.Path(mac).is_file():
            return mac
    return None


def _is_proc_net_loopback(proto: str, local_hex: str) -> bool:
    """Decode /proc/net/tcp{,6} hex address and check whether it is loopback (127.0.0.0/8 or ::1)."""
    if proto == "tcp" and len(local_hex) == 8:
        addr4 = ipaddress.IPv4Address(int(local_hex, 16).to_bytes(4, sys.byteorder))
        return addr4.is_loopback
    if proto == "tcp6" and len(local_hex) == 32:
        words = [int(local_hex[i : i + 8], 16) for i in range(0, 32, 8)]
        addr6 = ipaddress.IPv6Address(struct.pack("=4I", *words))
        return addr6.is_loopback or (addr6.ipv4_mapped is not None and addr6.ipv4_mapped.is_loopback)
    return False


def inspect_linux_tcp_listeners() -> dict[str, Any]:
    if not sys.platform.startswith("linux"):
        return {"supported": False, "public_listeners": [], "forbidden_ports": []}
    public_listeners: list[dict[str, Any]] = []
    forbidden_ports: list[dict[str, Any]] = []
    for proto, path in (("tcp", pathlib.Path("/proc/net/tcp")), ("tcp6", pathlib.Path("/proc/net/tcp6"))):
        if not path.is_file():
            continue
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines()[1:]:
            cols = line.split()
            if len(cols) < 4 or cols[3] != "0A":
                continue
            local_hex, port_hex = cols[1].split(":", 1)
            port = int(port_hex, 16)
            is_loopback = _is_proc_net_loopback(proto, local_hex)
            entry = {"proto": proto, "port": port, "loopback": is_loopback}
            if not is_loopback:
                public_listeners.append(entry)
            if port in FORBIDDEN_DAEMON_PORTS:
                forbidden_ports.append(entry)
    return {"supported": True, "public_listeners": public_listeners, "forbidden_ports": forbidden_ports}


def check_dir_writable(path: pathlib.Path) -> bool:
    if not path.is_dir():
        return False
    probe = path / f".write-probe-{os.getpid()}"
    try:
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return True
    except OSError:
        return False


def inspect_runtime(
    *,
    profile: str = DEFAULT_PROFILE,
    home_override: str | None = None,
    channel: str | None = None,
    init_profile_dir: bool = False,
) -> dict[str, Any]:
    """Verify non-root isolation, 0700 profile dir, tmpfs writability, browser binary, and 0 public ports.

    NEVER reads browser cookies, Chrome Preferences tokens, or credential secrets.
    """
    base = resolve_home(home_override)
    pdir = resolve_profile_dir(profile, home_override)
    if init_profile_dir:
        for cur in (base, base / "profiles", pdir):
            cur.mkdir(parents=True, exist_ok=True)
            os.chmod(cur, 0o700)

    uid = os.getuid()
    gid = os.getgid()
    dir_exists = pdir.is_dir()
    dir_mode_int = stat.S_IMODE(pdir.stat().st_mode) if dir_exists else None
    profile_secure = bool(dir_exists and dir_mode_int == 0o700)

    # 仅做文件存在性 stat 检查，严禁读取真实 Cookie 或登录凭据内容。
    has_session_files = any(
        (pdir / rel).is_file() for rel in ("Local State", "Default/Preferences", "Default/Cookies")
    )

    runtime_dir = pathlib.Path(os.environ.get("XDG_RUNTIME_DIR") or "/run/flow-browser")
    runtime_dir_writable = check_dir_writable(runtime_dir) if sys.platform.startswith("linux") else True
    runtime_dir_owner_uid = runtime_dir.stat().st_uid if runtime_dir.is_dir() else None

    browser_bin = detect_browser(channel)
    browser_version = None
    if browser_bin:
        ver = subprocess.run([browser_bin, "--version"], capture_output=True, text=True, timeout=10, check=False)
        if ver.returncode == 0:
            browser_version = (ver.stdout or ver.stderr).strip().splitlines()[0]

    display = (os.environ.get("DISPLAY") or "").strip()
    x11_ok = True
    if sys.platform.startswith("linux"):
        xdpy = shutil.which("xdpyinfo")
        if not display.startswith(":"):
            x11_ok = False
        elif xdpy:
            x11_ok = subprocess.run([xdpy, "-display", display], capture_output=True, timeout=5, check=False).returncode == 0
        else:
            x11_ok = pathlib.Path(f"/tmp/.X11-unix/X{display[1:].split('.', 1)[0]}").is_socket()

    tcp_audit = inspect_linux_tcp_listeners()
    violations: list[str] = []
    if uid == 0:
        violations.append("running_as_root")
    if dir_exists and not profile_secure:
        violations.append(f"profile_dir_mode_not_0700 ({oct(dir_mode_int)})")
    if sys.platform.startswith("linux") and not runtime_dir_writable:
        violations.append(f"runtime_dir_not_writable ({runtime_dir}, owner_uid={runtime_dir_owner_uid})")
    for violation_name, forbidden_paths in FORBIDDEN_HOST_PATHS:
        if any(pathlib.Path(p).exists() for p in forbidden_paths):
            violations.append(violation_name)
    if tcp_audit["public_listeners"]:
        violations.append("public_tcp_listener_detected")
    if tcp_audit["forbidden_ports"]:
        violations.append("forbidden_cdp_or_vnc_listener_in_daemon")

    missing: list[str] = []
    if not browser_bin:
        missing.append("browser_executable")
    if sys.platform.startswith("linux") and not x11_ok:
        missing.append("x11_display")
    if not dir_exists:
        missing.append("profile_dir")

    return {
        "platform": sys.platform,
        "uid": uid,
        "gid": gid,
        "is_non_root": uid != 0,
        "profile": profile,
        "profile_dir": str(pdir),
        "profile_dir_exists": dir_exists,
        "profile_dir_mode": oct(dir_mode_int) if dir_mode_int is not None else None,
        "profile_dir_secure_0700": profile_secure,
        "profile_has_browser_state": has_session_files,
        "runtime_dir": str(runtime_dir),
        "runtime_dir_owner_uid": runtime_dir_owner_uid,
        "runtime_dir_writable": runtime_dir_writable,
        "browser_executable": browser_bin,
        "browser_version": browser_version,
        "ffprobe_executable": shutil.which("ffprobe"),
        "display": display,
        "x11_ready": x11_ok,
        "security_violations": violations,
        "security_passed": len(violations) == 0,
        "missing_runtime": missing,
        "local_runtime_ready": len(missing) == 0 and len(violations) == 0,
    }


def _proc_is_non_zombie(pid_dir: pathlib.Path) -> bool:
    try:
        for line in (pid_dir / "status").read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("State:"):
                state = line.split(":", 1)[1].strip()[:1]
                return bool(state) and state != "Z"
    except OSError:
        return False
    return False


def browser_main_pids(profile_dir: pathlib.Path) -> list[int]:
    """PIDs of live (non-zombie) browser main processes on `profile_dir` (child processes carry `--type=`)."""
    proc_root = pathlib.Path("/proc")
    if not proc_root.is_dir():
        return []
    marker = f"--user-data-dir={profile_dir}"
    pids: list[int] = []
    for entry in proc_root.iterdir():
        if not entry.name.isdigit() or not _proc_is_non_zombie(entry):
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        # Linux Chromium 会用空格重写 /proc/<pid>/cmdline，统一将 NUL 与空白切分为独立参数并排除 crashpad/辅助壳。
        tokens = raw.replace(b"\0", b" ").decode("utf-8", errors="replace").split()
        if not tokens:
            continue
        exe = os.path.basename(tokens[0]).lower()
        if ("chrom" in exe) and ("crashpad" not in exe) and marker in tokens and not any(
            tok.startswith("--type=") for tok in tokens
        ):
            pids.append(int(entry.name))
    return sorted(pids)


def browser_profile_pids(profile_dir: pathlib.Path) -> list[int]:
    """All live (non-zombie) Chromium processes bound to `profile_dir` (main + NetworkService + StorageService + renderers)."""
    proc_root = pathlib.Path("/proc")
    if not proc_root.is_dir():
        return []
    marker = f"--user-data-dir={profile_dir}"
    pids: list[int] = []
    for entry in proc_root.iterdir():
        if not entry.name.isdigit() or not _proc_is_non_zombie(entry):
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        tokens = raw.replace(b"\0", b" ").decode("utf-8", errors="replace").split()
        if not tokens:
            continue
        exe = os.path.basename(tokens[0]).lower()
        if "chrom" in exe and marker in tokens:
            pids.append(int(entry.name))
    return sorted(pids)


def graceful_close_browser(*, profile_dir: pathlib.Path, timeout_s: float = 15.0) -> dict[str, Any]:
    """Send SIGHUP to Chromium main process and wait for main + NetworkService/StorageService exit.

    Upstream `chrome/browser/chrome_browser_main_posix.cc` routes SIGHUP to `chrome::AttemptExit()`
    (normal shutdown + SQLite Cookie flush, `exit_type = "Normal"`), whereas SIGTERM triggers
    `chrome::SessionEnding()` fast-exit and loses uncommitted cookies (<30s).
    """
    initial = browser_profile_pids(profile_dir)
    if not initial:
        return {
            "ok": True,
            "clean_exit": True,
            "forced_kill": False,
            "already_stopped": True,
            "signal": "SIGHUP",
            "signaled_pids": [],
            "elapsed_s": 0.0,
        }

    t0 = time.monotonic()
    signaled: set[int] = set()
    while time.monotonic() - t0 < timeout_s:
        remaining = browser_profile_pids(profile_dir)
        if not remaining:
            elapsed = round(time.monotonic() - t0, 3)
            prefs_path = profile_dir / "Default" / "Preferences"
            exit_type: str | None = None
            if prefs_path.is_file():
                try:
                    prefs_obj = json.loads(prefs_path.read_text(encoding="utf-8"))
                    prof_obj = prefs_obj.get("profile") if isinstance(prefs_obj, dict) else None
                    raw_exit = prof_obj.get("exit_type") if isinstance(prof_obj, dict) else None
                    exit_type = raw_exit if isinstance(raw_exit, str) else None
                except (OSError, ValueError):
                    exit_type = None
            clean = exit_type in (None, "Normal")
            return {
                "ok": clean,
                "clean_exit": clean,
                "forced_kill": False,
                "signal": "SIGHUP",
                "signaled_pids": sorted(signaled),
                "exit_type": exit_type,
                "elapsed_s": elapsed,
            }
        for pid in browser_main_pids(profile_dir):
            if pid not in signaled:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGHUP)
                signaled.add(pid)
        time.sleep(0.05)

    lingering = browser_profile_pids(profile_dir)
    for pid in lingering:
        with contextlib.suppress(ProcessLookupError):
            os.kill(pid, signal.SIGKILL)
    kill_deadline = time.monotonic() + 1.0
    while time.monotonic() < kill_deadline and browser_profile_pids(profile_dir):
        time.sleep(0.05)
    return {
        "ok": False,
        "clean_exit": False,
        "forced_kill": True,
        "signal": "SIGHUP",
        "signaled_pids": sorted(signaled),
        "killed_pids": lingering,
        "elapsed_s": round(time.monotonic() - t0, 3),
    }


def probe_uds_health(socket_path: pathlib.Path, *, timeout_s: float = 2.0) -> bool:
    """Probe local UDS API socket via `GET /health` within `timeout_s` (0 TCP)."""
    if not socket_path.is_socket():
        return False
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout_s)
    try:
        sock.connect(str(socket_path))
        sock.sendall(b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        resp = http.client.HTTPResponse(sock)
        resp.begin()
        if resp.status != 200:
            return False
        raw = resp.read(4096)
        payload = json.loads(raw.decode("utf-8"))
        return isinstance(payload, dict) and payload.get("status") == "ok"
    except (OSError, http.client.HTTPException, ValueError, UnicodeDecodeError):
        return False
    finally:
        sock.close()


def probe_public_homepage(url: str, timeout_s: float = 15.0) -> dict[str, Any]:
    """Unauthenticated HTTP status check only; 200 does NOT prove account eligibility or pricing."""
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": "Frame-Flow-P0-Preflight/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return {"url": url, "final_url": resp.geturl(), "status": resp.status, "reachable": resp.status < 400}
    except urllib.error.HTTPError as exc:
        return {"url": url, "status": exc.code, "reachable": False, "detail": str(exc.reason)}
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return {"url": url, "status": None, "reachable": False, "detail": str(exc)}


def verify_mix_ready_audio(
    path: pathlib.Path, *, probe_timeout_s: float | None = None
) -> dict[str, Any]:
    facts = verify_media_file(path, "audio", probe_timeout_s=probe_timeout_s)
    if shutil.which("ffprobe") and not facts.get("has_audio"):
        raise MediaValidationError(f"Audio file has no decodable audio stream for Frame mixing: {path}")
    facts["mix_ready_for_frame"] = True
    return facts


def validate_task_id(task_id: str) -> str:
    """Restrict manual or derived task_id to a single safe identifier (prevents path traversal)."""
    tid = task_id.strip()
    if not _TASK_ID_RE.match(tid):
        raise ValueError(f"Invalid task_id {task_id!r}: expected single identifier matching {_TASK_ID_RE.pattern}")
    return tid


def _validate_non_negative_int(name: str, value: int) -> int:
    if value < 0:
        raise ValueError(f"{name} must be >= 0, got {value!r}")
    return value


def _validate_non_negative_finite(name: str, value: float) -> float:
    if not math.isfinite(value) or value < 0:
        raise ValueError(f"{name} must be a finite number >= 0, got {value!r}")
    return float(value)


@contextlib.contextmanager
def ledger_exclusive_lock(state_dir: pathlib.Path) -> Iterator[None]:
    """Serialize read-check-write state transitions on the single-host P0 ledger."""
    state_dir.mkdir(parents=True, exist_ok=True)
    lock_path = state_dir / ".p0-ledger.lock"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def begin_p0_attempt(
    *,
    state_dir: pathlib.Path,
    channel: str,
    prompt: str,
    auth_state: str,
    region_state: str,
    capability_state: str,
    observed_quote: int | None,
    max_credits: int,
    observed_balance: float | None,
    membership_plan: str | None,
    mark_submitted: bool,
    conversation_id: str | None,
    task_id: str | None,
) -> dict[str, Any]:
    """Gate auth/region/capability/quota and persist an idempotent receipt to prevent double-spend."""
    if channel not in ("flow_video", "flow_music"):
        raise ValueError(f"Unsupported channel: {channel}")
    prompt_clean = prompt.strip()
    if not prompt_clean:
        raise ValueError("Prompt must not be empty.")
    _validate_non_negative_int("max_credits", max_credits)
    if observed_quote is not None:
        _validate_non_negative_int("observed_quote", observed_quote)
    if observed_balance is not None:
        observed_balance = _validate_non_negative_finite("observed_balance", observed_balance)
    manual_tid = validate_task_id(task_id) if task_id is not None else None

    credit_unit = VIDEO_CREDIT_UNIT if channel == "flow_video" else MUSIC_CREDIT_UNIT
    prefix = "fvid" if channel == "flow_video" else "fmus"

    if auth_state != "signed_in":
        raise FlowStopGate(
            "AUTH_REQUIRED",
            f"Account state is {auth_state!r}; sign in via `scripts/flow_browser_login.sh attach` over the private SSH tunnel and pass --auth-state signed_in only after visual confirmation.",
            details={"channel": channel, "auth_state": auth_state, "verification_source": "manual_operator_observation"},
        )
    if region_state == "blocked":
        raise FlowStopGate(
            "REGION_BLOCKED",
            "Observed region state is 'blocked'; stop without using geo-bypassing proxy.",
            details={"channel": channel, "region_state": region_state, "verification_source": "manual_operator_observation"},
        )
    if region_state != "supported":
        raise FlowStopGate(
            "REGION_UNVERIFIED",
            f"Region state is {region_state!r} (unverified); explicitly pass --region-state supported only after observing the live page.",
            details={"channel": channel, "region_state": region_state, "verification_source": "manual_operator_observation"},
        )
    if capability_state == "unavailable":
        raise FlowStopGate(
            "CAPABILITY_UNAVAILABLE",
            "Observed native page capability is 'unavailable'; stop without spending credits.",
            details={"channel": channel, "capability_state": capability_state, "verification_source": "manual_operator_observation"},
        )
    if capability_state != "available":
        raise FlowStopGate(
            "CAPABILITY_UNVERIFIED",
            f"Native page capability is {capability_state!r} (unverified); explicitly pass --capability-state available only after observing the live page.",
            details={"channel": channel, "capability_state": capability_state, "verification_source": "manual_operator_observation"},
        )
    if observed_quote is None:
        raise FlowStopGate(
            "CAPABILITY_UNAVAILABLE",
            "Observed page membership quote is required before recording or submitting.",
            details={"channel": channel},
        )
    if observed_quote > max_credits:
        raise FlowStopGate(
            "INSUFFICIENT_QUOTA",
            f"Observed page quote ({observed_quote} {credit_unit}) exceeds --max-credits ({max_credits}).",
            details={"channel": channel, "observed_quote": observed_quote, "max_credits": max_credits},
        )
    if observed_balance is not None and observed_balance < observed_quote:
        raise FlowStopGate(
            "INSUFFICIENT_QUOTA",
            f"Observed balance ({observed_balance}) is below quoted cost ({observed_quote} {credit_unit}).",
            details={"channel": channel, "observed_balance": observed_balance, "observed_quote": observed_quote},
        )

    # 仅以稳定业务标识生成默认幂等键（不含页面动态报价或会员文案），防止待回收期间重新报价绕过防重扣费。
    stable_identity = {
        "channel": channel,
        "prompt": prompt_clean,
        "conversation_id": conversation_id,
    }
    idem_key = manual_tid if manual_tid is not None else make_idempotency_key(f"{channel}_p0", stable_identity)
    tid = manual_tid if manual_tid is not None else make_task_id(prefix, idem_key)

    with ledger_exclusive_lock(state_dir):
        ledger = TaskLedger(state_dir / "tasks.db")
        existing = ledger.get(tid)
        if existing is not None:
            if existing["kind"] != channel:
                raise FlowStopGate(
                    "RECEIPT_CONFLICT",
                    f"Task {tid} belongs to {existing['kind']}, refusing cross-channel reuse as {channel}.",
                    details={"task_id": tid, "existing_channel": existing["kind"], "channel": channel},
                )
            existing_prompt = existing["request"].get("prompt")
            if existing_prompt is not None and existing_prompt != prompt_clean:
                raise FlowStopGate(
                    "RECEIPT_CONFLICT",
                    f"Task {tid} is bound to a different prompt; refusing conflicting manual task_id reuse.",
                    details={"task_id": tid},
                )
            existing_conv = existing["request"].get("conversation_id")
            if conversation_id is not None and existing_conv is not None and conversation_id != existing_conv:
                raise FlowStopGate(
                    "RECEIPT_CONFLICT",
                    f"Task {tid} is bound to conversation_id={existing_conv!r}, refusing conflicting {conversation_id!r}.",
                    details={"task_id": tid, "existing_conversation_id": existing_conv, "conversation_id": conversation_id},
                )
            if existing["status"] in ("submitted", "timeout_unknown"):
                raise FlowStopGate(
                    "RECEIPT_PENDING_RECOVERY",
                    (
                        f"Task {tid} already has an active/pending receipt (status={existing['status']}); "
                        "refusing duplicate spend. Download the existing output and run `ingest`."
                    ),
                    details={"task_id": tid, "external_id": existing.get("external_id"), "status": existing["status"]},
                )
            if existing["status"] in ("downloaded", "ingested"):
                return {
                    **existing,
                    "verification_source": "manual_operator_observation",
                    "automated_entitlement_check": False,
                    "replayed": True,
                    "duplicate_spend_blocked": True,
                }

        observed_meta: dict[str, Any] = {
            "credit_unit": credit_unit,
            "verification_source": "manual_operator_observation",
            "automated_entitlement_check": False,
            "observed_gates": {
                "auth_state": auth_state,
                "region_state": region_state,
                "capability_state": capability_state,
            },
            "observed_quote": observed_quote,
            "observed_balance_before": observed_balance,
            "membership_plan": membership_plan,
            "quote_verified_at": utc_now_iso(),
        }
        if existing is None:
            ledger.create_or_get(
                task_id=tid,
                kind=channel,
                idempotency_key=idem_key,
                request=stable_identity,
                external_meta=observed_meta,
            )
        next_status = "submitted" if mark_submitted else "quoted"
        meta_patch = dict(observed_meta)
        if mark_submitted:
            meta_patch["submitted_epoch"] = time.time()
        task = ledger.update(tid, status=next_status, meta_patch=meta_patch, error=None)
        return {
            **task,
            "verification_source": "manual_operator_observation",
            "automated_entitlement_check": False,
            "replayed": False,
            "duplicate_spend_blocked": False,
        }


def record_receipt_p0(
    *,
    state_dir: pathlib.Path,
    task_id: str,
    external_id: str,
    status: str = "submitted",
    note: str | None = None,
) -> dict[str, Any]:
    tid = validate_task_id(task_id)
    ext_id = external_id.strip()
    if not ext_id:
        raise ValueError("external_id must not be empty.")
    if status not in ("submitted", "timeout_unknown"):
        raise ValueError(f"Receipt status must be 'submitted' or 'timeout_unknown', got {status!r}")

    with ledger_exclusive_lock(state_dir):
        ledger = TaskLedger(state_dir / "tasks.db")
        task = ledger.get(tid)
        if not task:
            raise KeyError(f"Unknown task_id in ledger: {tid}")
        if task["status"] in ("downloaded", "ingested"):
            raise FlowStopGate(
                "TERMINAL_STATE_IMMUTABLE",
                f"Task {tid} is already in terminal state {task['status']!r}; refusing receipt regression.",
                details={"task_id": tid, "status": task["status"]},
            )
        existing_ext = task.get("external_id")
        if existing_ext and existing_ext != ext_id:
            raise FlowStopGate(
                "RECEIPT_CONFLICT",
                f"Task {tid} already recorded external_id={existing_ext!r}; refusing conflicting {ext_id!r}.",
                details={"task_id": tid, "existing_external_id": existing_ext, "external_id": ext_id},
            )
        if task["status"] == "timeout_unknown" and status == "submitted":
            raise FlowStopGate(
                "RECEIPT_CONFLICT",
                f"Task {tid} is already in 'timeout_unknown'; refusing regression to 'submitted'.",
                details={"task_id": tid, "status": task["status"]},
            )
        meta_patch: dict[str, Any] = {"receipt_recorded_at": utc_now_iso()}
        if note:
            meta_patch["receipt_note"] = note
        return ledger.update(tid, status=status, external_id=ext_id, meta_patch=meta_patch, error=None)


def _is_loopback_host(host: str) -> bool:
    lowered = host.strip().lower()
    if lowered == "localhost":
        return True
    try:
        return ipaddress.ip_address(lowered).is_loopback
    except ValueError:
        return False


def resolve_frame_ingest_url(frame_url: str | None = None) -> str:
    """Require an explicit --frame-url or FRAME_BASE_URL env; never read saved credential files or fall back to localhost:4318."""
    raw_url = (frame_url or "").strip() or os.environ.get("FRAME_BASE_URL", "").strip()
    if not raw_url:
        raise FlowStopGate(
            "FRAME_URL_REQUIRED",
            (
                "Explicit --frame-url or FRAME_BASE_URL (e.g. existing Frame AGENT_UI_ORIGIN https://...) "
                "is required for Frame HTTP ingest; refusing saved-file lookup or silent localhost:4318 fallback."
            ),
        )
    parsed = urllib.parse.urlsplit(raw_url)
    scheme = parsed.scheme.lower()
    if scheme not in ("https", "http"):
        raise ValueError(f"Unsupported Frame URL scheme: {scheme!r} (expected https or loopback http)")
    if parsed.username is not None or parsed.password is not None or "@" in raw_url:
        raise ValueError("Refusing Frame URL with embedded credentials; export FRAME_USERNAME/FRAME_PASSWORD in env.")
    host = parsed.hostname
    if not host:
        raise ValueError("Frame URL must include a valid host.")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Frame URL has an invalid port.") from exc
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("Frame URL port out of range.")
    if scheme == "http" and not _is_loopback_host(host):
        raise ValueError(
            "Plaintext http:// Frame URL is only allowed for loopback hosts; use https:// for remote Frame domains."
        )
    if parsed.query or parsed.fragment:
        raise ValueError("Frame base URL must not include query string or fragment.")
    return raw_url.rstrip("/")


def ingest_p0_media(
    *,
    state_dir: pathlib.Path,
    channel: str,
    file_path: pathlib.Path,
    task_id: str | None = None,
    conversation_id: str | None = None,
    frame_url: str | None = None,
    observed_credits_delta: float | None = None,
) -> dict[str, Any]:
    if channel not in ("flow_video", "flow_music"):
        raise ValueError(f"Unsupported channel: {channel}")
    if observed_credits_delta is not None:
        observed_credits_delta = _validate_non_negative_finite("observed_credits_delta", observed_credits_delta)
    manual_tid = validate_task_id(task_id) if task_id is not None else None

    credit_unit = VIDEO_CREDIT_UNIT if channel == "flow_video" else MUSIC_CREDIT_UNIT
    prefix = "fvid" if channel == "flow_video" else "fmus"
    src = file_path.expanduser().resolve()
    facts = (
        verify_media_file(src, "video", probe_timeout_s=FLOW_FFPROBE_TIMEOUT_S)
        if channel == "flow_video"
        else verify_mix_ready_audio(src, probe_timeout_s=FLOW_FFPROBE_TIMEOUT_S)
    )
    ext = ".mp4" if channel == "flow_video" else (".wav" if facts["mime_type"] == "audio/wav" else ".mp3")
    tid = manual_tid if manual_tid is not None else make_task_id(prefix, f"p0:{channel}:{facts['sha256']}")

    with ledger_exclusive_lock(state_dir):
        ledger = TaskLedger(state_dir / "tasks.db")
        existing = ledger.get(tid)
        if existing is not None:
            if existing["kind"] != channel:
                raise FlowStopGate(
                    "RECEIPT_CONFLICT",
                    f"Task {tid} belongs to {existing['kind']}, refusing cross-channel ingest as {channel}.",
                    details={"task_id": tid, "existing_channel": existing["kind"], "channel": channel},
                )
            existing_conv = existing["request"].get("conversation_id")
            receipt_obj = existing.get("frame_receipt")
            # Frame 正式 UploadReceipt.conversation 是 Conversation，身份字段为 id。
            receipt_conv = receipt_obj["conversation"]["id"] if receipt_obj is not None else None
            bound_conv = existing_conv or receipt_conv
            if conversation_id is not None and bound_conv is not None and conversation_id != bound_conv:
                raise FlowStopGate(
                    "RECEIPT_CONFLICT",
                    f"Task {tid} is bound to conversation_id={bound_conv!r}, refusing conflicting {conversation_id!r}.",
                    details={"task_id": tid, "existing_conversation_id": bound_conv, "conversation_id": conversation_id},
                )
            existing_sha = existing.get("file_sha256")
            if existing_sha is not None and existing_sha != facts["sha256"]:
                raise FlowStopGate(
                    "RECEIPT_CONFLICT",
                    f"Task {tid} already recorded media digest {existing_sha[:12]}; refusing conflicting digest {facts['sha256'][:12]}.",
                    details={"task_id": tid, "existing_sha256": existing_sha, "incoming_sha256": facts["sha256"]},
                )
            if existing["status"] == "ingested" or existing.get("frame_receipt"):
                # 已入库且同摘要：幂等返回，绝不覆写已落盘产物或将终态倒退回 downloaded。
                if existing_sha == facts["sha256"]:
                    return {**existing, "replayed": True}
                raise FlowStopGate(
                    "RECEIPT_CONFLICT",
                    f"Task {tid} already has a Frame receipt without matching media digest; refusing overwrite.",
                    details={"task_id": tid, "status": existing["status"]},
                )

        conv_id = conversation_id or (existing["request"].get("conversation_id") if existing is not None else None)
        target_url = resolve_frame_ingest_url(frame_url) if conv_id else None

        if existing is None:
            ledger.create_or_get(
                task_id=tid,
                kind=channel,
                idempotency_key=f"{channel}_p0_ingest:{facts['sha256'][:24]}",
                request={"channel": channel, "conversation_id": conversation_id},
                external_meta={"credit_unit": credit_unit},
            )

        out_dir = (state_dir / "outputs" / channel.replace("_", "-")).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        dest = (out_dir / f"{tid}{ext}").resolve()
        if dest.parent != out_dir:
            raise ValueError(f"Output path escaped state directory for task_id={tid!r}")
        if not (dest.is_file() and existing is not None and existing.get("file_sha256") == facts["sha256"]):
            if src != dest:
                shutil.copyfile(src, dest)

        meta_patch: dict[str, Any] = {"credit_unit": credit_unit, "media_facts": facts}
        if observed_credits_delta is not None:
            meta_patch["observed_credits_delta"] = observed_credits_delta
            meta_patch["balance_delta_is_observed_only"] = True

        task = ledger.update(
            tid,
            status="downloaded",
            local_file=dest,
            file_sha256=facts["sha256"],
            meta_patch=meta_patch,
            error=None,
        )
        if conv_id:
            assert target_url is not None
            receipt = FrameClient(base_url=target_url).ingest_media(conv_id, dest)
            task = ledger.update(tid, status="ingested", frame_receipt=receipt)
        return {**task, "replayed": False}


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--profile", default=os.environ.get("FLOW_PROFILE") or DEFAULT_PROFILE)
    common.add_argument("--studiowright-home", help="Override STUDIOWRIGHT_HOME.")
    common.add_argument("--browser-channel", choices=["chromium", "chrome"])
    common.add_argument("--state-dir", help="Override SQLite task ledger directory.")

    parser = argparse.ArgumentParser(description="Minimal P0 CLI for isolated Linux Flow browser verification")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("healthcheck", parents=[common], help="Verify container isolation, 0700 profile, tmpfs, X11")
    sub.add_parser("audit-upstream", help="Print factual upstream StudioWright audit")

    pre = sub.add_parser("preflight", parents=[common], help="Zero-credit runtime/isolation/login-state preflight")
    pre.add_argument("--init-profile-dir", action="store_true")
    pre.add_argument("--require-login", action="store_true", help="Exit 2 (AUTH_REQUIRED) if profile has no login state.")
    pre.add_argument("--check-public-reachability", action="store_true", help="Unauthenticated HTTP status check only.")

    beg = sub.add_parser("begin", parents=[common], help="Verify manual-observation gates & register idempotent P0 quote/submit receipt")
    beg.add_argument("--channel", choices=["flow_video", "flow_music"], required=True)
    beg.add_argument("--prompt", required=True)
    beg.add_argument(
        "--auth-state",
        choices=["unknown", "signed_in", "unauthenticated", "expired"],
        default="unknown",
        help="Manually observed login state on the live page (defaults to unknown -> stops).",
    )
    beg.add_argument(
        "--region-state",
        choices=["unknown", "supported", "blocked"],
        default="unknown",
        help="Manually observed region eligibility on the live page (defaults to unknown -> stops).",
    )
    beg.add_argument(
        "--capability-state",
        choices=["unknown", "available", "unavailable"],
        default="unknown",
        help="Manually observed generation capability on the live page (defaults to unknown -> stops).",
    )
    beg.add_argument("--observed-quote", type=int)
    beg.add_argument("--max-credits", type=int, default=20)
    beg.add_argument("--observed-balance", type=float)
    beg.add_argument("--membership-plan")
    beg.add_argument("--mark-submitted", action="store_true")
    beg.add_argument("--conversation-id")
    beg.add_argument("--task-id")

    rec = sub.add_parser("record-receipt", parents=[common], help="Save external receipt ID to block duplicate spend")
    rec.add_argument("--task-id", required=True)
    rec.add_argument("--external-id", required=True)
    rec.add_argument("--status", choices=["submitted", "timeout_unknown"], default="submitted")
    rec.add_argument("--note")

    ing = sub.add_parser("ingest", parents=[common], help="Verify downloaded MP4/WAV/MP3 and upload to Frame")
    ing.add_argument("--channel", choices=["flow_video", "flow_music"], required=True)
    ing.add_argument("--file", required=True)
    ing.add_argument("--task-id")
    ing.add_argument("--conversation-id")
    ing.add_argument("--frame-url", help="Explicit Frame HTTPS URL (or FRAME_BASE_URL env; refuses silent localhost:4318 fallback).")
    ing.add_argument("--observed-credits-delta", type=float)

    st = sub.add_parser("status", parents=[common], help="List P0 video/music ledger tasks by credit unit")
    st.add_argument("--limit", type=int, default=20)

    gc = sub.add_parser(
        "graceful-close-browser",
        parents=[common],
        help="Send SIGHUP to Chromium main process and wait for NetworkService/StorageService exit",
    )
    gc.add_argument("--timeout", type=float, default=15.0)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "audit-upstream":
            print(json.dumps({"ok": True, "upstream_audit": UPSTREAM_AUDIT}, ensure_ascii=False, indent=2))
            return 0
        state_dir = (
            pathlib.Path(args.state_dir).expanduser().resolve()
            if args.state_dir is not None
            else DEFAULT_STATE_DIR
        )
        if args.command == "graceful-close-browser":
            pdir = resolve_profile_dir(args.profile, args.studiowright_home)
            res = graceful_close_browser(profile_dir=pdir, timeout_s=args.timeout)
            print(json.dumps(res, ensure_ascii=False))
            return 0 if (res["clean_exit"] and not res["forced_kill"]) else 1
        if args.command == "healthcheck":
            rt = inspect_runtime(profile=args.profile, home_override=args.studiowright_home, channel=args.browser_channel)
            # 常驻侧车必须恰好有一个使用该 profile 的浏览器主进程，且若启用了 UDS 入口则必须真实响应 /health。
            main_pids = browser_main_pids(pathlib.Path(rt["profile_dir"]))
            api_sock_raw = (os.environ.get("FLOW_BROWSER_API_SOCKET") or "").strip()
            api_sock_ready = probe_uds_health(pathlib.Path(api_sock_raw), timeout_s=2.0) if api_sock_raw else True
            ok = rt["local_runtime_ready"] and len(main_pids) == 1 and api_sock_ready
            print(
                json.dumps(
                    {
                        "ok": ok,
                        "runtime": rt,
                        "browser_main_pids": main_pids,
                        "api_socket_ready": api_sock_ready,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return 0 if ok else 1
        if args.command == "preflight":
            rt = inspect_runtime(
                profile=args.profile,
                home_override=args.studiowright_home,
                channel=args.browser_channel,
                init_profile_dir=bool(args.init_profile_dir),
            )
            public_checks: dict[str, Any] = {}
            if args.check_public_reachability:
                public_checks = {
                    "note": "Unauthenticated HTTP 200 does NOT prove account eligibility, membership pricing, or billing.",
                    "flow_video": probe_public_homepage(FLOW_VIDEO_URL),
                    "flow_music": probe_public_homepage(FLOW_MUSIC_URL),
                }
            if not rt["security_passed"]:
                raise FlowStopGate("PROFILE_UNSAFE_OR_ROOT", "; ".join(rt["security_violations"]), details=rt)
            if rt["missing_runtime"]:
                raise FlowStopGate("MISSING_BROWSER_RUNTIME", ", ".join(rt["missing_runtime"]), details=rt)
            if args.require_login and not rt["profile_has_browser_state"]:
                raise FlowStopGate(
                    "AUTH_REQUIRED",
                    "Persistent cloud-1 profile has no login state; run `bash scripts/flow_browser_login.sh attach` and sign in over the private SSH tunnel.",
                    details=rt,
                )
            print(
                json.dumps(
                    {
                        "ok": True,
                        "verification_scope": "local_runtime_and_profile_stat_only",
                        "automated_entitlement_check": False,
                        "preflight_note": (
                            "Preflight verifies local non-root isolation, 0700 profile dir stat, tmpfs, and browser binary only; "
                            "it does NOT automatically verify Google login validity, region eligibility, membership tier, or page quotes."
                        ),
                        "credit_units": {"video": VIDEO_CREDIT_UNIT, "music": MUSIC_CREDIT_UNIT},
                        "runtime": rt,
                        "public_reachability": public_checks,
                        "upstream_audit": UPSTREAM_AUDIT,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return 0
        if args.command == "begin":
            res = begin_p0_attempt(
                state_dir=state_dir,
                channel=args.channel,
                prompt=args.prompt,
                auth_state=args.auth_state,
                region_state=args.region_state,
                capability_state=args.capability_state,
                observed_quote=args.observed_quote,
                max_credits=args.max_credits,
                observed_balance=args.observed_balance,
                membership_plan=args.membership_plan,
                mark_submitted=bool(args.mark_submitted),
                conversation_id=args.conversation_id,
                task_id=args.task_id,
            )
            print(json.dumps({"ok": True, "result": res}, ensure_ascii=False, indent=2))
            return 0
        if args.command == "record-receipt":
            res = record_receipt_p0(
                state_dir=state_dir,
                task_id=args.task_id,
                external_id=args.external_id,
                status=args.status,
                note=args.note,
            )
            print(json.dumps({"ok": True, "result": res}, ensure_ascii=False, indent=2))
            return 0
        if args.command == "ingest":
            res = ingest_p0_media(
                state_dir=state_dir,
                channel=args.channel,
                file_path=pathlib.Path(args.file),
                task_id=args.task_id,
                conversation_id=args.conversation_id,
                frame_url=args.frame_url,
                observed_credits_delta=args.observed_credits_delta,
            )
            print(json.dumps({"ok": True, "result": res}, ensure_ascii=False, indent=2))
            return 0
        if args.command == "status":
            ledger = TaskLedger(state_dir / "tasks.db")
            print(
                json.dumps(
                    {
                        "ok": True,
                        "flow_video": ledger.list_tasks("flow_video", limit=args.limit),
                        "flow_music": ledger.list_tasks("flow_music", limit=args.limit),
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return 0
        raise ValueError(f"Unknown command: {args.command}")
    except FlowStopGate as gate:
        print(json.dumps(gate.to_dict(), ensure_ascii=False, indent=2))
        return 2
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
