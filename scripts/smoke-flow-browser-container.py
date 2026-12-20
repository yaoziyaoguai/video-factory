#!/usr/bin/env python3
"""Real Linux Docker lifecycle verification for `docker/flow-browser.Dockerfile` (NO Google login, NO spend).

Runs only against throwaway resources it creates (test profile volume, test VNC volume, internal network,
synthetic cookie service, temporary keyring secret) and removes them at the end:

1. Safe idempotent host secret init (`flow_browser_login.sh init-host`) and Compose refusal when bind file is missing
   (proving `create_host_path: false` never silently creates a same-name host directory).
2. The daemon keeps ONE native Chromium running (normal sandbox, non-root 1002, no CDP), Xvnc listens only
   on a Unix socket (0 TCP listeners), session D-Bus + unlocked gnome-keyring Secret Service.
3. A synthetic service sets a persistent `Max-Age=86400` marker cookie; the first browser sends it back.
4. `scripts/flow_browser_login.sh attach` rotates a one-time VncAuth password usable over the Unix socket;
   dropping the viewer connection leaves the same Chromium PID running; `detach` invalidates the old password
   with 0 TCP listeners; a subsequent `attach` re-connects to the same live Chromium window/PID.
5. `docker stop` lets Chromium exit gracefully; a NEW container on the same volume still sends the marker,
   and the marker cookie is stored Secret-Service-encrypted (`v11`, never basic `v10`).
6. A second container on the same profile volume is rejected by the single-owner flock.
"""

from __future__ import annotations

import argparse
from collections.abc import Mapping
import hashlib
import json
import os
import pathlib
import re
import secrets
import shutil
import socket
import stat
import struct
import subprocess
import tempfile
import time
import uuid

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
PROFILE_DIR = "/var/lib/frame-flow/profiles/cloud-1"
DEFAULT_BROWSER_MEMORY = "1792m"


def resolve_default_browser_memory(env: Mapping[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    override = source.get("FLOW_BROWSER_MEM_LIMIT", "").strip()
    return override or DEFAULT_BROWSER_MEMORY


def _openssl_des_ecb(key8: bytes, data: bytes) -> bytes:
    """Encrypt 8-byte-aligned block(s) with single DES-ECB via system OpenSSL (no custom cipher code)."""
    ver = subprocess.run(["openssl", "version"], capture_output=True, text=True, check=True).stdout.strip()
    provider_args = ["-provider", "legacy", "-provider", "default"] if ver.startswith("OpenSSL 3.") else []
    proc = subprocess.run(
        ["openssl", "enc", "-des-ecb", *provider_args, "-nopad", "-K", key8.hex()],
        input=data,
        capture_output=True,
        check=True,
    )
    return proc.stdout


assert _openssl_des_ecb(bytes.fromhex("133457799BBCDFF1"), bytes.fromhex("0123456789ABCDEF")) == bytes.fromhex("85E813540F0AB405")


def vnc_auth_response(password: str, challenge: bytes) -> bytes:
    """Compute standard RFB 3.8 VncAuth 16-byte response using system OpenSSL."""
    key = bytes(int(f"{b:08b}"[::-1], 2) for b in password.encode("latin-1")[:8].ljust(8, b"\0"))
    return _openssl_des_ecb(key, challenge)


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError(f"RFB peer closed after {len(buf)}/{n} bytes")
        buf += chunk
    return buf


def rfb_vnc_auth(sock: socket.socket, password: str) -> dict:
    """RFB 3.8 handshake + VncAuth; on success sends ClientInit(shared) and reads ServerInit."""
    banner = _recv_exact(sock, 12)
    if not banner.startswith(b"RFB "):
        raise ConnectionError(f"Not an RFB server: {banner!r}")
    sock.sendall(b"RFB 003.008\n")
    count = _recv_exact(sock, 1)[0]
    if count == 0:
        reason_len = struct.unpack(">I", _recv_exact(sock, 4))[0]
        raise ConnectionError(_recv_exact(sock, reason_len).decode(errors="replace"))
    types = list(_recv_exact(sock, count))
    if 2 not in types:
        raise ConnectionError(f"VncAuth not offered: {types}")
    sock.sendall(b"\x02")
    challenge = _recv_exact(sock, 16)
    sock.sendall(vnc_auth_response(password, challenge))
    result = struct.unpack(">I", _recv_exact(sock, 4))[0]
    evidence = {"banner": banner.decode().strip(), "security_types": types, "auth_ok": result == 0}
    if result != 0:
        reason_len = struct.unpack(">I", _recv_exact(sock, 4))[0]
        evidence["reason"] = _recv_exact(sock, reason_len).decode(errors="replace")
        return evidence
    sock.sendall(b"\x01")
    width, height = struct.unpack(">HH", _recv_exact(sock, 4))
    _recv_exact(sock, 16)
    name_len = struct.unpack(">I", _recv_exact(sock, 4))[0]
    evidence.update({"framebuffer": f"{width}x{height}", "desktop_name": _recv_exact(sock, name_len).decode(errors="replace")})
    return evidence


def connect_rfb(target: str) -> socket.socket:
    if target.startswith("unix:"):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(15)
        sock.connect(target[len("unix:"):])
        return sock
    host, port = target.rsplit(":", 1)
    return socket.create_connection((host, int(port)), timeout=15)


# --- Docker helpers --------------------------------------------------------------------------------------


def run(
    cmd: list[str], *, check: bool = True, input_text: str | None = None, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, input=input_text, env=env)
    if check and proc.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)} -> {proc.returncode}\n{proc.stdout}\n{proc.stderr}")
    return proc


def wait_for(predicate, timeout_s: float, what: str, interval: float = 1.0):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    raise TimeoutError(f"Timed out after {timeout_s}s waiting for {what}")


def health(name: str) -> str:
    return run(["docker", "inspect", "-f", "{{.State.Health.Status}}", name]).stdout.strip()


INSPECT_PROCS = r"""
import json, os, pathlib, sys
sys.path.insert(0, "/opt/frame-flow/scripts")
import flow_browser_p0 as p0
procs = []
for entry in pathlib.Path("/proc").iterdir():
    if not entry.name.isdigit():
        continue
    try:
        args = raw.replace(b"\0", b" ").decode(errors="replace").split() if (raw := (entry / "cmdline").read_bytes()) else []
        status = dict(line.split(":\t", 1) for line in (entry / "status").read_text().splitlines() if ":\t" in line)
    except OSError:
        continue
    if not args:
        continue
    procs.append({"pid": int(entry.name), "exe": os.path.basename(args[0]), "args": args,
                  "uid": status["Uid"].split()[0], "seccomp": status.get("Seccomp", "").strip(),
                  "nspid": status.get("NSpid", "").split()})
listeners = []
for proto in ("tcp", "tcp6"):
    for line in pathlib.Path(f"/proc/net/{proto}").read_text().splitlines()[1:]:
        cols = line.split()
        # 0B00007F 是 Docker 自定义网络注入的内置 DNS 127.0.0.11，其余所有监听必须为 0。
        if cols[3] == "0A" and not cols[1].upper().startswith("0B00007F:"):
            listeners.append({"proto": proto, "local": cols[1]})
chrome = [p for p in procs if any(a.startswith("--user-data-dir=") for a in p["args"])]
renderers = [p for p in chrome if "--type=renderer" in p["args"]]
dl_link = pathlib.Path("/var/lib/frame-flow/home/Downloads")
print(json.dumps({
    "browser_main_pids": p0.browser_main_pids(pathlib.Path(sys.argv[1])),
    "xvnc_pids": [p["pid"] for p in procs if p["exe"] == "Xvnc"],
    "all_uids": sorted({p["uid"] for p in procs}),
    "no_sandbox_flag": any("--no-sandbox" in p["args"] for p in chrome),
    "cdp_flag": any(a.startswith("--remote-debugging") for p in chrome for a in p["args"]),
    "password_store_flags": sorted({a for p in chrome for a in p["args"] if a.startswith("--password-store")}),
    "zygote_count": sum(1 for p in chrome if "--type=zygote" in p["args"]),
    "renderer_count": len(renderers),
    "renderers_seccomp_filter": all(p["seccomp"] == "2" for p in renderers) and bool(renderers),
    "renderers_in_child_pid_namespace": all(len(p["nspid"]) >= 2 for p in renderers) and bool(renderers),
    "downloads_symlink_target": os.readlink(dl_link) if dl_link.is_symlink() else None,
    "tcp_listeners": listeners,
}))
"""

READ_COOKIE_STORE = r"""
import json, pathlib, shutil, sqlite3, sys, tempfile
marker = sys.argv[1].encode()
profile = pathlib.Path("/var/lib/frame-flow/profiles/cloud-1")
src = profile / "Default" / "Cookies"
tmp_dir = pathlib.Path(tempfile.mkdtemp())
tmp = tmp_dir / "Cookies"
shutil.copyfile(src, tmp)
for suffix in ("-wal", "-shm", "-journal"):
    companion = pathlib.Path(f"{src}{suffix}")
    if companion.is_file():
        shutil.copyfile(companion, pathlib.Path(f"{tmp}{suffix}"))
conn = sqlite3.connect(str(tmp))
rows = conn.execute(
    "SELECT host_key, name, value, encrypted_value, is_persistent, has_expires, expires_utc "
    "FROM cookies WHERE name IN ('flowmarker', 'flowmarker_fast', 'flowsession', 'flowsession_fast') ORDER BY name"
).fetchall()
prefs_path = profile / "Default" / "Preferences"
exit_type = None
session_restore_pref = None
if prefs_path.is_file():
    prefs_obj = json.loads(prefs_path.read_text(encoding="utf-8"))
    if isinstance(prefs_obj, dict):
        prof_obj = prefs_obj.get("profile")
        if isinstance(prof_obj, dict) and isinstance(prof_obj.get("exit_type"), str):
            exit_type = prof_obj["exit_type"]
        sess_obj = prefs_obj.get("session")
        if isinstance(sess_obj, dict) and "restore_on_startup" in sess_obj:
            session_restore_pref = sess_obj["restore_on_startup"]
sessions_dir = profile / "Default" / "Sessions"
session_files = sorted(
    p.name for p in sessions_dir.glob("Session_*")
    if p.is_file() and p.stat().st_size > 0
) if sessions_dir.is_dir() else []
cookie_bytes = src.read_bytes()
wal_src = pathlib.Path(f"{src}-wal")
if wal_src.is_file():
    cookie_bytes += wal_src.read_bytes()
keyring_dir = pathlib.Path("/var/lib/frame-flow/home/.local/share/keyrings")
keyrings = sorted(p.name for p in keyring_dir.iterdir()) if keyring_dir.is_dir() else []
print(json.dumps({
    "exit_type": exit_type,
    "session_restore_pref": session_restore_pref,
    "session_files": session_files,
    "has_nonempty_session_files": bool(session_files),
    "rows": [{"host_key": r[0], "name": r[1], "plaintext_value_empty": r[2] == "",
              "encrypted_prefix": bytes(r[3][:3]).decode(errors="replace"),
              "is_persistent": r[4], "has_expires": r[5], "expires_utc": r[6]} for r in rows],
    "marker_plaintext_in_cookie_db": marker in cookie_bytes,
    "keyring_files": keyrings,
    "login_keyring_bytes": (keyring_dir / "login.keyring").stat().st_size if (keyring_dir / "login.keyring").is_file() else 0,
    "marker_plaintext_in_keyring": any(marker in p.read_bytes() for p in keyring_dir.iterdir()) if keyring_dir.is_dir() else False,
}))
"""

COOKIE_SERVICE = r"""
import http.server, json, sys, threading, time
MARK = sys.argv[1]
FAST_MARK = f"{MARK}_fast"
SESS_MARK = f"{MARK}_sess"
FAST_SESS_MARK = f"{MARK}_fast_sess"
ISSUED_LOCK = threading.Lock()
LOG_LOCK = threading.Lock()
ISSUED_PATHS = set()

ONE_SHOT_ROUTES = {
    "/set": (
        "/landing",
        [
            f"flowmarker={MARK}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax",
            f"flowsession={SESS_MARK}; Path=/; HttpOnly; SameSite=Lax",
        ],
    ),
    "/set-fast": (
        "/landing-fast",
        [
            f"flowmarker_fast={FAST_MARK}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax",
            f"flowsession_fast={FAST_SESS_MARK}; Path=/; HttpOnly; SameSite=Lax",
        ],
    ),
    "/set-persistent": (
        "/landing-persistent",
        [
            f"flowmarker={MARK}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax",
        ],
    ),
    "/set-session": (
        "/landing-session",
        [
            f"flowsession={SESS_MARK}; Path=/; HttpOnly; SameSite=Lax",
        ],
    ),
}

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        cookie = self.headers.get("Cookie") or ""
        parts = {part.strip() for part in cookie.split(";") if part.strip()}
        received = f"flowmarker={MARK}" in parts
        fast_received = f"flowmarker_fast={FAST_MARK}" in parts
        session_received = f"flowsession={SESS_MARK}" in parts
        fast_session_received = f"flowsession_fast={FAST_SESS_MARK}" in parts
        set_cookie_sent = False
        cookies_to_send = []
        redirect_to = None
        if self.path in ONE_SHOT_ROUTES:
            redirect_to, candidate_cookies = ONE_SHOT_ROUTES[self.path]
            with ISSUED_LOCK:
                if self.path not in ISSUED_PATHS:
                    ISSUED_PATHS.add(self.path)
                    cookies_to_send = list(candidate_cookies)
                    set_cookie_sent = True
        log_line = json.dumps({
            "t": round(time.time(), 3),
            "path": self.path,
            "marker_received": received,
            "fast_marker_received": fast_received,
            "session_received": session_received,
            "fast_session_received": fast_session_received,
            "set_cookie_sent": set_cookie_sent,
        }) + "\n"
        with LOG_LOCK:
            sys.stdout.write(log_line)
            sys.stdout.flush()
        if redirect_to is not None:
            self.send_response(302)
            for hdr in cookies_to_send:
                self.send_header("Set-Cookie", hdr)
            self.send_header("Location", redirect_to)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = (
            f"<title>{self.path} marker={'yes' if received else 'no'} "
            f"fast={'yes' if fast_received else 'no'} "
            f"sess={'yes' if session_received else 'no'} "
            f"fast_sess={'yes' if fast_session_received else 'no'}</title>"
        ).encode()
        self.send_response(200)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
"""

# 零 CDP AT-SPI2 标签计数脚本：仅统计 Chrome 浏览器外框的 page tab，绝不进入 document web。
COUNT_ATSPI_TABS = r"""
import json, pyatspi

def find_chromium_frames():
    desktop = pyatspi.Registry.getDesktop(0)
    frames = []
    for i in range(desktop.childCount):
        try:
            app = desktop.getChildAtIndex(i)
        except Exception:
            continue
        if app is None:
            continue
        app_name = (app.name or "").lower()
        if "chrom" not in app_name and "google chrome" not in app_name:
            continue
        for j in range(app.childCount):
            try:
                win = app.getChildAtIndex(j)
            except Exception:
                continue
            if win is not None:
                frames.append(win)
    return frames

def collect_tabs(acc, depth, tabs):
    if acc is None or depth > 16:
        return
    try:
        role = acc.getRoleName()
    except Exception:
        return
    if role == "document web":
        return
    if role == "page tab":
        try:
            title = (acc.name or "").strip()
        except Exception:
            title = ""
        tabs.append(title)
        return
    try:
        count = min(acc.childCount, 250)
    except Exception:
        count = 0
    for i in range(count):
        try:
            child = acc.getChildAtIndex(i)
        except Exception:
            continue
        collect_tabs(child, depth + 1, tabs)

frames = find_chromium_frames()
tabs = []
for win in frames:
    collect_tabs(win, 0, tabs)
print(json.dumps({"window_count": len(frames), "tab_count": len(tabs), "tab_titles": tabs}, ensure_ascii=False))
"""

INSPECT_SIGNIN_POLICY_FILE = r"""
import json, os, pathlib, stat
p = pathlib.Path("/etc/chromium/policies/managed/frame-flow.json")
st = p.stat()
data = json.loads(p.read_text(encoding="utf-8"))
print(json.dumps({
    "exists": p.is_file(),
    "uid": st.st_uid,
    "gid": st.st_gid,
    "mode": stat.S_IMODE(st.st_mode),
    "mode_oct": oct(stat.S_IMODE(st.st_mode)),
    "writable_by_1002": os.access(p, os.W_OK),
    "policy": data,
    "browser_signin_is_int": "BrowserSignin" in data and type(data["BrowserSignin"]) is int,
}))
"""

# 通过地址栏（零 CDP、禁止命令行传 chrome:// URL）打开 chrome://signin-internals 并用 AT-SPI2 核验 DICE 关闭状态。
INSPECT_SIGNIN_INTERNALS = r"""
import json, os, subprocess, sys, time
sys.path.insert(0, "/opt/frame-flow")
from scripts.flow_browser_ui import _ATSPI_HELPER_SCRIPT

env = dict(os.environ)
env["DISPLAY"] = ":99"
env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=/run/flow-browser/bus"

def run_atspi(*args):
    proc = subprocess.run(
        ["/usr/bin/python3", "-", *args],
        input=_ATSPI_HELPER_SCRIPT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=20,
        check=False,
    )
    raw = proc.stdout.strip()
    if not raw:
        raise RuntimeError(f"Empty AT-SPI2 output for {args}: rc={proc.returncode} stderr={proc.stderr}")
    return json.loads(raw.splitlines()[-1])

def parse_kv(texts):
    labels = ("Account Consistency", "Account Reconcilor State", "Gaia cookies state")
    found = {}
    for label in labels:
        low_label = label.lower()
        for i, item in enumerate(texts):
            norm = item.strip()
            low = norm.lower()
            if low in (low_label, f"{low_label}:", f"{low_label}："):
                if i + 1 < len(texts):
                    found[label] = texts[i + 1].strip()
                    break
            elif low.startswith(f"{low_label}:") or low.startswith(f"{low_label}："):
                found[label] = norm[len(label) + 1:].strip()
                break
    return found

focus_res = run_atspi("focus_address")
if not focus_res.get("ok"):
    raise RuntimeError(f"focus_address failed: {focus_res}")
bbox = focus_res["bbox"]
if not (isinstance(bbox, list) and len(bbox) == 4 and int(bbox[2]) > 0 and int(bbox[3]) > 0):
    raise RuntimeError(f"Invalid address bar bbox: {focus_res}")
cx = int(bbox[0]) + int(bbox[2]) // 2
cy = int(bbox[1]) + int(bbox[3]) // 2

subprocess.run(
    ["xdotool", "mousemove", "--sync", str(cx), str(cy), "click", "1"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    env=env,
    timeout=5,
    check=True,
)
time.sleep(0.15)
subprocess.run(
    ["xclip", "-selection", "clipboard"],
    input=b"chrome://signin-internals",
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    env=env,
    timeout=5,
    check=True,
)
subprocess.run(
    ["xdotool", "key", "--clearmodifiers", "ctrl+a", "BackSpace", "ctrl+v"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    env=env,
    timeout=5,
    check=True,
)
time.sleep(0.15)
subprocess.run(
    ["xdotool", "key", "--clearmodifiers", "Return"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    env=env,
    timeout=5,
    check=True,
)

deadline = time.monotonic() + 20.0
last_snap = None
last_kv = {}
while time.monotonic() < deadline:
    time.sleep(0.5)
    snap = run_atspi("snapshot")
    last_snap = snap
    addr = str(snap.get("address_url") or "")
    texts = [str(t) for t in snap.get("texts", []) if isinstance(t, str)]
    if snap.get("ok") and "signin-internals" in addr.lower() and any("account consistency" in t.lower() for t in texts):
        kv = parse_kv(texts)
        last_kv = kv
        if len(kv) == 3:
            print(json.dumps({
                "address_url": addr,
                "values": kv,
            }, ensure_ascii=False))
            raise SystemExit(0)
raise RuntimeError(
    f"Timed out waiting for chrome://signin-internals; last_kv={last_kv}, "
    f"last_url={None if not last_snap else last_snap.get('address_url')}, "
    f"sample_texts={[] if not last_snap else last_snap.get('texts', [])[:30]}"
)
"""


REDACT_WORDS = ("password", "secret", "token", "cookie", "flowmarker", "flowsession", "authorization")


def collect_failure_diagnostics(container_names: list[str]) -> dict:
    """Capture secret-free state, last health JSON, entrypoint errors, processes, and Secret Service alias before cleanup."""
    report: dict = {}
    for cname in container_names:
        insp = run(
            ["docker", "inspect", "-f", "{{json .State}}", cname],
            check=False,
        )
        if insp.returncode != 0 or not insp.stdout.strip():
            continue
        state_obj = json.loads(insp.stdout)
        logs_proc = run(["docker", "logs", "--tail", "40", cname], check=False)
        raw_lines = (logs_proc.stdout + "\n" + logs_proc.stderr).splitlines()
        safe_lines = [
            ln for ln in raw_lines
            if ln.strip() and not any(w in ln.lower() for w in REDACT_WORDS)
        ][-12:]
        live_probe = {}
        if state_obj.get("Running"):
            pr = run(
                [
                    "docker", "exec", cname, "python3", "-c",
                    "import json, os, pathlib, subprocess\n"
                    "procs = []\n"
                    "for p in pathlib.Path('/proc').iterdir():\n"
                    "    if p.name.isdigit():\n"
                    "        try:\n"
                    "            toks = (p / 'cmdline').read_bytes().replace(b'\\0', b' ').decode(errors='replace').split()\n"
                    "            if toks: procs.append({'pid': int(p.name), 'exe': os.path.basename(toks[0])})\n"
                    "        except OSError: pass\n"
                    "env = {**os.environ, 'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/run/flow-browser/bus'}\n"
                    "alias = subprocess.run(['dbus-send', '--session', '--print-reply=literal', '--dest=org.freedesktop.secrets', "
                    "'/org/freedesktop/secrets', 'org.freedesktop.Secret.Service.ReadAlias', 'string:default'], "
                    "capture_output=True, text=True, env=env)\n"
                    "coll = alias.stdout.strip()\n"
                    "locked = None\n"
                    "if alias.returncode == 0 and coll.startswith('/org/freedesktop/secrets/collection/'):\n"
                    "    lk = subprocess.run(['dbus-send', '--session', '--print-reply=literal', '--dest=org.freedesktop.secrets', "
                    "coll, 'org.freedesktop.DBus.Properties.Get', 'string:org.freedesktop.Secret.Collection', 'string:Locked'], "
                    "capture_output=True, text=True, env=env)\n"
                    "    locked = lk.stdout.strip()\n"
                    "print(json.dumps({'procs': procs, 'secret_alias_rc': alias.returncode, 'secret_collection': coll, 'locked': locked}))\n",
                ],
                check=False,
            )
            if pr.returncode == 0 and pr.stdout.strip():
                live_probe = json.loads(pr.stdout)
        report[cname] = {
            "status": state_obj.get("Status"),
            "exit_code": state_obj.get("ExitCode"),
            "last_health": state_obj.get("Health"),
            "tail_safe_logs": safe_lines,
            "live_probe": live_probe,
        }
    return report


def service_hits(svc: str) -> list[dict]:
    out = run(["docker", "logs", svc]).stdout
    return [json.loads(line) for line in out.splitlines() if line.startswith("{")]


def inspect_tabs(container: str) -> dict:
    proc = run([
        "docker", "exec",
        "-e", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/flow-browser/bus",
        "-e", "DISPLAY=:99",
        container,
        "/usr/bin/python3", "-c", COUNT_ATSPI_TABS,
    ])
    return json.loads(proc.stdout.strip().splitlines()[-1])


def wait_tabs(
    container: str,
    *,
    expected_count: int | None = None,
    min_count: int = 1,
    timeout_s: float = 20.0,
    interval: float = 0.5,
    what: str = "browser tabs",
) -> dict:
    def _probe() -> dict | None:
        tabs = inspect_tabs(container)
        count = tabs["tab_count"]
        if expected_count is not None:
            return tabs if count == expected_count else None
        return tabs if count >= min_count else None

    return wait_for(_probe, timeout_s, what, interval)


def main_run(args: argparse.Namespace) -> int:
    if os.geteuid() != 0:
        raise SystemExit("run as root on the docker host (needed to initialize uid 1002 keyring secret)")
    suffix = uuid.uuid4().hex[:8]
    names = {
        k: f"vf_flow_smoke_{k}_{suffix}"
        for k in (
            "vol", "vnc", "api", "net", "svc", "a", "b", "c", "d", "reader", "missing",
            "legacy_vol", "legacy_vnc", "legacy_api", "legacy_svc", "legacy_1", "legacy_2", "legacy_3", "legacy_reader",
        )
    }
    marker = secrets.token_hex(16)
    legacy_marker = secrets.token_hex(16)
    secret_dir = pathlib.Path(tempfile.mkdtemp(prefix="vf-flow-smoke-secret-"))
    legacy_ep_dir = pathlib.Path(tempfile.mkdtemp(prefix=f"vf-flow-smoke-legacy-ep-{suffix}-"))
    os.chmod(legacy_ep_dir, 0o755)
    secret_file = secret_dir / "keyring.secret"
    missing_secret = secret_dir / "missing.secret"
    dir_trap = secret_dir / "accidental-dir.secret"
    dir_trap.mkdir(mode=0o700)

    seccomp = str(pathlib.Path(args.seccomp).resolve())
    login_sh = str(REPO_ROOT / "scripts" / "flow_browser_login.sh")
    compose_yml = str(REPO_ROOT / "docker" / "flow-browser.compose.yml")
    evidence: dict = {
        "scope": "real_linux_docker_lifecycle_NOT_google_login",
        "image": args.image,
        "source_rev": args.source_rev,
    }

    def daemon_cmd(
        name: str,
        start_url: str | None = None,
        *,
        detach: bool = True,
        vol_name: str | None = None,
        vnc_name: str | None = None,
        api_name: str | None = None,
        extra_mounts: list[str] | None = None,
    ) -> list[str]:
        cmd = [
            "docker", "run", *(["-d"] if detach else []), "--name", name,
            "--init", "--user", "1002:1002", "--read-only", "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true", "--security-opt", f"seccomp={seccomp}",
            "--ipc=private", "--shm-size=512m", f"--memory={args.browser_memory}", f"--cpus={args.browser_cpus}",
            "--pids-limit=512", "--stop-timeout", "25",
            "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
            "--tmpfs", "/run/flow-browser:rw,nosuid,nodev,size=64m,mode=0700,uid=1002,gid=1002",
            "--mount", f"type=volume,src={vol_name or names['vol']},dst=/var/lib/frame-flow",
            "--mount", f"type=volume,src={vnc_name or names['vnc']},dst=/run/flow-vnc",
            "--mount", f"type=volume,src={api_name or names['api']},dst=/run/frame-flow-api",
            "--mount", f"type=bind,src={secret_file},dst=/run/secrets/flow-keyring,readonly",
        ]
        for mount_spec in extra_mounts or []:
            cmd.extend(["--mount", mount_spec])
        cmd.extend(["--network", names["net"]])
        if start_url is not None:
            cmd.extend(["-e", f"FLOW_BROWSER_START_URLS={start_url}"])
        cmd.extend([args.image, "daemon"])
        return cmd

    def inspect_procs(name: str) -> dict:
        return json.loads(run(["docker", "exec", name, "python3", "-c", INSPECT_PROCS, PROFILE_DIR]).stdout)

    def wait_hit(
        svc: str,
        *,
        since_idx: int,
        predicate,
        what: str,
        timeout_s: float = 120.0,
        interval: float = 0.5,
    ) -> dict:
        return wait_for(
            lambda: next((h for h in service_hits(svc)[since_idx:] if predicate(h)), None),
            timeout_s,
            what,
            interval,
        )

    def assert_graceful_stop(container: str, *, max_stop_s: float | None = None) -> dict:
        t0 = time.monotonic()
        run(["docker", "stop", "-t", "25", container])
        stop_s = round(time.monotonic() - t0, 2)
        logs = run(["docker", "logs", container]).stdout
        exit_code = run(["docker", "inspect", "-f", "{{.State.ExitCode}}", container]).stdout.strip()
        assert "chromium exited gracefully via SIGHUP" in logs and "FORCED_KILL" not in logs and exit_code == "0", logs[-2000:]
        if max_stop_s is not None:
            assert stop_s <= max_stop_s, f"Expected fast SIGHUP stop (<={max_stop_s}s), took {stop_s}s"
        graceful_line = next(line for line in logs.splitlines() if "chromium exited gracefully" in line)
        return {"docker_stop_seconds": stop_s, "exit_code": int(exit_code), "log": graceful_line}

    def read_cookie_store(reader_name: str, vol_name: str, target_marker: str) -> dict:
        return json.loads(run([
            "docker", "run", "--rm", "--name", reader_name, "--user", "1002:1002", "--read-only",
            "--network", "none", "--cap-drop=ALL", "--tmpfs", "/tmp:rw,size=16m,mode=1777",
            "--mount", f"type=volume,src={vol_name},dst=/var/lib/frame-flow,readonly",
            "--entrypoint", "python3", args.image, "-c", READ_COOKIE_STORE, target_marker,
        ]).stdout)

    def login(action: str, container: str) -> str:
        env = {**os.environ, "FLOW_BROWSER_CONTAINER": container}
        return run(["bash", login_sh, action], env=env).stdout

    try:
        # 0) 验证宿主机密钥安全幂等初始化，以及缺失绑定文件时 Compose 绝不静默创建同名目录
        compose_env = {
            **os.environ,
            "FLOW_BROWSER_IMAGE": args.image,
            "FLOW_BROWSER_CONTAINER": names["missing"],
            "FLOW_PROFILE_VOLUME": f"{names['missing']}_prof",
            "FLOW_VNC_VOLUME": f"{names['missing']}_vnc",
            "FLOW_BROWSER_API_VOLUME": f"{names['missing']}_api",
            "FLOW_KEYRING_SECRET_FILE": str(missing_secret),
            "FLOW_SECCOMP_PROFILE": seccomp,
            "FLOW_BROWSER_MEM_LIMIT": args.browser_memory,
        }
        missing_up = run(
            ["docker", "compose", "-p", names["missing"], "-f", compose_yml, "up", "-d"],
            check=False,
            env=compose_env,
        )
        run(["docker", "compose", "-p", names["missing"], "-f", compose_yml, "down", "-v"], check=False, env=compose_env)
        assert missing_up.returncode != 0, "Compose unexpectedly succeeded when keyring secret file was missing"
        assert not missing_secret.exists(), f"Compose created unexpected host path for missing secret: {missing_secret}"

        dir_init = run(
            ["bash", login_sh, "init-host"],
            check=False,
            env={**os.environ, "FLOW_KEYRING_SECRET_FILE": str(dir_trap)},
        )
        assert dir_init.returncode == 2 and dir_trap.is_dir(), dir_init.stderr

        init1 = run(["bash", login_sh, "init-host"], env={**os.environ, "FLOW_KEYRING_SECRET_FILE": str(secret_file)})
        st1 = secret_file.stat()
        digest1 = hashlib.sha256(secret_file.read_bytes()).hexdigest()
        assert "keyring_secret_status=initialized" in init1.stdout
        assert st1.st_uid == 1002 and st1.st_gid == 1002 and stat.S_IMODE(st1.st_mode) == 0o400

        init2 = run(["bash", login_sh, "init-host"], env={**os.environ, "FLOW_KEYRING_SECRET_FILE": str(secret_file)})
        st2 = secret_file.stat()
        digest2 = hashlib.sha256(secret_file.read_bytes()).hexdigest()
        assert "keyring_secret_status=preserved" in init2.stdout
        assert st1.st_ino == st2.st_ino and digest1 == digest2, "Idempotent init-host must never overwrite existing secret"
        evidence["host_secret_init"] = {
            "compose_missing_bind_rejected": True,
            "missing_path_still_absent": not missing_secret.exists(),
            "directory_collision_rejected_rc": dir_init.returncode,
            "first_init": "initialized",
            "second_init": "preserved",
            "same_inode_and_digest": True,
            "uid_gid_mode": [st2.st_uid, st2.st_gid, oct(stat.S_IMODE(st2.st_mode))],
        }

        run(["docker", "network", "create", "--internal", names["net"]])
        run(["docker", "volume", "create", names["vol"]])
        run(["docker", "volume", "create", names["vnc"]])
        run(["docker", "volume", "create", names["api"]])
        run(["docker", "run", "-d", "--name", names["svc"], "--network", names["net"], "--network-alias", "flow-cookie-svc",
             "--user", "1002:1002", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
             "--memory=128m", f"--cpus={args.service_cpus}", "--entrypoint", "python3", args.image, "-c", COOKIE_SERVICE, marker])

        # 1) Container A：常驻 Chromium 打开 /set，合成服务一次性下发持久+会话双 Cookie 并 302 跳转 /landing
        run(daemon_cmd(names["a"], "http://flow-cookie-svc:8080/set"))
        wait_for(lambda: health(names["a"]) == "healthy", 150, "container A healthy", 2.0)
        set_hit = wait_hit(names["svc"], since_idx=0, predicate=lambda h: h["path"] == "/set", what="/set")
        assert set_hit["set_cookie_sent"] is True, set_hit
        landing_a = wait_hit(names["svc"], since_idx=0, predicate=lambda h: h["path"] == "/landing", what="/landing")
        assert landing_a["marker_received"] is True and landing_a["session_received"] is True and landing_a["set_cookie_sent"] is False, landing_a
        logs_a = run(["docker", "logs", names["a"]]).stdout
        assert "secret service ready collection=/org/freedesktop/secrets/collection/" in logs_a, logs_a
        assert "mode=initial-explicit-urls launch_count=0" in logs_a, logs_a
        # 同一浏览器再访问 /check-a（Chromium 原生单实例转发 URL，不用 CDP）
        run(["docker", "exec", names["a"], "chromium", f"--user-data-dir={PROFILE_DIR}", "http://flow-cookie-svc:8080/check-a"])
        check_a = wait_hit(names["svc"], since_idx=0, predicate=lambda h: h["path"] == "/check-a", what="/check-a")
        assert check_a["marker_received"] is True and check_a["session_received"] is True and check_a["set_cookie_sent"] is False, check_a
        procs_a = inspect_procs(names["a"])
        assert len(procs_a["browser_main_pids"]) == 1, procs_a
        assert procs_a["all_uids"] == ["1002"], procs_a
        assert procs_a["no_sandbox_flag"] is False and procs_a["cdp_flag"] is False, procs_a
        assert procs_a["password_store_flags"] == ["--password-store=gnome-libsecret"], procs_a
        assert procs_a["zygote_count"] >= 1 and procs_a["renderers_seccomp_filter"] and procs_a["renderers_in_child_pid_namespace"], procs_a
        assert procs_a["downloads_symlink_target"] == "/var/lib/frame-flow/downloads", procs_a
        assert procs_a["tcp_listeners"] == [], procs_a
        chrome_pid = procs_a["browser_main_pids"][0]
        xvnc_pid = procs_a["xvnc_pids"]
        evidence["first_browser"] = {"set_hit": set_hit, "landing_hit": landing_a, "check_hit": check_a, "procs": procs_a, "health": health(names["a"])}

        # 2) 接入：一次性口令只在 Unix socket 上可用；视图断开后同一 Chromium 继续运行
        attach_out = login("attach", names["a"])
        password = re.search(r"one-time VNC password[^:]*: (\S+)", attach_out).group(1)
        sock_path = re.search(r"remote VNC socket: (\S+)", attach_out).group(1)
        assert pathlib.Path(sock_path).is_socket(), sock_path
        with connect_rfb(f"unix:{sock_path}") as sock:
            ok = rfb_vnc_auth(sock, password)
            assert ok["auth_ok"] and ok["desktop_name"] == "frame-flow-browser", ok
            during = inspect_procs(names["a"])
        # 不发 RFB 关闭消息，直接断开 socket
        time.sleep(2)
        with connect_rfb(f"unix:{sock_path}") as sock:
            wrong = rfb_vnc_auth(sock, "wrongpw0")
        assert wrong["auth_ok"] is False, wrong
        after_drop = inspect_procs(names["a"])
        assert after_drop["browser_main_pids"] == [chrome_pid] and after_drop["xvnc_pids"] == xvnc_pid, after_drop
        evidence["attach_local"] = {
            "auth": ok,
            "wrong_password": wrong,
            "tcp_listeners_while_attached": during["tcp_listeners"],
            "health_while_attached": health(names["a"]),
            "same_chrome_pid_after_viewer_drop": True,
            "socket_host_path_pattern": re.sub(re.escape(names["vnc"]), "<test-vnc-volume>", sock_path),
        }

        if args.checkpoint_dir:
            cp = pathlib.Path(args.checkpoint_dir)
            cp.mkdir(parents=True, exist_ok=True)
            os.chmod(cp, 0o700)
            (cp / "ready.json").write_text(
                json.dumps({"container": names["a"], "chrome_pid": chrome_pid, "xvnc_pids": xvnc_pid, "login_sh": login_sh}),
                encoding="utf-8",
            )
            wait_for(lambda: (cp / "continue").exists(), args.checkpoint_timeout, "remote checkpoint", 2.0)
            remote_after = inspect_procs(names["a"])
            assert remote_after["browser_main_pids"] == [chrome_pid] and remote_after["xvnc_pids"] == xvnc_pid, remote_after
            evidence["after_remote_checkpoint"] = {"same_chrome_pid": True, "chrome_pid": chrome_pid, "health": health(names["a"])}

        # 3) 断开共享后重新接入（re-attach）：旧口令失效、0 TCP 监听，再次 attach 用新口令直达同一 Chromium PID
        detach_out = login("detach", names["a"])
        with connect_rfb(f"unix:{sock_path}") as sock:
            stale = rfb_vnc_auth(sock, password)
        assert stale["auth_ok"] is False, stale
        post_detach = inspect_procs(names["a"])
        assert post_detach["tcp_listeners"] == [] and post_detach["browser_main_pids"] == [chrome_pid], post_detach

        reattach_out = login("attach", names["a"])
        password2 = re.search(r"one-time VNC password[^:]*: (\S+)", reattach_out).group(1)
        assert password2 != password
        with connect_rfb(f"unix:{sock_path}") as sock:
            reauth = rfb_vnc_auth(sock, password2)
            assert reauth["auth_ok"] and reauth["desktop_name"] == "frame-flow-browser", reauth
        login("detach", names["a"])
        after_reattach = inspect_procs(names["a"])
        assert after_reattach["browser_main_pids"] == [chrome_pid] and after_reattach["tcp_listeners"] == [], after_reattach
        evidence["detach_and_reattach"] = {
            "detach_output": detach_out.strip(),
            "old_password_rejected": not stale["auth_ok"],
            "reattach_auth_ok": reauth["auth_ok"],
            "same_chrome_pid_throughout": chrome_pid,
            "tcp_listeners_after_detach": after_reattach["tcp_listeners"],
            "health": health(names["a"]),
        }

        # 4) 快速正常关闭：刚写入新持久+会话标记后立即 docker stop，经 SIGHUP 正常退出刷盘并验证 4 枚 v11 Cookie 与 Session_*
        run(["docker", "exec", names["a"], "chromium", f"--user-data-dir={PROFILE_DIR}", "http://flow-cookie-svc:8080/set-fast"])
        fast_hit = wait_hit(names["svc"], since_idx=0, predicate=lambda h: h["path"] == "/set-fast", what="/set-fast", interval=0.2)
        assert fast_hit["set_cookie_sent"] is True, fast_hit
        landing_fast_a = wait_hit(names["svc"], since_idx=0, predicate=lambda h: h["path"] == "/landing-fast", what="/landing-fast", interval=0.2)
        assert (
            landing_fast_a["marker_received"]
            and landing_fast_a["fast_marker_received"]
            and landing_fast_a["session_received"]
            and landing_fast_a["fast_session_received"]
            and not landing_fast_a["set_cookie_sent"]
        ), landing_fast_a
        tabs_a_before_stop = wait_tabs(
            names["a"],
            expected_count=3,
            interval=0.3,
            what="container A 3 tabs before stop",
        )
        seconds_since_fast_set = round(time.time() - fast_hit["t"], 3)
        seconds_since_initial_set = round(time.time() - set_hit["t"], 3)
        assert seconds_since_fast_set < 5.0, ("fast-stop marker waited too long before docker stop", seconds_since_fast_set)
        if not args.checkpoint_dir:
            assert seconds_since_initial_set < 30.0, ("initial marker exceeded 30s batch flush window", seconds_since_initial_set)
        stop_a = assert_graceful_stop(names["a"], max_stop_s=10.0)
        store = read_cookie_store(names["reader"], names["vol"], marker)
        assert store["exit_type"] == "Normal", store
        assert store["has_nonempty_session_files"] is True, store
        assert store["session_restore_pref"] is None, store
        assert [r["name"] for r in store["rows"]] == ["flowmarker", "flowmarker_fast", "flowsession", "flowsession_fast"], store
        by_name = {r["name"]: r for r in store["rows"]}
        assert all(r["encrypted_prefix"] == "v11" and r["plaintext_value_empty"] is True for r in store["rows"]), store
        for pname in ("flowmarker", "flowmarker_fast"):
            assert by_name[pname]["is_persistent"] == 1 and by_name[pname]["has_expires"] == 1, by_name[pname]
        for sname in ("flowsession", "flowsession_fast"):
            assert by_name[sname]["is_persistent"] == 0 and by_name[sname]["has_expires"] == 0, by_name[sname]
        assert not store["marker_plaintext_in_cookie_db"] and not store["marker_plaintext_in_keyring"], store
        assert "login.keyring" in store["keyring_files"], store
        evidence["graceful_stop"] = {
            "seconds_since_initial_set": seconds_since_initial_set,
            "seconds_since_fast_set": seconds_since_fast_set,
            "tabs_before_stop": tabs_a_before_stop,
            **stop_a,
            "cookie_store": store,
        }

        # 5) Container B 同卷重启（不设 FLOW_BROWSER_START_URLS，模拟生产默认）：纯会话恢复、4 枚 Cookie 自动回传、零重复标签、单持有锁拒绝 C
        cursor_b = len(service_hits(names["svc"]))
        run(daemon_cmd(names["b"], None))
        wait_for(lambda: health(names["b"]) == "healthy", 150, "container B healthy", 2.0)
        logs_b = run(["docker", "logs", names["b"]]).stdout
        assert "mode=restore-session launch_count=0" in logs_b, logs_b[-2000:]
        restored_b = wait_hit(
            names["svc"],
            since_idx=cursor_b,
            predicate=lambda h: (
                h["marker_received"]
                and h["fast_marker_received"]
                and h["session_received"]
                and h["fast_session_received"]
                and not h["set_cookie_sent"]
            ),
            what="container B auto-restored hit with all 4 cookies",
        )
        hits_b = service_hits(names["svc"])[cursor_b:]
        assert all(not h["set_cookie_sent"] for h in hits_b), hits_b
        time.sleep(1.5)
        tabs_b = wait_tabs(names["b"], min_count=1, what="container B tabs")
        assert tabs_b["tab_count"] == tabs_a_before_stop["tab_count"], (tabs_b, tabs_a_before_stop)
        assert not any(
            "flow.google" in title.lower() or "flowmusic" in title.lower()
            for title in tabs_b["tab_titles"]
        ), tabs_b
        procs_b = inspect_procs(names["b"])
        assert len(procs_b["browser_main_pids"]) == 1, procs_b
        assert procs_b["tcp_listeners"] == [] and procs_b["all_uids"] == ["1002"] and procs_b["renderers_seccomp_filter"], procs_b
        chrome_pid_b1 = procs_b["browser_main_pids"][0]
        conflict = run(daemon_cmd(names["c"], "about:blank", detach=False), check=False)
        assert conflict.returncode != 0 and "locked by another running container" in conflict.stderr, conflict.stderr
        evidence["new_container"] = {
            "restored_hit": restored_b,
            "tabs": tabs_b,
            "health": health(names["b"]),
            "procs": procs_b,
            "second_owner_rejected": conflict.stderr.strip().splitlines()[-1],
        }

        # 6) 容器内意外退出 3s 重拉测试：向 Container B 内 Chromium 主 PID 发 SIGHUP 触发重拉，标签数无增长，4 枚 Cookie 仍全回传
        cursor_relaunch = len(service_hits(names["svc"]))
        run(["docker", "exec", names["b"], "kill", "-HUP", str(chrome_pid_b1)])

        def wait_relaunch_ready():
            cur_logs = run(["docker", "logs", names["b"]]).stdout
            if "relaunching in 3s" not in cur_logs or "mode=restore-session-relaunch launch_count=1" not in cur_logs:
                return None
            cur_procs = inspect_procs(names["b"])
            pids = cur_procs["browser_main_pids"]
            if len(pids) != 1 or pids[0] == chrome_pid_b1 or not cur_procs["renderers_seccomp_filter"]:
                return None
            hc = run(["docker", "exec", names["b"], "python3", "/opt/frame-flow/scripts/flow_browser_p0.py", "healthcheck"], check=False)
            if hc.returncode != 0 or health(names["b"]) != "healthy":
                return None
            return cur_procs

        procs_b_relaunch = wait_for(wait_relaunch_ready, 90, "container B relaunched Chromium healthy", 1.0)
        restored_relaunch = wait_hit(
            names["svc"],
            since_idx=cursor_relaunch,
            predicate=lambda h: (
                h["marker_received"]
                and h["fast_marker_received"]
                and h["session_received"]
                and h["fast_session_received"]
                and not h["set_cookie_sent"]
            ),
            what="container B relaunch auto-restored hit with all 4 cookies",
        )
        time.sleep(1.5)
        tabs_b_relaunch = wait_tabs(names["b"], min_count=1, what="container B tabs after relaunch")
        assert tabs_b_relaunch["tab_count"] == tabs_a_before_stop["tab_count"], (tabs_b_relaunch, tabs_a_before_stop)
        run(["docker", "exec", names["b"], "chromium", f"--user-data-dir={PROFILE_DIR}", "http://flow-cookie-svc:8080/check-relaunch"])
        check_relaunch = wait_hit(
            names["svc"],
            since_idx=cursor_relaunch,
            predicate=lambda h: h["path"] == "/check-relaunch",
            what="/check-relaunch",
        )
        assert (
            check_relaunch["marker_received"]
            and check_relaunch["fast_marker_received"]
            and check_relaunch["session_received"]
            and check_relaunch["fast_session_received"]
            and not check_relaunch["set_cookie_sent"]
        ), check_relaunch
        tabs_b_before_stop = wait_tabs(
            names["b"],
            expected_count=tabs_a_before_stop["tab_count"] + 1,
            what="container B tab count +1 after /check-relaunch",
        )
        stop_b = assert_graceful_stop(names["b"])
        evidence["in_container_relaunch"] = {
            "old_chrome_pid": chrome_pid_b1,
            "new_chrome_pid": procs_b_relaunch["browser_main_pids"][0],
            "restored_hit": restored_relaunch,
            "tabs_after_relaunch": tabs_b_relaunch,
            "check_relaunch_hit": check_relaunch,
            "tabs_before_stop": tabs_b_before_stop,
            "stop": stop_b,
        }

        # 7) Container D 同卷再次正常重启（不设 FLOW_BROWSER_START_URLS）：4 枚 Cookie 仍回传、标签数与 Container B 停机前严格相等
        cursor_d = len(service_hits(names["svc"]))
        run(daemon_cmd(names["d"], None))
        wait_for(lambda: health(names["d"]) == "healthy", 150, "container D healthy", 2.0)
        logs_d = run(["docker", "logs", names["d"]]).stdout
        assert "mode=restore-session launch_count=0" in logs_d, logs_d[-2000:]
        restored_d = wait_hit(
            names["svc"],
            since_idx=cursor_d,
            predicate=lambda h: (
                h["marker_received"]
                and h["fast_marker_received"]
                and h["session_received"]
                and h["fast_session_received"]
                and not h["set_cookie_sent"]
            ),
            what="container D auto-restored hit with all 4 cookies",
        )
        hits_d = service_hits(names["svc"])[cursor_d:]
        assert all(not h["set_cookie_sent"] for h in hits_d), hits_d
        time.sleep(1.5)
        tabs_d = wait_tabs(names["d"], min_count=1, what="container D tabs")
        assert tabs_d["tab_count"] == tabs_b_before_stop["tab_count"], (tabs_d, tabs_b_before_stop)

        # 核验受管 BrowserSignin=0 策略文件权限（root:root 0644 不可写）及 chrome://signin-internals 生效状态
        policy_file = json.loads(run([
            "docker", "exec", names["d"], "python3", "-c", INSPECT_SIGNIN_POLICY_FILE,
        ]).stdout.strip().splitlines()[-1])
        assert policy_file["exists"] is True, policy_file
        assert policy_file["uid"] == 0 and policy_file["gid"] == 0, policy_file
        assert policy_file["mode"] == 0o644, policy_file
        assert policy_file["writable_by_1002"] is False, policy_file
        assert policy_file["policy"] == {"BrowserSignin": 0} and policy_file["browser_signin_is_int"] is True, policy_file

        signin_internals = json.loads(run([
            "docker", "exec",
            "-e", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/flow-browser/bus",
            "-e", "DISPLAY=:99",
            names["d"],
            "/usr/bin/python3", "-c", INSPECT_SIGNIN_INTERNALS,
        ]).stdout.strip().splitlines()[-1])
        si_vals = signin_internals["values"]
        assert si_vals["Account Consistency"] == "None", signin_internals
        assert si_vals["Account Reconcilor State"] == "Inactive", signin_internals
        assert si_vals["Gaia cookies state"] == "Allowed", signin_internals
        evidence["signin_policy"] = {
            "policy_file": policy_file,
            "signin_internals": signin_internals,
        }

        stop_d = assert_graceful_stop(names["d"])
        evidence["second_restart"] = {
            "restored_hit": restored_d,
            "tabs": tabs_d,
            "stop": stop_d,
        }

        # 8) 独立旧资料卷升级兼容子场景（模拟北京旧版无 --restore-last-session 卷升级到新版）
        for vkey in ("legacy_vol", "legacy_vnc", "legacy_api"):
            run(["docker", "volume", "create", names[vkey]])
        run([
            "docker", "run", "-d", "--name", names["legacy_svc"], "--network", names["net"], "--network-alias", "flow-legacy-svc",
            "--user", "1002:1002", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
            "--memory=128m", f"--cpus={args.service_cpus}", "--entrypoint", "python3", args.image, "-c", COOKIE_SERVICE, legacy_marker,
        ])
        orig_ep_src = (REPO_ROOT / "docker" / "flow-browser-entrypoint.sh").read_text(encoding="utf-8")
        legacy_ep_src = orig_ep_src.replace("      --restore-last-session \\\n", "")
        assert "--restore-last-session" not in legacy_ep_src, "Failed to strip --restore-last-session for legacy simulation"
        legacy_ep = legacy_ep_dir / "entrypoint.sh"
        legacy_ep.write_text(legacy_ep_src, encoding="utf-8")
        os.chmod(legacy_ep, 0o555)
        run(["sh", "-n", str(legacy_ep)])

        # legacy_1：旧版 entrypoint（无 --restore-last-session）写入持久 Cookie 与 Session_*，正常 SIGHUP 停机
        run(daemon_cmd(
            names["legacy_1"],
            "http://flow-legacy-svc:8080/set-persistent",
            vol_name=names["legacy_vol"],
            vnc_name=names["legacy_vnc"],
            api_name=names["legacy_api"],
            extra_mounts=[f"type=bind,src={legacy_ep},dst=/opt/frame-flow/entrypoint.sh,readonly"],
        ))
        wait_for(lambda: health(names["legacy_1"]) == "healthy", 150, "legacy_1 healthy", 2.0)
        leg1_set = wait_hit(names["legacy_svc"], since_idx=0, predicate=lambda h: h["path"] == "/set-persistent", what="legacy_1 /set-persistent")
        assert leg1_set["set_cookie_sent"] is True, leg1_set
        leg1_land = wait_hit(names["legacy_svc"], since_idx=0, predicate=lambda h: h["path"] == "/landing-persistent", what="legacy_1 /landing-persistent")
        assert leg1_land["marker_received"] is True and leg1_land["session_received"] is False and leg1_land["set_cookie_sent"] is False, leg1_land
        tabs_leg1 = wait_tabs(names["legacy_1"], expected_count=1, what="legacy_1 1 tab")
        stop_leg1 = assert_graceful_stop(names["legacy_1"])
        leg1_store = read_cookie_store(names["legacy_reader"], names["legacy_vol"], legacy_marker)
        assert leg1_store["exit_type"] == "Normal", leg1_store
        assert leg1_store["session_restore_pref"] is None, leg1_store
        assert leg1_store["has_nonempty_session_files"] is True, leg1_store
        assert [r["name"] for r in leg1_store["rows"]] == ["flowmarker"], leg1_store
        assert leg1_store["rows"][0]["encrypted_prefix"] == "v11" and leg1_store["rows"][0]["is_persistent"] == 1 and leg1_store["rows"][0]["has_expires"] == 1, leg1_store

        # legacy_2：新版正式 entrypoint（不设 FLOW_BROWSER_START_URLS）挂载同一旧卷 -> mode=restore-session、旧持久 Cookie 保留、无重复标签；再写入新会话 Cookie
        cursor_leg2 = len(service_hits(names["legacy_svc"]))
        run(daemon_cmd(
            names["legacy_2"],
            None,
            vol_name=names["legacy_vol"],
            vnc_name=names["legacy_vnc"],
            api_name=names["legacy_api"],
        ))
        wait_for(lambda: health(names["legacy_2"]) == "healthy", 150, "legacy_2 healthy", 2.0)
        logs_leg2 = run(["docker", "logs", names["legacy_2"]]).stdout
        assert "mode=restore-session launch_count=0" in logs_leg2, logs_leg2[-2000:]
        leg2_restored = wait_hit(
            names["legacy_svc"],
            since_idx=cursor_leg2,
            predicate=lambda h: h["path"] == "/landing-persistent" and h["marker_received"] and not h["set_cookie_sent"],
            what="legacy_2 restored /landing-persistent with legacy persistent cookie",
        )
        time.sleep(1.5)
        tabs_leg2_init = wait_tabs(names["legacy_2"], min_count=1, what="legacy_2 restored tabs")
        assert tabs_leg2_init["tab_count"] == tabs_leg1["tab_count"], (tabs_leg2_init, tabs_leg1)
        run(["docker", "exec", names["legacy_2"], "chromium", f"--user-data-dir={PROFILE_DIR}", "http://flow-legacy-svc:8080/set-session"])
        leg2_set_sess = wait_hit(
            names["legacy_svc"],
            since_idx=cursor_leg2,
            predicate=lambda h: h["path"] == "/set-session",
            what="legacy_2 /set-session",
        )
        assert leg2_set_sess["set_cookie_sent"] is True, leg2_set_sess
        leg2_land_sess = wait_hit(
            names["legacy_svc"],
            since_idx=cursor_leg2,
            predicate=lambda h: h["path"] == "/landing-session",
            what="legacy_2 /landing-session",
        )
        assert leg2_land_sess["marker_received"] is True and leg2_land_sess["session_received"] is True and leg2_land_sess["set_cookie_sent"] is False, leg2_land_sess
        tabs_leg2_before_stop = wait_tabs(
            names["legacy_2"],
            expected_count=tabs_leg1["tab_count"] + 1,
            what="legacy_2 2 tabs before stop",
        )
        stop_leg2 = assert_graceful_stop(names["legacy_2"])

        # legacy_3：再次新版正式 entrypoint（不设 FLOW_BROWSER_START_URLS）同卷重启 -> 旧持久 + 新会话双 Cookie 同时回传、零重复标签
        cursor_leg3 = len(service_hits(names["legacy_svc"]))
        run(daemon_cmd(
            names["legacy_3"],
            None,
            vol_name=names["legacy_vol"],
            vnc_name=names["legacy_vnc"],
            api_name=names["legacy_api"],
        ))
        wait_for(lambda: health(names["legacy_3"]) == "healthy", 150, "legacy_3 healthy", 2.0)
        logs_leg3 = run(["docker", "logs", names["legacy_3"]]).stdout
        assert "mode=restore-session launch_count=0" in logs_leg3, logs_leg3[-2000:]
        leg3_restored = wait_hit(
            names["legacy_svc"],
            since_idx=cursor_leg3,
            predicate=lambda h: h["marker_received"] and h["session_received"] and not h["set_cookie_sent"],
            what="legacy_3 restored hit with legacy persistent + new session cookies",
        )
        hits_leg3 = service_hits(names["legacy_svc"])[cursor_leg3:]
        assert all(not h["set_cookie_sent"] for h in hits_leg3), hits_leg3
        time.sleep(1.5)
        tabs_leg3 = wait_tabs(names["legacy_3"], min_count=1, what="legacy_3 tabs")
        assert tabs_leg3["tab_count"] == tabs_leg2_before_stop["tab_count"], (tabs_leg3, tabs_leg2_before_stop)
        stop_leg3 = assert_graceful_stop(names["legacy_3"])
        evidence["legacy_upgrade"] = {
            "legacy_1": {"tabs": tabs_leg1, "stop": stop_leg1, "cookie_store": leg1_store},
            "legacy_2": {
                "restored_hit": leg2_restored,
                "tabs_initial": tabs_leg2_init,
                "session_landing_hit": leg2_land_sess,
                "tabs_before_stop": tabs_leg2_before_stop,
                "stop": stop_leg2,
            },
            "legacy_3": {"restored_hit": leg3_restored, "tabs": tabs_leg3, "stop": stop_leg3},
        }

        versions = run(["docker", "run", "--rm", "--network", "none", "--user", "1002:1002", "--entrypoint", "sh", args.image, "-c",
                        "chromium --version; Xvnc -version 2>&1 | head -1; gnome-keyring-daemon --version; dbus-daemon --version | head -1; openssl version"]).stdout
        evidence["versions"] = {
            "image_id": run(["docker", "image", "inspect", "-f", "{{.Id}}", args.image]).stdout.strip(),
            "components": [line for line in versions.splitlines() if line.strip()],
        }
        evidence["ok"] = True
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 0
    except BaseException:
        diag = collect_failure_diagnostics([
            names["a"], names["b"], names["d"], names["svc"],
            names["legacy_1"], names["legacy_2"], names["legacy_3"], names["legacy_svc"],
        ])
        print(json.dumps({"failure_diagnostics": diag}, ensure_ascii=False, indent=2), flush=True)
        raise
    finally:
        for key in ("c", "d", "b", "a", "svc", "reader", "missing", "legacy_3", "legacy_2", "legacy_1", "legacy_svc", "legacy_reader"):
            run(["docker", "rm", "-f", names[key]], check=False)
        for vol_name in (
            names["vol"],
            names["vnc"],
            names["api"],
            f"{names['missing']}_prof",
            f"{names['missing']}_vnc",
            f"{names['missing']}_api",
            names["legacy_vol"],
            names["legacy_vnc"],
            names["legacy_api"],
        ):
            run(["docker", "volume", "rm", "-f", vol_name], check=False)
        run(["docker", "network", "rm", names["net"]], check=False)
        shutil.rmtree(secret_dir, ignore_errors=True)
        shutil.rmtree(legacy_ep_dir, ignore_errors=True)
        leftovers = run(["docker", "ps", "-a", "--filter", f"name={suffix}", "--format", "{{.Names}}"], check=False).stdout.split()
        leftovers += run(["docker", "volume", "ls", "--filter", f"name={suffix}", "--format", "{{.Name}}"], check=False).stdout.split()
        print(json.dumps({"cleanup_leftovers": leftovers}), flush=True)


SYNTH_FLOW_SERVICE = r"""
import hashlib, http.server, json, pathlib, struct, subprocess, threading, urllib.parse

TMP = pathlib.Path("/tmp")
REAL_MP4 = TMP / "real_clip.mp4"
WRONG_MP4 = TMP / "wrong_old.mp4"
REAL_WAV = TMP / "real_track.wav"

subprocess.run([
    "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=teal:s=320x180:r=12:d=1",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
    str(REAL_MP4),
], check=True)
subprocess.run([
    "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=maroon:s=320x180:r=12:d=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(WRONG_MP4),
], check=True)

sr, ch, bps, nsamp = 48000, 2, 16, 12000
pcm = b"\x10\x00" * (nsamp * ch)
hdr = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(pcm), b"WAVE", b"fmt ", 16, 1, ch, sr, sr * ch * 2, ch * 2, bps, b"data", len(pcm))
REAL_WAV.write_bytes(hdr + pcm)

STATS_LOCK = threading.Lock()
STATS = {
    "video_generate_clicks": 0,
    "music_create_clicks": 0,
    "zh_recaptcha_generate_clicks": 0,
    "wrong_downloads": 0,
    "real_video_downloads": 0,
    "real_music_downloads": 0,
    "file_upload_picked_names": [],
    "file_upload_picked_counts": [],
    "file_upload_cancels": 0,
    "real_mp4_sha256": hashlib.sha256(REAL_MP4.read_bytes()).hexdigest(),
    "real_wav_sha256": hashlib.sha256(REAL_WAV.read_bytes()).hexdigest(),
}

def _build_heavy_landing() -> str:
    # 约 900 个嵌套 DOM 元素节点（150 组 × 6 节点），模拟真实 Flow 未登录官网落地页复杂度，无 prompt 输入框。
    cards = "".join(
        f'<section class="showcase"><div><div class="meta"><span>Clip #{i}</span>'
        f'<span>Showcase preview</span></div><p>Cinematic sample {i}</p></div></section>'
        for i in range(150)
    )
    return (
        "<!doctype html><html><head><title>Flow</title></head><body>"
        "<header><nav><a href='#about'>About</a><button>Get started</button></nav></header>"
        "<main><section><h1>Flow</h1><p>AI filmmaking tool</p>"
        "<button>Create with Google Flow</button></section>"
        f"<div id='gallery'>{cards}</div></main></body></html>"
    )

PAGES = {
    "/login-wall": '''<!doctype html><html><head><title>Sign in - Google Accounts</title></head>
<body><h1>Sign in</h1><p>Choose an account to continue to Flow</p><button>Sign in</button></body></html>''',
    "/heavy-landing": _build_heavy_landing(),
    "/music-bundle-only": '''<!doctype html><html><head><title>Flow Music</title></head>
<body><p>Active Model: Lyria 3 Pro</p><p>AI Ultra plan includes ~6000 songs per month</p>
<textarea aria-label="Music prompt"></textarea><button>Create</button></body></html>''',
    "/video": '''<!doctype html><html><head><title>Flow Video</title></head><body>
<p id="active-model">Active Model: Omni Lite</p>
<p id="bal">Balance: 980 credits</p>
<p>Outputs: 1</p><p>720p</p><p>8s</p><p>16:9</p>
<textarea id="prompt" aria-label="Video prompt" rows="3" cols="50"></textarea>
<button id="settings-btn" onclick="document.getElementById('settings-box').hidden=false">Settings</button>
<div id="settings-box" hidden>
  <button id="opt-omni12" role="radio" aria-checked="false" onclick="selectOmni()">Omni 1.2 Flash</button>
</div>
<button id="gen-btn" onclick="doGen()">Generate 5 credits</button>
<div id="cards">
  <article aria-label="task_id:vid-stale-000">
    <p>task_id:vid-stale-000</p><p>Ready</p>
    <button onclick="window.location.href='/download/wrong_old.mp4'">Download original MP4</button>
  </article>
</div>
<script>
function selectOmni() {
  document.getElementById('opt-omni12').setAttribute('aria-checked', 'true');
  document.getElementById('active-model').textContent = 'Active Model: Omni 1.2 Flash';
  document.getElementById('gen-btn').textContent = 'Generate 15 credits';
}
function doGen() {
  fetch('/api/click-video', {method: 'POST'});
  document.getElementById('bal').textContent = 'Balance: 965 credits';
  const art = document.createElement('article');
  art.setAttribute('aria-label', 'task_id:vid-live-101');
  art.innerHTML = '<p>task_id:vid-live-101</p><p id="st101">Generating...</p><div id="dl101"></div>';
  document.getElementById('cards').appendChild(art);
  setTimeout(() => {
    document.getElementById('st101').textContent = 'Ready';
    document.getElementById('dl101').innerHTML = '<button onclick="window.location.href=\\'/download/real_clip.mp4\\'">Download original MP4</button>';
  }, 900);
}
</script></body></html>''',
    "/video-zh-recaptcha": '''<!doctype html><html><head><title>Flow</title></head><body>
<header>
  <input aria-label="可编辑文本" value="12月 02 - 13:09" />
  <input aria-label="搜索" />
  <button id="top-settings" aria-label="设置" aria-description="查看设置" aria-haspopup="menu">设置</button>
  <button id="acct-btn" onclick="document.getElementById('acct-panel').hidden=false">账号详情</button>
  <div id="acct-panel" hidden>
    <p>ULTRA</p>
    <p>25,050 个 Google Flow 点数</p>
    <p>重置时间：12月30日04:11</p>
    <button id="acct-close" onclick="document.getElementById('acct-panel').hidden=true">关闭账号面板</button>
  </div>
</header>
<main>
  <textarea id="zh-prompt" aria-label="您希望创作什么？" rows="3" cols="50" oninput="onZhInput()"></textarea>
  <button id="trigger-btn" aria-label="设置触发器" onclick="toggleZhPopover()">视频 · 720p · 8 秒x2</button>
  <button id="zh-gen-btn" disabled onclick="doZhGen()">开始生成</button>
  <p>Could not connect to the reCAPTCHA service. Please check your internet connection and reload to get a reCAPTCHA challenge.</p>
  <div id="zh-toast-host"></div>
  <div id="zh-popover" hidden>
    <p>模式</p>
    <button id="zh-img" role="radio" aria-checked="false" onclick="setZhMode(false)">图片</button>
    <button id="zh-vid" role="radio" aria-checked="true" onclick="setZhMode(true)">视频</button>
    <p>宽高比</p>
    <button id="zh-169" role="radio" aria-checked="true" onclick="setZhAspect('16:9')">16:9</button>
    <button id="zh-916" role="radio" aria-checked="false" onclick="setZhAspect('9:16')">9:16</button>
    <button id="model-family-btn" aria-haspopup="menu" onclick="document.getElementById('model-menu').hidden=false">选择模型系列</button>
    <div id="model-menu" role="menu" hidden>
      <button role="menuitem" onclick="pickZhModel('Omni 1.2 Flash')">Omni 1.2 Flash</button>
      <button role="menuitem" onclick="pickZhModel('Omni 1.1 Flash')">Omni 1.1 Flash 将于 12月5日停用</button>
      <button role="menuitem" onclick="pickZhModel('Veo 3.1 - Lite')">Veo 3.1 - Lite</button>
      <button role="menuitem" onclick="pickZhModel('Veo 3.1 - Fast')">Veo 3.1 - Fast 将于 12月5日停用</button>
      <button role="menuitem" onclick="pickZhModel('Veo 3.1 - Lite [Lower Priority]')">Veo 3.1 - Lite [Lower Priority]</button>
    </div>
    <p>视频分辨率</p>
    <button id="zh-360" role="radio" aria-checked="false" onclick="setZhRes('360p')">360p 360p 分辨率的清晰度较低，生成速度较快</button>
    <button id="zh-720" role="radio" aria-checked="true" onclick="setZhRes('720p')">720p</button>
    <p>时长</p><p>8 秒</p>
    <p>输出数量</p>
    <button id="zh-x1" role="radio" aria-checked="false" onclick="setZhOutputs(1)">x1</button>
    <button id="zh-x2" role="radio" aria-checked="true" onclick="setZhOutputs(2)">x2</button>
    <button id="zh-x3" role="radio" aria-checked="false" onclick="setZhOutputs(3)">x3</button>
    <button id="zh-x4" role="radio" aria-checked="false" onclick="setZhOutputs(4)">x4</button>
    <p>时长 8 秒 生成将消耗</p>
    <a id="zh-cost-link" href="#cost">48 个点数</a>
  </div>
</main>
<script>
let zhRes = '720p', zhOut = 2;
function syncZhTrigger() {
  document.getElementById('trigger-btn').textContent = '视频 · ' + zhRes + ' · 8 秒x' + zhOut;
  document.getElementById('zh-cost-link').textContent = (zhOut * 24) + ' 个点数';
}
function toggleZhPopover() {
  const pop = document.getElementById('zh-popover');
  pop.hidden = !pop.hidden;
  if (pop.hidden) document.getElementById('model-menu').hidden = true;
}
function setZhMode(isVid) {
  document.getElementById('zh-img').setAttribute('aria-checked', isVid ? 'false' : 'true');
  document.getElementById('zh-vid').setAttribute('aria-checked', isVid ? 'true' : 'false');
}
function setZhAspect(val) {
  document.getElementById('zh-169').setAttribute('aria-checked', val === '16:9' ? 'true' : 'false');
  document.getElementById('zh-916').setAttribute('aria-checked', val === '9:16' ? 'true' : 'false');
}
function pickZhModel(_m) {
  document.getElementById('model-menu').hidden = true;
}
function setZhRes(val) {
  zhRes = val;
  document.getElementById('zh-360').setAttribute('aria-checked', val === '360p' ? 'true' : 'false');
  document.getElementById('zh-720').setAttribute('aria-checked', val === '720p' ? 'true' : 'false');
  syncZhTrigger();
}
function setZhOutputs(n) {
  zhOut = n;
  for (const k of [1, 2, 3, 4]) {
    document.getElementById('zh-x' + k).setAttribute('aria-checked', k === n ? 'true' : 'false');
  }
  syncZhTrigger();
}
function onZhInput() {
  const val = document.getElementById('zh-prompt').value.trim();
  document.getElementById('zh-gen-btn').disabled = val.length === 0;
}
function doZhGen() {
  fetch('/api/click-zh-recaptcha', {method: 'POST'});
  setTimeout(() => {
    const el = document.createElement('div');
    el.setAttribute('role', 'alert');
    el.textContent = 'reCAPTCHA 验证失败，无法生成视频';
    document.getElementById('zh-toast-host').appendChild(el);
  }, 400);
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const menu = document.getElementById('model-menu');
  const pop = document.getElementById('zh-popover');
  const acct = document.getElementById('acct-panel');
  if (!menu.hidden) { menu.hidden = true; }
  else if (!pop.hidden) { pop.hidden = true; }
  else if (!acct.hidden) { acct.hidden = true; }
});
</script></body></html>''',
    "/music": '''<!doctype html><html><head><title>Flow Music</title></head><body>
<p>Active Model: Lyria 3 Pro</p>
<p>AI Ultra membership (~6000 songs per month)</p>
<p id="mbal">Balance: 500 credits</p>
<p>Outputs: 2</p>
<textarea id="mprompt" aria-label="Music prompt" rows="3" cols="50"></textarea>
<button id="mcreate" onclick="doMusic()">Create 8 credits</button>
<div id="mcards"></div>
<script>
function doMusic() {
  fetch('/api/click-music', {method: 'POST'});
  document.getElementById('mbal').textContent = 'Balance: 492 credits';
  const art = document.createElement('article');
  art.setAttribute('aria-label', 'task_id:mus-live-202');
  art.innerHTML = '<p>task_id:mus-live-202</p><p id="mst202">Generating...</p><div id="mdl202"></div>';
  document.getElementById('mcards').appendChild(art);
  setTimeout(() => {
    document.getElementById('mst202').textContent = 'Ready';
    document.getElementById('mdl202').innerHTML = '<button onclick="window.location.href=\\'/download/real_track.wav\\'">Download original WAV</button>';
  }, 800);
}
</script></body></html>''',
    "/file-upload": '''<!doctype html><html><head><title>Flow Upload Fixture</title></head><body>
<h1>Native File Upload Fixture</h1>
<button type="button" id="upload-btn" onclick="document.getElementById('file-input').click()">Upload image</button>
<input id="file-input" type="file" multiple style="display:none"
  oncancel="document.getElementById('upload-status').textContent='Cancelled'; fetch('/api/file-upload-result?status=cancelled', {method:'POST'});"
  onchange="const cnt=this.files?this.files.length:0; const n=(cnt===1&&this.files[0])?this.files[0].name:''; document.getElementById('upload-status').textContent=(cnt===1?'Picked '+n:'Picked count='+cnt); fetch('/api/file-upload-result?status=picked&count='+cnt+'&name='+encodeURIComponent(n), {method:'POST'});">
<h2 id="upload-status">Not picked</h2>
</body></html>''',
}

class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        with STATS_LOCK:
            if parsed.path == "/api/click-video":
                STATS["video_generate_clicks"] += 1
            elif parsed.path == "/api/click-music":
                STATS["music_create_clicks"] += 1
            elif parsed.path == "/api/click-zh-recaptcha":
                STATS["zh_recaptcha_generate_clicks"] += 1
            elif parsed.path == "/api/file-upload-result":
                qs = urllib.parse.parse_qs(parsed.query)
                status = (qs.get("status") or [""])[0]
                if status == "picked":
                    raw_cnt = (qs.get("count") or ["0"])[0]
                    STATS["file_upload_picked_counts"].append(int(raw_cnt) if raw_cnt.isdigit() else -1)
                    picked_name = (qs.get("name") or [""])[0]
                    if picked_name:
                        STATS["file_upload_picked_names"].append(picked_name)
                elif status == "cancelled":
                    STATS["file_upload_cancels"] += 1
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self.path == "/stats":
            with STATS_LOCK:
                raw = json.dumps(STATS).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if self.path in PAGES:
            raw = PAGES[self.path].encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        dl_map = {
            "/download/wrong_old.mp4": (WRONG_MP4, "video/mp4", "wrong_old.mp4", "wrong_downloads"),
            "/download/real_clip.mp4": (REAL_MP4, "video/mp4", "real_clip.mp4", "real_video_downloads"),
            "/download/real_track.wav": (REAL_WAV, "audio/wav", "real_track.wav", "real_music_downloads"),
        }
        if self.path in dl_map:
            fpath, ctype, fname, counter = dl_map[self.path]
            with STATS_LOCK:
                STATS[counter] += 1
            data = fpath.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, *a):
        pass

http.server.ThreadingHTTPServer(("0.0.0.0", 8081), Handler).serve_forever()
"""

UDS_CLIENT_RUNNER = r"""
import hashlib, http.client, json, socket, sys, time

class UnixConn(http.client.HTTPConnection):
    def __init__(self, sock_path):
        super().__init__("localhost", timeout=45)
        self._sock_path = sock_path
    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(45)
        s.connect(self._sock_path)
        self.sock = s

def req_json(sock_path, method, path, body=None):
    c = UnixConn(sock_path)
    try:
        hdrs = {"Accept": "application/json"}
        raw = None
        if body is not None:
            raw = json.dumps(body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
            hdrs["Content-Length"] = str(len(raw))
        c.request(method, path, body=raw, headers=hdrs)
        r = c.getresponse()
        data = r.read()
        return r.status, json.loads(data.decode("utf-8")) if data else {}
    finally:
        c.close()

def req_media(sock_path, path):
    c = UnixConn(sock_path)
    try:
        c.request("GET", path)
        r = c.getresponse()
        data = r.read()
        hdrs = {k.lower(): v for k, v in r.getheaders()}
        return r.status, hdrs, hashlib.sha256(data).hexdigest(), len(data)
    finally:
        c.close()

mode = sys.argv[1]
if mode == "prod_probe":
    sock = "/run/frame-flow-api/flow.sock"
    st_h, h_body = req_json(sock, "GET", "/health")
    assert st_h == 200 and h_body == {"status": "ok", "transport": "unix"}, (st_h, h_body)
    st_q, q_body = req_json(sock, "POST", "/quote", {
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "Airgapped prod driver check",
        "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
        "outputCount": 1,
    })
    assert st_q in (401, 422, 503) and q_body.get("notSubmitted") is True, (st_q, q_body)
    print(json.dumps({"prod_health": h_body, "prod_airgapped_quote": {"status": st_q, "body": q_body}}))
elif mode == "gates":
    sock = "/run/frame-flow-api/gates.sock"
    # 5 秒视频请求必须在校验边界明确返回 422 CAPABILITY_UNAVAILABLE（固定 8 秒）
    st_5s, b_5s = req_json(sock, "POST", "/quote", {
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "Reject unsupported 5s duration",
        "parameters": {"durationSeconds": 5, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
        "outputCount": 1,
    })
    assert st_5s == 422 and b_5s.get("code") == "CAPABILITY_UNAVAILABLE" and b_5s.get("notSubmitted") is True, (st_5s, b_5s)
    st_a, a_body = req_json(sock, "POST", "/quote", {
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "Gate login wall check",
        "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
        "outputCount": 1,
    })
    assert st_a == 401 and a_body.get("code") == "AUTH_REQUIRED" and a_body.get("notSubmitted") is True, (st_a, a_body)
    st_b, b_body = req_json(sock, "POST", "/quote", {
        "channel": "flow_music",
        "modelId": "flow-lyria",
        "prompt": "Bundle approximation rejection check",
        "parameters": {"format": "wav", "outputCount": 1},
        "outputCount": 1,
    })
    assert st_b == 422 and b_body.get("code") == "QUOTE_UNAVAILABLE" and b_body.get("notSubmitted") is True, (st_b, b_body)
    heavy_sock = "/run/frame-flow-api/heavy_gates.sock"
    t_heavy = time.monotonic()
    st_h, h_body = req_json(heavy_sock, "POST", "/quote", {
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "Heavy landing auth gate performance check",
        "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1},
        "outputCount": 1,
    })
    heavy_elapsed_s = round(time.monotonic() - t_heavy, 3)
    assert st_h == 401 and h_body.get("code") == "AUTH_REQUIRED" and h_body.get("notSubmitted") is True, (st_h, h_body, heavy_elapsed_s)
    assert heavy_elapsed_s < 10.0, f"Heavy landing AT-SPI2 /quote took {heavy_elapsed_s}s (>=10s)"

    # 受控中文弹层 + 两级模型菜单 + reCAPTCHA 断连场景：/quote 读 24 点/25050 余额/x1，/tasks 正常点击「开始生成」（200/202），页面弹出失败提示后查询归类为 failed 且不伪造 creditsSpent
    zh_sock = "/run/frame-flow-api/zh_recaptcha.sock"
    zh_params = {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1}
    st_zhq, zhq = req_json(zh_sock, "POST", "/quote", {
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "中文弹层两级模型与 reCAPTCHA 断连核价",
        "parameters": zh_params,
        "outputCount": 1,
    })
    assert st_zhq == 200 and zhq["credits"] == 24 and zhq["outputCount"] == 1 and zhq["observedBalance"] == 25050 and zhq["unit"] == "flow_video_credits", (st_zhq, zhq)
    st_zhs, zhs = req_json(zh_sock, "POST", "/tasks", {
        "attemptId": "att-real-chr-zh-recaptcha-1",
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "中文弹层两级模型与 reCAPTCHA 断连核价",
        "parameters": zhq["parameters"],
        "outputCount": 1,
        "quoteId": zhq["quoteId"],
        "maxCredits": 24,
        "unit": "flow_video_credits",
    })
    assert st_zhs in (200, 202) and zhs.get("attemptId") == "att-real-chr-zh-recaptcha-1", (st_zhs, zhs)
    zh_final = zhs
    for _ in range(10):
        if zh_final.get("state") == "failed":
            break
        time.sleep(0.5)
        _, zh_final = req_json(zh_sock, "GET", "/tasks/att-real-chr-zh-recaptcha-1")
    assert zh_final.get("state") == "failed" and zh_final.get("code") in ("PROVIDER_REJECTED", "GENERATION_FAILED"), zh_final
    assert zh_final.get("notSubmitted") is False and "creditsSpent" not in zh_final, zh_final
    assert "recaptcha_service_unreachable" not in zh_final, zh_final
    print(json.dumps({
        "duration_5s_gate": {"status": st_5s, "body": b_5s},
        "auth_gate": a_body,
        "bundle_quote_gate": b_body,
        "heavy_landing_auth_gate": {"status": st_h, "body": h_body, "elapsed_seconds": heavy_elapsed_s},
        "zh_popover_recaptcha_gate": {"quote": zhq, "submit": {"status": st_zhs, "final": zh_final}},
    }))
elif mode == "e2e":
    sock = "/run/frame-flow-api/synth.sock"
    v_params = {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "outputCount": 1}
    st_vq, vq = req_json(sock, "POST", "/quote", {
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "Sunlit ceramic mug 720p 8s Omni 1.2 Flash",
        "parameters": v_params,
        "outputCount": 1,
    })
    assert st_vq == 200 and vq["credits"] == 15 and vq["unit"] == "flow_video_credits" and vq["outputCount"] == 1, (st_vq, vq)

    v_task_req = {
        "attemptId": "att-real-chr-vid-1",
        "channel": "flow_video",
        "modelId": "omni-flash-1.2",
        "prompt": "Sunlit ceramic mug 720p 8s Omni 1.2 Flash",
        "parameters": v_params,
        "outputCount": 1,
        "quoteId": vq["quoteId"],
        "maxCredits": 15,
        "unit": "flow_video_credits",
    }
    st_vt1, vt1 = req_json(sock, "POST", "/tasks", v_task_req)
    assert st_vt1 in (200, 202) and vt1["attemptId"] == "att-real-chr-vid-1", (st_vt1, vt1)
    # 幂等重放同一 attemptId：绝不触发第二次页面点击
    st_vt2, vt2 = req_json(sock, "POST", "/tasks", v_task_req)
    assert st_vt2 == 200 and vt2["attemptId"] == "att-real-chr-vid-1", (st_vt2, vt2)

    v_final = vt2
    for _ in range(25):
        if v_final.get("state") == "succeeded":
            break
        time.sleep(0.5)
        _, v_final = req_json(sock, "GET", "/tasks/att-real-chr-vid-1")
    assert v_final["state"] == "succeeded" and v_final.get("taskId") == "vid-live-101", v_final
    assert v_final["creditsQuoted"] == 15 and "creditsSpent" not in v_final, v_final
    assert v_final["observedBalanceDelta"] == -15, v_final
    st_vm, vm_hdrs, vm_sha, vm_len = req_media(sock, "/tasks/att-real-chr-vid-1/media")
    assert st_vm == 200 and vm_hdrs.get("content-type") == "video/mp4", (st_vm, vm_hdrs)
    assert vm_hdrs.get("x-media-sha256") == vm_sha == v_final["mediaSha256"], (vm_hdrs, vm_sha, v_final)

    # Music: 请求 1 份，真实页面固定返回 2 份且忽略 ~6000 songs/month 套餐文案，读取 8 flow_music_credits
    st_mq, mq = req_json(sock, "POST", "/quote", {
        "channel": "flow_music",
        "modelId": "flow-lyria",
        "prompt": "Warm minimal acoustic piano underscore",
        "parameters": {"format": "wav", "outputCount": 1},
        "outputCount": 1,
    })
    assert st_mq == 200 and mq["credits"] == 8 and mq["unit"] == "flow_music_credits" and mq["outputCount"] == 2, (st_mq, mq)
    m_task_req = {
        "attemptId": "att-real-chr-mus-1",
        "channel": "flow_music",
        "modelId": "flow-lyria",
        "prompt": "Warm minimal acoustic piano underscore",
        "parameters": {"format": "wav", "outputCount": 2},
        "outputCount": 2,
        "quoteId": mq["quoteId"],
        "maxCredits": 8,
        "unit": "flow_music_credits",
    }
    st_mt1, mt1 = req_json(sock, "POST", "/tasks", m_task_req)
    assert st_mt1 in (200, 202), (st_mt1, mt1)
    m_final = mt1
    for _ in range(25):
        if m_final.get("state") == "succeeded":
            break
        time.sleep(0.5)
        _, m_final = req_json(sock, "GET", "/tasks/att-real-chr-mus-1")
    assert m_final["state"] == "succeeded" and m_final.get("taskId") == "mus-live-202", m_final
    assert m_final["creditsQuoted"] == 8 and "creditsSpent" not in m_final, m_final
    assert m_final["observedBalanceDelta"] == -8, m_final
    st_mm, mm_hdrs, mm_sha, mm_len = req_media(sock, "/tasks/att-real-chr-mus-1/media")
    assert st_mm == 200 and mm_hdrs.get("content-type") == "audio/wav", (st_mm, mm_hdrs)
    assert mm_hdrs.get("x-media-sha256") == mm_sha == m_final["mediaSha256"], (mm_hdrs, mm_sha, m_final)

    print(json.dumps({
        "video": {"quote": vq, "final": v_final, "media_bytes": vm_len, "media_sha256": vm_sha},
        "music": {"quote": mq, "final": m_final, "media_bytes": mm_len, "media_sha256": mm_sha},
    }))
"""


def main_uds_ui(args: argparse.Namespace) -> int:
    """Real Linux Docker + Chromium 156 + AT-SPI2 + X11 + UDS verification against self-controlled pages."""
    if os.geteuid() != 0:
        raise SystemExit("run as root on the docker host")
    suffix = uuid.uuid4().hex[:8]
    names = {k: f"vf_flow_udsui_{k}_{suffix}" for k in ("vol", "vnc", "api", "net", "svc", "sidecar", "client")}
    secret_dir = pathlib.Path(tempfile.mkdtemp(prefix="vf-flow-udsui-secret-"))
    secret_file = secret_dir / "keyring.secret"
    seccomp = str(pathlib.Path(args.seccomp).resolve())
    login_sh = str(REPO_ROOT / "scripts" / "flow_browser_login.sh")

    try:
        run(["bash", login_sh, "init-host"], env={**os.environ, "FLOW_KEYRING_SECRET_FILE": str(secret_file)})
        run(["docker", "network", "create", "--internal", names["net"]])
        for vkey in ("vol", "vnc", "api"):
            run(["docker", "volume", "create", names[vkey]])

        run([
            "docker", "run", "-d", "--name", names["svc"], "--network", names["net"], "--network-alias", "flow-synth-svc",
            "--user", "1002:1002", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
            "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m,mode=1777", "--memory=192m", "--cpus=0.15",
            "--entrypoint", "python3", args.image, "-c", SYNTH_FLOW_SERVICE,
        ])
        wait_for(
            lambda: run(["docker", "exec", names["svc"], "python3", "-c", "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8081/stats').read().decode())"], check=False).returncode == 0,
            30,
            "synthetic flow web server ready",
        )

        run([
            "docker", "run", "-d", "--name", names["sidecar"],
            "--init", "--user", "1002:1002", "--read-only", "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true", "--security-opt", f"seccomp={seccomp}",
            "--ipc=private", "--shm-size=512m", f"--memory={args.browser_memory}", f"--cpus={args.browser_cpus}",
            "--pids-limit=512", "--stop-timeout", "25",
            "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
            "--tmpfs", "/run/flow-browser:rw,nosuid,nodev,size=64m,mode=0700,uid=1002,gid=1002",
            "--mount", f"type=volume,src={names['vol']},dst=/var/lib/frame-flow",
            "--mount", f"type=volume,src={names['vnc']},dst=/run/flow-vnc",
            "--mount", f"type=volume,src={names['api']},dst=/run/frame-flow-api",
            "--mount", f"type=bind,src={secret_file},dst=/run/secrets/flow-keyring,readonly",
            "--network", names["net"],
            "-e", "FLOW_BROWSER_START_URLS=http://flow-synth-svc:8081/login-wall",
            args.image, "daemon",
        ])
        wait_for(lambda: health(names["sidecar"]) == "healthy", 150, "sidecar healthy", 2.0)

        # 在浏览器默认下载目录预埋一个无关旧 MP4，验证真实容器内绝不会拿 ~/Downloads 既有文件充当原回执
        run([
            "docker", "exec", names["sidecar"], "python3", "-c",
            "import pathlib; p = pathlib.Path('/var/lib/frame-flow/downloads/zz_preexisting_unrelated.mp4'); p.write_bytes(b'not-a-valid-receipt')",
        ])

        def run_uid1001_client(mode: str) -> dict:
            out = run([
                "docker", "run", "--rm", "--name", names["client"], "--user", "1001:1001", "--read-only",
                "--network", "none", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
                "--mount", f"type=volume,src={names['api']},dst=/run/frame-flow-api,readonly",
                "--entrypoint", "python3", args.image, "-c", UDS_CLIENT_RUNNER, mode,
            ]).stdout
            return json.loads(out.strip().splitlines()[-1])

        prod_probe = run_uid1001_client("prod_probe")

        # 在同一常驻容器内用显式 channel_urls 测试接缝启动受控页 UDS 服务（共享同一真实 Chromium + X11 + AT-SPI2）
        spawn_test_uds = (
            "import pathlib, sys, time\n"
            "sys.path.insert(0, '/opt/frame-flow')\n"
            "from scripts.ultra_media_common import TaskLedger\n"
            "from scripts.flow_browser_api import FlowBrowserApiService, FlowBrowserUdsServer\n"
            "from scripts.flow_browser_ui import OfficialFlowUiDriver\n"
            "st_gates = pathlib.Path('/tmp/gates_state'); st_gates.mkdir(parents=True, exist_ok=True)\n"
            "drv_gates = OfficialFlowUiDriver(state_dir=st_gates, media_root=st_gates/'media', channel_urls={'flow_video': 'http://flow-synth-svc:8081/login-wall', 'flow_music': 'http://flow-synth-svc:8081/music-bundle-only'})\n"
            "srv_gates = FlowBrowserUdsServer(socket_path=pathlib.Path('/run/frame-flow-api/gates.sock'), service=FlowBrowserApiService(ledger=TaskLedger(st_gates/'tasks.db'), driver=drv_gates, media_root=st_gates/'media'), socket_mode=0o666)\n"
            "srv_gates.start_background()\n"
            "st_heavy = pathlib.Path('/tmp/heavy_gates_state'); st_heavy.mkdir(parents=True, exist_ok=True)\n"
            "drv_heavy = OfficialFlowUiDriver(state_dir=st_heavy, media_root=st_heavy/'media', channel_urls={'flow_video': 'http://flow-synth-svc:8081/heavy-landing', 'flow_music': 'http://flow-synth-svc:8081/music-bundle-only'})\n"
            "srv_heavy = FlowBrowserUdsServer(socket_path=pathlib.Path('/run/frame-flow-api/heavy_gates.sock'), service=FlowBrowserApiService(ledger=TaskLedger(st_heavy/'tasks.db'), driver=drv_heavy, media_root=st_heavy/'media'), socket_mode=0o666)\n"
            "srv_heavy.start_background()\n"
            "st_zh = pathlib.Path('/tmp/zh_recaptcha_state'); st_zh.mkdir(parents=True, exist_ok=True)\n"
            "drv_zh = OfficialFlowUiDriver(state_dir=st_zh, media_root=st_zh/'media', channel_urls={'flow_video': 'http://flow-synth-svc:8081/video-zh-recaptcha', 'flow_music': 'http://flow-synth-svc:8081/music'})\n"
            "srv_zh = FlowBrowserUdsServer(socket_path=pathlib.Path('/run/frame-flow-api/zh_recaptcha.sock'), service=FlowBrowserApiService(ledger=TaskLedger(st_zh/'tasks.db'), driver=drv_zh, media_root=st_zh/'media'), socket_mode=0o666)\n"
            "srv_zh.start_background()\n"
            "st_e2e = pathlib.Path('/tmp/e2e_state'); st_e2e.mkdir(parents=True, exist_ok=True)\n"
            "drv_e2e = OfficialFlowUiDriver(state_dir=st_e2e, media_root=st_e2e/'media', channel_urls={'flow_video': 'http://flow-synth-svc:8081/video', 'flow_music': 'http://flow-synth-svc:8081/music'})\n"
            "srv_e2e = FlowBrowserUdsServer(socket_path=pathlib.Path('/run/frame-flow-api/synth.sock'), service=FlowBrowserApiService(ledger=TaskLedger(st_e2e/'tasks.db'), driver=drv_e2e, media_root=st_e2e/'media'), socket_mode=0o666)\n"
            "srv_e2e.start_background()\n"
            "time.sleep(300)\n"
        )
        run(["docker", "exec", "-d", names["sidecar"], "python3", "-c", spawn_test_uds])
        wait_for(
            lambda: run(["docker", "exec", names["sidecar"], "test", "-S", "/run/frame-flow-api/synth.sock"], check=False).returncode == 0,
            20,
            "synthetic UDS socket ready",
            0.5,
        )

        gates_res = run_uid1001_client("gates")
        e2e_res = run_uid1001_client("e2e")

        # 真实 Chromium + 原生 GTK3 Open File 对话框同会话连续 2 次不同图片选入端到端回归：核验精确顺序与 0 次 cancel
        native_upload_script = (
            "import binascii, json, pathlib, secrets, shutil, struct, sys, tempfile, time, zlib\n"
            "sys.path.insert(0, '/opt/frame-flow')\n"
            "from scripts.flow_browser_ui import OfficialFlowUiDriver\n"
            "def _chunk(tag, data):\n"
            "    return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', binascii.crc32(tag + data) & 0xFFFFFFFF)\n"
            "def _make_png(rgb):\n"
            "    raw = b''.join(b'\\x00' + rgb * 16 for _ in range(16))\n"
            "    return b'\\x89PNG\\r\\n\\x1a\\n' + _chunk(b'IHDR', struct.pack('>IIBBBBB', 16, 16, 8, 2, 0, 0, 0)) + _chunk(b'IDAT', zlib.compress(raw, 6)) + _chunk(b'IEND', b'')\n"
            "def _find_upload_btn(cur_snap):\n"
            "    btns = [c for c in cur_snap.get('controls', []) if isinstance(c, dict) and c.get('role') in ('button', 'push button') and (str(c.get('name') or '').strip() == 'Upload image' or str(c.get('text') or '').strip() == 'Upload image') and 'enabled' in (c.get('states') or ())]\n"
            "    assert len(btns) == 1, cur_snap\n"
            "    return btns[0]\n"
            "st_dir = pathlib.Path(tempfile.mkdtemp(prefix='smoke-upload-state-', dir='/tmp'))\n"
            "in_dir = pathlib.Path('/var/lib/frame-flow/state/smoke_upload_inputs')\n"
            "in_dir.mkdir(parents=True, exist_ok=True)\n"
            "png1 = in_dir / f'00_reference_{secrets.token_hex(4)}.png'\n"
            "png2 = in_dir / f'01_reference_{secrets.token_hex(4)}.png'\n"
            "png1.write_bytes(_make_png(b'\\x22\\x66\\xaa'))\n"
            "png2.write_bytes(_make_png(b'\\xaa\\x55\\x22'))\n"
            "try:\n"
            "    drv = OfficialFlowUiDriver(state_dir=st_dir / 'state', media_root=st_dir / 'media', channel_urls={'flow_video': 'http://flow-synth-svc:8081/file-upload', 'flow_music': 'http://flow-synth-svc:8081/music'})\n"
            "    cur = drv._navigate_to_channel('flow_video', preserve_if_same_origin=False, not_submitted=True)\n"
            "    picked = []\n"
            "    for png_path in (png1, png2):\n"
            "        cur = drv._trigger_upload_and_select_file(cur, _find_upload_btn(cur), png_path, media_kind='image')\n"
            "        want_text = f'Picked {png_path.name}'\n"
            "        deadline = time.monotonic() + 3.0\n"
            "        while True:\n"
            "            texts = [str(t).strip() for t in cur.get('texts', []) if isinstance(t, str)]\n"
            "            if want_text in texts and not cur.get('file_dialogs'):\n"
            "                picked.append({'file': png_path.name, 'picked_text': want_text})\n"
            "                break\n"
            "            assert time.monotonic() < deadline, {'want': want_text, 'texts': texts, 'file_dialogs': cur.get('file_dialogs')}\n"
            "            time.sleep(0.15)\n"
            "            cur = drv._snapshot(not_submitted=True)\n"
            "    print(json.dumps({'ok': True, 'files': [p['file'] for p in picked], 'picked': picked}))\n"
            "finally:\n"
            "    png1.unlink(missing_ok=True)\n"
            "    png2.unlink(missing_ok=True)\n"
            "    shutil.rmtree(in_dir, ignore_errors=True)\n"
            "    shutil.rmtree(st_dir, ignore_errors=True)\n"
        )
        native_upload_res = json.loads(
            run(["docker", "exec", names["sidecar"], "python3", "-c", native_upload_script]).stdout.strip().splitlines()[-1]
        )

        svc_stats = json.loads(
            run([
                "docker", "exec", names["svc"], "python3", "-c",
                "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8081/stats').read().decode())",
            ]).stdout
        )
        assert svc_stats["video_generate_clicks"] == 1, svc_stats
        assert svc_stats["music_create_clicks"] == 1, svc_stats
        assert svc_stats["zh_recaptcha_generate_clicks"] == 1, svc_stats
        assert svc_stats["wrong_downloads"] == 0, svc_stats
        assert svc_stats["real_video_downloads"] == 1 and svc_stats["real_music_downloads"] == 1, svc_stats
        assert len(native_upload_res["files"]) == 2 and native_upload_res["files"][0] != native_upload_res["files"][1], native_upload_res
        assert svc_stats["file_upload_picked_names"] == native_upload_res["files"], (svc_stats, native_upload_res)
        assert svc_stats["file_upload_picked_counts"] == [1, 1], (svc_stats, native_upload_res)
        assert svc_stats["file_upload_cancels"] == 0, svc_stats
        assert e2e_res["video"]["media_sha256"] == svc_stats["real_mp4_sha256"], (e2e_res, svc_stats)
        assert e2e_res["music"]["media_sha256"] == svc_stats["real_wav_sha256"], (e2e_res, svc_stats)

        procs = json.loads(run(["docker", "exec", names["sidecar"], "python3", "-c", INSPECT_PROCS, PROFILE_DIR]).stdout)
        assert procs["tcp_listeners"] == [] and procs["no_sandbox_flag"] is False and procs["cdp_flag"] is False, procs

        run(["docker", "stop", "-t", "25", names["sidecar"]])
        logs_sc = run(["docker", "logs", names["sidecar"]]).stdout
        exit_sc = run(["docker", "inspect", "-f", "{{.State.ExitCode}}", names["sidecar"]]).stdout.strip()
        assert "chromium exited gracefully via SIGHUP" in logs_sc and exit_sc == "0", logs_sc[-2000:]

        report = {
            "scope": "real_chromium_atspi_uds_synthetic_pages_NOT_google_spend",
            "image": args.image,
            "uid1001_ro_prod_socket_probe": prod_probe,
            "gates": gates_res,
            "e2e": e2e_res,
            "native_file_upload": native_upload_res,
            "synthetic_server_stats": svc_stats,
            "sidecar_procs": procs,
            "ok": True,
        }
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    except BaseException:
        diag = collect_failure_diagnostics([names["sidecar"], names["svc"]])
        print(json.dumps({"failure_diagnostics": diag}, ensure_ascii=False, indent=2), flush=True)
        raise
    finally:
        for key in ("client", "sidecar", "svc"):
            run(["docker", "rm", "-f", names[key]], check=False)
        for vkey in ("vol", "vnc", "api"):
            run(["docker", "volume", "rm", "-f", names[vkey]], check=False)
        run(["docker", "network", "rm", names["net"]], check=False)
        shutil.rmtree(secret_dir, ignore_errors=True)
        leftovers = run(["docker", "ps", "-a", "--filter", f"name={suffix}", "--format", "{{.Names}}"], check=False).stdout.split()
        leftovers += run(["docker", "volume", "ls", "--filter", f"name={suffix}", "--format", "{{.Name}}"], check=False).stdout.split()
        print(json.dumps({"cleanup_leftovers": leftovers}), flush=True)


def main_rfb(args: argparse.Namespace) -> int:
    password = input().strip()
    with connect_rfb(args.target) as sock:
        result = rfb_vnc_auth(sock, password)
        print(json.dumps(result), flush=True)
        if result["auth_ok"] and args.hold > 0:
            sock.settimeout(None)
            deadline = time.monotonic() + args.hold
            while time.monotonic() < deadline:
                if not sock.recv(65536):
                    print(json.dumps({"peer_closed": True}), flush=True)
                    return 0
    return 0 if result["auth_ok"] else 1


def build_arg_parser(env: Mapping[str, str] | None = None) -> argparse.ArgumentParser:
    default_browser_memory = resolve_default_browser_memory(env)
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command")
    r = sub.add_parser("run")
    r.add_argument("--image", default="frame-flow-browser:p0-local")
    r.add_argument("--seccomp", default=str(REPO_ROOT / "docker" / "flow-browser-seccomp.json"))
    r.add_argument("--source-rev", default="")
    r.add_argument("--browser-cpus", default="0.9")
    r.add_argument("--browser-memory", default=default_browser_memory)
    r.add_argument("--service-cpus", default="0.1")
    r.add_argument("--checkpoint-dir")
    r.add_argument("--checkpoint-timeout", type=float, default=900)
    u = sub.add_parser("run-uds-ui", help="Real Chromium + AT-SPI2 + UDS E2E verification on self-controlled pages")
    u.add_argument("--image", default="frame-flow-browser:p0-local")
    u.add_argument("--seccomp", default=str(REPO_ROOT / "docker" / "flow-browser-seccomp.json"))
    u.add_argument("--browser-cpus", default="0.8")
    u.add_argument("--browser-memory", default=default_browser_memory)
    a = sub.add_parser("rfb-auth", help="RFB VncAuth client: password on stdin; target unix:/path or host:port")
    a.add_argument("target")
    a.add_argument("--hold", type=float, default=0, help="Keep the authenticated connection open for N seconds")
    return parser


def main() -> int:
    parser = build_arg_parser()
    args = parser.parse_args()
    if args.command == "rfb-auth":
        return main_rfb(args)
    if args.command == "run-uds-ui":
        return main_uds_ui(args)
    if args.command is None:
        args = parser.parse_args(["run"])
    return main_run(args)


if __name__ == "__main__":
    raise SystemExit(main())
