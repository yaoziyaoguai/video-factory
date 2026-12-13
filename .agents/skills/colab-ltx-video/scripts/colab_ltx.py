#!/usr/bin/env python3
"""Colab CLI orchestrator & controlled Frame `MediaExecutionPort` executor for LTX-2.5 Distilled.

Supports two execution surfaces sharing the same SQLite ownership ledger:
1. Web Native Port Lifecycle (`submit`, `query`, `cancel`, `release-batch`, `preflight`):
   - Persists local `attempt_id` + `request_identity` + `session_name` BEFORE GPU allocation.
   - Uses an isolated `colab-sessions.json` (`0600`) and enforces strict runtime ownership:
     NEVER adopts `[?]` anonymous sessions, NEVER unassigns `[?]` endpoints, NEVER runs prefix
     or `--all` stops on the web path, and verifies `endpoint == confirmed_endpoint` before
     `exec` / `download` / `stop`.
   - Reconciles interrupted allocations via `colab-sessions.json` without ever re-allocating a
     second GPU for the same `attempt_id`.
   - Supports same-batch multi-shot warm reuse (`--batch-id <runId>`) keeping LTX-2.5 weights
     loaded in GPU/CPU-offload memory across shots in the same approved batch while keeping
     every shot individually recoverable and releasing the GPU on final shot, failure, or cancel.
2. Manual CLI (`run`, `recover`, `plan-cu`, `benchmark-compare`, `cleanup`):
   - Preserves developer CLI workflows and zero-CU capacity/benchmark analysis.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import math
import os
import pathlib
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from http import HTTPStatus
from typing import Any

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from ultra_media_common import (  # noqa: E402
    DEFAULT_STATE_DIR,
    FrameClient,
    MediaValidationError,
    TaskLedger,
    canonical_json,
    load_saved_credentials,
    make_idempotency_key,
    make_task_id,
    sha256_file,
    utc_now_iso,
    verify_media_file,
)

WORKER_SCRIPT = SCRIPT_DIR / "ltx25_remote_worker.py"
DEFAULT_WEB_MODEL_REVISION = "69ecadd4932572caf956135d41cbcdbd697aa442"
BENCHMARK_UPSTREAM_COMMIT = "c3a7efb18256cba2d76cc32f5b47811d7c9ad642"
LTX_WEIGHT_FILE_COUNT = 5
DEFAULT_DRIVE_CACHE_ROOT = "/content/drive/MyDrive/video-factory-cache/ltx-2.5"

PRESETS: dict[str, dict[str, Any]] = {
    "720p": {
        "16:9": {"gen_w": 1280, "gen_h": 704, "out_w": 1280, "out_h": 720},
        "9:16": {"gen_w": 704, "gen_h": 1280, "out_w": 720, "out_h": 1280},
        "default_gpu": "T4",
    },
    "1080p": {
        "16:9": {"gen_w": 1920, "gen_h": 1088, "out_w": 1920, "out_h": 1080},
        "9:16": {"gen_w": 1088, "gen_h": 1920, "out_w": 1080, "out_h": 1920},
        "default_gpu": "L4",
    },
}

CU_RATES_PER_HOUR: dict[str, float] = {
    "T4": 1.55,
    "L4": 4.20,
    "G4": 8.50,
    "A100": 11.80,
    "H100": 26.50,
}

ENDPOINT_RE = re.compile(r"^\[(?P<name>[^\]]+)\]\s+(?P<endpoint>\S+)\s+\|\s+Hardware:\s+(?P<hw>\S+)")
USAGE_BALANCE_RE = re.compile(
    r"^\s*(?:\[colab\]\s*)?(?:current balance|available balance|balance)\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:compute units|cu)\b",
    re.IGNORECASE | re.MULTILINE,
)

BATCH_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS colab_batches (
    batch_id TEXT PRIMARY KEY,
    session_name TEXT NOT NULL,
    confirmed_endpoint TEXT,
    gpu TEXT,
    daemon_dir TEXT NOT NULL,
    model_revision TEXT NOT NULL,
    mount_drive INTEGER NOT NULL DEFAULT 0,
    cache_dir TEXT NOT NULL,
    vae_variant TEXT NOT NULL DEFAULT 'conv',
    quantization TEXT NOT NULL DEFAULT 'fp8-cast',
    offload TEXT NOT NULL DEFAULT 'auto',
    status TEXT NOT NULL,
    total_shots INTEGER NOT NULL DEFAULT 1,
    completed_shots INTEGER NOT NULL DEFAULT 0,
    usage_before_cu REAL,
    alloc_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

# 历史 CLI / 旧账本缺省质量字段时的冻结语义，确保旧任务按原语义重放且禁止被静默改写。
HISTORICAL_REQUEST_QUALITY_DEFAULTS: dict[str, str] = {
    "vae_variant": "conv",
    "quantization": "fp8-cast",
    "offload": "auto",
}
OBSERVED_VAE_VARIANTS: tuple[str, ...] = ("conv", "diff")
OBSERVED_QUANTIZATIONS: tuple[str, ...] = ("fp8-cast", "fp8-scaled-mm", "none")

# 仅从本次 `colab new` 终端异常提取白名单状态码/方法/超时；绝不扫任意日志或保存 stderr/URL/凭据原文。
ALLOWED_ASSIGN_HTTP_STATUSES: frozenset[int] = frozenset({400, 401, 403, 404, 408, 412, 429, 500, 502, 503, 504})
_HTTP_PHRASE_TO_STATUS: dict[str, int] = {
    HTTPStatus(code).phrase.casefold(): code for code in ALLOWED_ASSIGN_HTTP_STATUSES
}
_TERMINAL_EXC_HEAD_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Timeout):")
_ASSIGN_ENDPOINT_PATTERN = (
    r"https://(?:colab\.research\.google\.com/tun/m/assign|colaboratory\.googleapis\.com/v1beta/runtimes)"
    r"(?:[/?#]\S*)?"
)
_COLAB_REQUEST_ERR_RE = re.compile(
    rf"^ColabRequestError:\s+Failed to issue request\s+(?P<method>GET|POST)\s+"
    rf"{_ASSIGN_ENDPOINT_PATTERN}:\s+(?P<phrase>[A-Za-z][A-Za-z \-]{{1,40}})(?:\s*\(|$)",
    re.IGNORECASE,
)
_STANDARD_HTTP_ERR_RE = re.compile(
    rf"^(?:requests\.exceptions\.)?HTTPError:\s+(?P<code>\d{{3}})\s+(?:Client|Server)\s+Error:\s+"
    rf"(?P<phrase>[A-Za-z][A-Za-z \-]{{1,40}})\s+for\s+url:\s+{_ASSIGN_ENDPOINT_PATTERN}$",
    re.IGNORECASE,
)
_TIMEOUT_EXC_RE = re.compile(r"^(?:requests\.exceptions\.)?(?:ReadTimeout|ConnectTimeout|TimeoutError):")


def _terminal_exception_text(stderr: str) -> str:
    """只截取 stderr 末尾单一终端异常块并展开 Rich 80 列折行，忽略其它日志行。"""
    lines = [line for line in stderr.replace("\r\n", "\n").splitlines()]
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines:
        return ""
    start: int | None = None
    for idx in range(len(lines) - 1, max(-1, len(lines) - 13), -1):
        line = lines[idx]
        if not line.strip() or line.lstrip().startswith(("╰", "│", "╭", "Traceback (", 'File "')):
            break
        if _TERMINAL_EXC_HEAD_RE.match(line):
            start = idx
            break
    if start is None:
        return ""
    joined = lines[start]
    for nxt in lines[start + 1 :]:
        in_url = "https://" in joined and " " not in joined[joined.rfind("https://") :]
        if joined.endswith(" ") or (in_url and not joined.endswith(":")) or (
            joined.endswith(":") and (nxt.startswith("/") or (bool(nxt) and nxt[0].isdigit()))
        ):
            joined += nxt
        else:
            joined += " " + nxt.lstrip()
    return joined.strip()


def extract_allocation_boundary_diagnostic(
    exc: "ColabCommandError",
    *,
    gpu: str | None = None,
) -> dict[str, Any]:
    """在子进程异常边界一次性解析允许的机型、状态码、方法与超时；无法确定即省略。"""
    terminal = _terminal_exception_text(exc.stderr)
    diag: dict[str, Any] = {"timed_out": exc.timed_out or bool(_TIMEOUT_EXC_RE.match(terminal))}
    if gpu in CU_RATES_PER_HOUR:
        diag["gpu"] = gpu

    m = _COLAB_REQUEST_ERR_RE.match(terminal)
    if m:
        code = _HTTP_PHRASE_TO_STATUS.get(m.group("phrase").strip().casefold())
        if code is not None:
            diag["http_status"] = code
            diag["http_method"] = m.group("method").upper()
            return diag

    hm = _STANDARD_HTTP_ERR_RE.match(terminal)
    if hm:
        code = int(hm.group("code"))
        if code in ALLOWED_ASSIGN_HTTP_STATUSES and hm.group("phrase").strip().casefold() == HTTPStatus(code).phrase.casefold():
            diag["http_status"] = code
    return diag


def format_allocation_unconfirmed_message(
    meta: dict[str, Any],
    allocation_error: dict[str, Any] | None = None,
) -> str:
    """仅由已解析的边界诊断与已知拒卡组装说明，永不拼接原始 stderr。"""
    diag = allocation_error if allocation_error is not None else meta.get("allocation_error")
    refusal_parts = [
        f"{item['gpu']}（{'400' if item['reason'] == 'accelerator_rejected' else '412'}）"
        for item in meta.get("allocation_refusals", ())
        if item["reason"] in ("accelerator_rejected", "allocation_precondition_failed")
    ]
    detail_parts: list[str] = []
    if diag:
        gpu_prefix = f"{diag['gpu']} " if "gpu" in diag else ""
        if "http_status" in diag:
            method_part = f" {diag['http_method']} " if "http_method" in diag else ""
            detail_parts.append(f"{gpu_prefix}分配{method_part}返回 HTTP {diag['http_status']}")
        elif diag["timed_out"]:
            detail_parts.append(f"{gpu_prefix}分配超时")
        elif gpu_prefix:
            detail_parts.append(f"{diag['gpu']} 分配在收到确认回执前中断")
    if refusal_parts:
        detail_parts.append("此前拒卡：" + "、".join(refusal_parts))
    if detail_parts:
        return (
            f"Colab GPU 分配结果未确认（{'；'.join(detail_parts)}），"
            "隔离会话库中无该任务的已确认实例；按零重复分配与严格归属策略不重发分配，也不接管匿名会话。"
        )
    return (
        "Colab GPU 分配在收到确认回执前中断，隔离会话库中无该任务的已确认实例；"
        "按零重复分配与严格归属策略不重发分配，也不接管匿名会话。"
    )


class ColabCommandError(RuntimeError):
    def __init__(
        self,
        cmd: list[str],
        returncode: int,
        stdout: str,
        stderr: str,
        timed_out: bool = False,
        allocation_diagnostic: dict[str, Any] | None = None,
    ) -> None:
        msg = (
            f"Colab command timed out: {' '.join(cmd)}"
            if timed_out
            else f"Colab command failed (exit {returncode}): {' '.join(cmd)}\n{(stderr or stdout).strip()[-600:]}"
        )
        super().__init__(msg)
        self.cmd = cmd
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        self.timed_out = timed_out
        self.allocation_diagnostic = allocation_diagnostic


class ColabOwnershipError(RuntimeError):
    """Raised when an operation attempts to touch a runtime whose ownership cannot be proven."""


class ColabAllocationRefused(RuntimeError):
    """Every attempted accelerator was explicitly denied before assignment."""


class ColabBatchDaemonExited(RuntimeError):
    """The owned batch runtime is still live but its worker has exited."""


class ColabDriveMountError(RuntimeError):
    """The opted-in Drive volume could not be mounted without interactive consent."""


def ensure_batch_schema(db_path: pathlib.Path) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(str(db_path), timeout=30.0, isolation_level=None)) as conn:
        # 快速只读路径：表与质量列均已就绪时直接返回，避免正常读/查询每次抢写锁。
        existing_cols = {row[1] for row in conn.execute("PRAGMA table_info(colab_batches)").fetchall()}
        if existing_cols and all(col in existing_cols for col in HISTORICAL_REQUEST_QUALITY_DEFAULTS):
            return
        # 仅在建表或缺失迁移列时以 BEGIN IMMEDIATE 串行化「复检列 + DDL 变更」，由标准 sqlite3 上下文负责提交/回滚。
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(BATCH_TABLE_SQL)
            existing_cols = {row[1] for row in conn.execute("PRAGMA table_info(colab_batches)").fetchall()}
            for col, default in HISTORICAL_REQUEST_QUALITY_DEFAULTS.items():
                if col not in existing_cols:
                    conn.execute(f"ALTER TABLE colab_batches ADD COLUMN {col} TEXT NOT NULL DEFAULT '{default}'")


def batch_policy_matches(
    row: sqlite3.Row,
    *,
    model_revision: str,
    mount_drive: bool,
    cache_dir: str,
    total_shots: int,
    vae_variant: str,
    quantization: str,
    offload: str,
) -> bool:
    return (
        row["model_revision"],
        bool(row["mount_drive"]),
        row["cache_dir"],
        row["total_shots"],
        row["vae_variant"],
        row["quantization"],
        row["offload"],
    ) == (
        model_revision,
        mount_drive,
        cache_dir,
        total_shots,
        vae_variant,
        quantization,
        offload,
    )


def parse_observed_cu_balance(usage_text: str | None) -> float | None:
    match = USAGE_BALANCE_RE.search(usage_text) if usage_text else None
    return float(match[1]) if match else None


def read_hf_token_secure(args: argparse.Namespace) -> str:
    if getattr(args, "hf_token_stdin", False):
        token = sys.stdin.read().strip()
        if token:
            return token
    if getattr(args, "hf_token", None):
        return str(args.hf_token).strip()
    env_tok = os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN")
    if env_tok:
        return env_tok.strip()
    saved = load_saved_credentials()
    if saved.get("HF_TOKEN"):
        return str(saved["HF_TOKEN"]).strip()
    hf_token_file = pathlib.Path(
        os.environ.get("HF_TOKEN_PATH")
        or (pathlib.Path(os.environ.get("HF_HOME", "~/.cache/huggingface")).expanduser() / "token")
    ).expanduser()
    if hf_token_file.is_file():
        return hf_token_file.read_text(encoding="utf-8").strip()
    return ""


class ColabCliDriver:
    """Controlled wrapper around `google-colab-cli` (`colab`) with strict ownership checks."""

    def __init__(
        self,
        *,
        colab_bin: str | None = None,
        auth_mode: str | None = None,
        config_path: str | pathlib.Path | None = None,
    ) -> None:
        self.drive_mount_ms: int | None = None
        raw_bin = colab_bin or os.environ.get("COLAB_CLI_BIN") or "colab"
        self.base_argv = shlex.split(raw_bin)
        if not shutil.which(self.base_argv[0]) and not pathlib.Path(self.base_argv[0]).is_file():
            uvx = shutil.which("uvx")
            if raw_bin == "colab" and uvx:
                self.base_argv = [uvx, "--from", "google-colab-cli", "colab"]
        self.auth_mode = auth_mode or os.environ.get("COLAB_CLI_AUTH")
        self.config_path = str(config_path) if config_path else os.environ.get("COLAB_CLI_CONFIG")
        if self.config_path:
            cfg_p = pathlib.Path(self.config_path)
            cfg_p.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.chmod(cfg_p.parent, 0o700)
            except OSError:
                pass

    def binary_exists(self) -> bool:
        exe = self.base_argv[0]
        return bool(shutil.which(exe) or pathlib.Path(exe).is_file())

    def _argv(self, args: list[str]) -> list[str]:
        cmd = list(self.base_argv)
        if self.auth_mode:
            cmd.extend(["--auth", self.auth_mode])
        if self.config_path:
            cmd.extend(["--config", self.config_path])
        cmd.extend(args)
        return cmd

    def run(
        self,
        args: list[str],
        *,
        timeout_s: float = 300.0,
        check: bool = True,
        extra_env: dict[str, str] | None = None,
        stream: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        cmd = self._argv(args)
        run_env = {**os.environ, **(extra_env or {})}
        if args and args[0] == "exec":
            # 北京实测 WebSocket 握手可达 15 秒，超过 Jupyter 默认的 10 秒会让连接线程在解释器退出时挂起。
            run_env.setdefault("REQUEST_TIMEOUT", "45")
        if not stream:
            try:
                proc = subprocess.run(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    env=run_env,
                    timeout=timeout_s,
                    check=False,
                )
            except FileNotFoundError as exc:
                raise ColabCommandError(
                    cmd,
                    127,
                    "",
                    f"Executable '{cmd[0]}' not found. Install via `uv tool install google-colab-cli`.",
                ) from exc
            except subprocess.TimeoutExpired as exc:
                raise ColabCommandError(
                    cmd,
                    124,
                    (exc.stdout or "") if isinstance(exc.stdout, str) else "",
                    (exc.stderr or "") if isinstance(exc.stderr, str) else "",
                    timed_out=True,
                ) from exc
            if check and proc.returncode != 0:
                raise ColabCommandError(cmd, proc.returncode, proc.stdout, proc.stderr)
            return proc

        try:
            popen = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
                env=run_env,
            )
        except FileNotFoundError as exc:
            raise ColabCommandError(
                cmd,
                127,
                "",
                f"Executable '{cmd[0]}' not found. Install via `uv tool install google-colab-cli`.",
            ) from exc

        out_chunks: list[str] = []
        err_chunks: list[str] = []

        def _pump(pipe: Any, sink: list[str]) -> None:
            try:
                for line in iter(pipe.readline, ""):
                    sink.append(line)
                    sys.stderr.write(line)
                    sys.stderr.flush()
            finally:
                pipe.close()

        t_out = threading.Thread(target=_pump, args=(popen.stdout, out_chunks), daemon=True)
        t_err = threading.Thread(target=_pump, args=(popen.stderr, err_chunks), daemon=True)
        t_out.start()
        t_err.start()
        try:
            rc = popen.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired as exc:
            popen.kill()
            t_out.join(timeout=2.0)
            t_err.join(timeout=2.0)
            raise ColabCommandError(
                cmd,
                124,
                "".join(out_chunks),
                "".join(err_chunks),
                timed_out=True,
            ) from exc
        t_out.join(timeout=5.0)
        t_err.join(timeout=5.0)
        completed = subprocess.CompletedProcess(cmd, rc, "".join(out_chunks), "".join(err_chunks))
        if check and rc != 0:
            raise ColabCommandError(cmd, rc, completed.stdout, completed.stderr)
        return completed

    def list_sessions(self) -> list[dict[str, str]]:
        proc = self.run(["sessions"], timeout_s=60.0, check=True)
        found: list[dict[str, str]] = []
        for line in proc.stdout.splitlines():
            match = ENDPOINT_RE.match(line.strip())
            if match:
                found.append(match.groupdict())
        return found

    def local_store_entry(self, session_name: str) -> dict[str, Any] | None:
        """Inspect isolated `colab-sessions.json` for an exact named session (never `[?]`)."""
        if not session_name or session_name == "?" or not self.config_path:
            return None
        cfg_file = pathlib.Path(self.config_path)
        if not cfg_file.is_file():
            return None
        try:
            raw = json.loads(cfg_file.read_text(encoding="utf-8"))
        except ValueError:
            return None
        if not isinstance(raw, dict):
            return None
        sessions_map = raw.get("sessions") if isinstance(raw.get("sessions"), dict) else raw
        entry = sessions_map.get(session_name)
        if isinstance(entry, dict) and entry.get("endpoint"):
            return entry
        return None

    def owned_session_info(
        self,
        session_name: str,
        *,
        expected_endpoint: str | None = None,
    ) -> dict[str, str] | None:
        """Resolve an active session ONLY when named `session_name` (`!= '?'`) and matching `expected_endpoint`."""
        if not session_name or session_name == "?":
            return None
        proc = self.run(["status", "-s", session_name], timeout_s=60.0, check=False)
        candidate: dict[str, str] | None = None
        for line in proc.stdout.splitlines():
            match = ENDPOINT_RE.match(line.strip())
            if match and match.group("name") == session_name:
                candidate = match.groupdict()
                break
        if candidate is None:
            live = self.list_sessions()
            candidate = next((item for item in live if item["name"] == session_name), None)
            if candidate is None and expected_endpoint and any(item["endpoint"] == expected_endpoint for item in live):
                raise ColabOwnershipError("Confirmed endpoint is still active without its owned session name.")
        if candidate is None:
            return None
        if expected_endpoint and candidate["endpoint"] != expected_endpoint:
            raise ColabOwnershipError(
                f"Session {session_name!r} endpoint mismatch: expected {expected_endpoint!r}, "
                f"found {candidate['endpoint']!r}. Refusing cross-session access."
            )
        return candidate

    def query_usage_cu(self) -> float | None:
        try:
            proc = self.run(["usage"], timeout_s=15.0, check=False)
        except ColabCommandError:
            return None
        return parse_observed_cu_balance(proc.stdout) if proc.returncode == 0 else None

    def stop_owned_session(
        self,
        session_name: str,
        confirmed_endpoint: str,
    ) -> dict[str, Any]:
        """Stop ONLY `(session_name, confirmed_endpoint)` — never `[?]` or other sessions."""
        if not session_name or session_name == "?" or not confirmed_endpoint:
            raise ColabOwnershipError(
                f"Refusing to stop session without provable ownership: "
                f"session={session_name!r}, endpoint={confirmed_endpoint!r}"
            )
        t0 = time.monotonic()
        live = self.list_sessions()
        matching = [s for s in live if s["name"] == session_name]
        if matching and matching[0]["endpoint"] != confirmed_endpoint:
            raise ColabOwnershipError(
                f"Refusing to stop {session_name!r}: live endpoint {matching[0]['endpoint']!r} "
                f"!= confirmed endpoint {confirmed_endpoint!r}"
            )
        if not matching:
            if any(s["endpoint"] == confirmed_endpoint for s in live):
                raise ColabOwnershipError("Confirmed endpoint is still active without its owned session name.")
            return {
                "session_name": session_name,
                "confirmed_endpoint": confirmed_endpoint,
                "runtime_cleaned": True,
                "stop_attempts": 0,
                "release_ms": int(round((time.monotonic() - t0) * 1000)),
                "error": None,
            }

        attempts = 0
        last_err: str | None = None
        for attempts in range(1, 4):
            proc = self.run(["stop", "-s", session_name], timeout_s=90.0, check=False)
            if proc.returncode == 0:
                break
            combined = f"{proc.stdout}\n{proc.stderr}".lower()
            if "not found" in combined or "no active sessions" in combined or "does not exist" in combined:
                break
            last_err = (proc.stderr or proc.stdout).strip()
            time.sleep(1.5 * attempts)

        after = self.list_sessions()
        still_alive = [
            s
            for s in after
            if s["name"] == session_name or s["endpoint"] == confirmed_endpoint
        ]
        cleaned = len(still_alive) == 0
        return {
            "session_name": session_name,
            "confirmed_endpoint": confirmed_endpoint,
            "runtime_cleaned": cleaned,
            "stop_attempts": attempts,
            "release_ms": int(round((time.monotonic() - t0) * 1000)),
            "error": None if cleaned else (last_err or "Owned endpoint still visible in `colab sessions`"),
        }


def gpu_candidates_for(args: argparse.Namespace, default: list[str]) -> list[str]:
    if args.gpu_fallbacks is None:
        return [args.gpu] if args.gpu else default
    primary = args.gpu if args.gpu else default[0]
    candidates = list(dict.fromkeys([primary, *(item.strip().upper() for item in args.gpu_fallbacks.split(",") if item.strip())]))
    if any(gpu not in CU_RATES_PER_HOUR for gpu in candidates):
        raise ValueError(f"Unsupported Colab GPU list: {candidates}")
    return candidates


def web_cache_dir(args: argparse.Namespace) -> str:
    if not args.mount_drive:
        return "/content/models/ltx-2.5"
    root = pathlib.PurePosixPath(args.drive_cache_dir)
    if not root.is_relative_to("/content/drive/MyDrive") or ".." in root.parts:
        raise ValueError("Drive 权重目录必须位于 /content/drive/MyDrive 内。")
    if args.legacy_drive_cache_path:
        return str(root)
    if not re.fullmatch(r"[0-9a-f]{40}", args.model_revision):
        raise ValueError("版本化 Drive 缓存需要固定的 40 位 Hugging Face 模型提交 SHA。")
    return str(root)


def snap_frames(duration_sec: float, fps: float) -> int:
    raw = max(9, round(duration_sec * fps))
    k = max(1, math.ceil((raw - 1) / 8))
    return 8 * k + 1


def make_provider_task_id(session_name: str, endpoint: str, attempt_id: str) -> str:
    return f"colab:{session_name}:{endpoint}:{attempt_id}"


def parse_provider_task_id(provider_task_id: str | None) -> tuple[str | None, str | None, str | None]:
    if not provider_task_id or not provider_task_id.startswith("colab:"):
        return None, None, None
    parts = provider_task_id.split(":", 3)
    if len(parts) != 4:
        return None, None, None
    return parts[1] or None, parts[2] or None, parts[3] or None


def sanitize_session_slug(raw: str, prefix: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", raw).strip("-").lower()
    if len(slug) > 20:
        # Keep deterministic tail + short hash so two long IDs never collide
        digest = make_idempotency_key("sess", {"id": raw}).split(":")[-1][:6]
        slug = f"{slug[-12:]}-{digest}"
    return f"{prefix}-{slug or 'job'}"


def resolve_web_driver_and_ledger(args: argparse.Namespace) -> tuple[pathlib.Path, TaskLedger, ColabCliDriver]:
    state_root = (
        pathlib.Path(args.state_dir).expanduser().resolve() if args.state_dir else DEFAULT_STATE_DIR
    )
    state_root.mkdir(parents=True, exist_ok=True)
    db_path = state_root / "tasks.db"
    ensure_batch_schema(db_path)
    ledger = TaskLedger(db_path)
    cfg_path = args.colab_config or str(state_root / "colab-sessions.json")
    driver = ColabCliDriver(
        colab_bin=args.colab_bin,
        auth_mode=args.colab_auth,
        config_path=cfg_path,
    )
    return state_root, ledger, driver


def precheck_colab_ready(
    driver: ColabCliDriver,
    *,
    hf_token: str,
    mount_drive: bool,
) -> dict[str, Any]:
    """Zero-CU preflight check before attempting any GPU allocation."""
    if not driver.binary_exists():
        return {
            "ready": False,
            "error_code": "COLAB_CLI_MISSING",
            "message": "未检测到 `colab` CLI 可执行文件（请安装 google-colab-cli）。",
        }
    if not hf_token and not mount_drive:
        return {
            "ready": False,
            "error_code": "HF_TOKEN_MISSING",
            "message": "缺少 Hugging Face 读取令牌（HF_TOKEN），且未启用已缓存的 Google Drive 权重目录。",
        }
    try:
        sessions = driver.list_sessions()
    except ColabCommandError:
        return {
            "ready": False,
            "error_code": "COLAB_AUTH_UNAVAILABLE",
            "message": "Colab CLI 未授权或连接失败；请在 Frame 服务器完成同账号 OAuth 并核对网络。",
        }
    usage_before = driver.query_usage_cu()
    return {
        "ready": True,
        "active_sessions_count": len(sessions),
        "usage_before_cu": usage_before,
        **({"drive_mount": "not_checked"} if mount_drive else {}),
    }


def reconcile_interrupted_allocation(
    driver: ColabCliDriver,
    ledger: TaskLedger,
    task: dict[str, Any],
    *,
    allocation_error: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """If a process crashed during `colab new`, inspect isolated `colab-sessions.json` once.

    NEVER adopts `[?]` sessions and NEVER calls `colab new` again for this attempt.
    """
    meta = dict(task.get("external_meta") or {})
    if meta.get("confirmed_endpoint"):
        return task
    session_name = str(meta.get("session_name") or "")
    if not session_name or session_name == "?":
        return task

    local_entry = driver.local_store_entry(session_name)
    confirmed_ep = local_entry["endpoint"] if local_entry is not None else None
    confirmed_hw = local_entry.get("accelerator") if local_entry is not None else meta.get("gpu")
    if meta.get("batch_id"):
        with closing(sqlite3.connect(ledger.db_path)) as conn:
            owned = conn.execute("SELECT confirmed_endpoint,gpu FROM colab_batches WHERE batch_id=? AND session_name=?",
                                 (meta["batch_id"], session_name)).fetchone()
        if owned and owned[0]:
            if confirmed_ep and confirmed_ep != owned[0]:
                raise ColabOwnershipError("CLI and batch ledger disagree about the owner endpoint.")
            confirmed_ep, confirmed_hw = owned

    if confirmed_ep:
        provider_tid = make_provider_task_id(session_name, confirmed_ep, task["task_id"])
        return ledger.update(
            task["task_id"],
            status="submitted" if meta.get("job_launched") else "allocated_unlaunched",
            external_id=provider_tid,
            meta_patch={
                "confirmed_endpoint": confirmed_ep,
                "gpu": confirmed_hw,
                "reconciled_from_local_store": True,
            },
        )

    if task["status"] == "allocation_unconfirmed":
        return task
    diag = allocation_error if allocation_error is not None else meta.get("allocation_error")
    meta_patch: dict[str, Any] = {"allocation_reconciled_at": utc_now_iso()}
    if diag is not None:
        meta_patch["allocation_error"] = diag
    return ledger.update(
        task["task_id"],
        status="allocation_unconfirmed",
        meta_patch=meta_patch,
        error=format_allocation_unconfirmed_message(meta, diag),
    )


def _allocation_unconfirmed_response(task: dict[str, Any]) -> dict[str, Any]:
    meta = task["external_meta"]
    diag = meta.get("allocation_error")
    partial_usage = build_partial_gpu_usage(task)
    return {
        "ok": True,
        "state": "unknown",
        "attemptId": task["task_id"],
        "providerTaskId": task["external_id"],
        "stableUnknown": True,
        "message": task["error"] if task["error"] is not None else format_allocation_unconfirmed_message(meta, diag),
        **({"allocationError": diag} if diag else {}),
        **({"usage": partial_usage} if partial_usage else {}),
    }


def drive_weight_cache_evidence(remote: dict[str, Any], policy: dict[str, Any] | None) -> dict[str, Any] | None:
    report = remote.get("weight_cache_report")
    if not isinstance(report, dict) or report.get("is_drive_cache") is not True:
        return None
    cache_dir, revision_dir = report.get("cache_dir"), report.get("revision_cache_dir")
    revision = report.get("resolved_revision")
    reused, downloaded = report.get("reused_count"), report.get("downloaded_count")
    if (not isinstance(cache_dir, str) or not isinstance(revision_dir, str)
            or not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision)
            or not str(remote.get("model_revision", "")).endswith("@" + revision)
            or type(reused) is not int or type(downloaded) is not int
            or min(reused, downloaded) < 0 or reused + downloaded != LTX_WEIGHT_FILE_COUNT):
        return None
    root = pathlib.PurePosixPath(cache_dir)
    if (not root.is_relative_to("/content/drive/MyDrive") or ".." in root.parts
            or pathlib.PurePosixPath(revision_dir) != root / "revisions" / revision):
        return None
    if policy is not None and (not policy["mount_drive"] or root != pathlib.PurePosixPath(policy["cache_dir"])):
        return None
    return {"resolvedRevision": revision, "reusedFiles": reused, "downloadedFiles": downloaded}


def _positive_finite_gib(value: Any) -> float | None:
    if type(value) in (int, float) and math.isfinite(value) and value > 0:
        return round(float(value), 2)
    return None


def build_usage_summary(
    task: dict[str, Any], *, facts: dict[str, Any] | None = None, remote_meta: dict[str, Any] | None = None,
    release_ms: int | None = None, observed_delta: float | None = None,
) -> dict[str, Any]:
    meta = task["external_meta"]
    remote = remote_meta if remote_meta is not None else meta.get("remote_meta") or {}
    media = facts if facts is not None else meta.get("media_facts") or {}
    raw_stages = remote.get("stage_timings_ms") or meta.get("stage_timings_ms") or {}
    timings: dict[str, int] = {}
    for key in ("envSetupMs", "weightFetchMs", "modelLoadMs", "inferenceMs", "encodeTransferMs"):
        value = raw_stages.get(key)
        if type(value) is int and 0 <= value <= 9007199254740991:
            timings["encodeMs" if key == "encodeTransferMs" else key] = value
    for key, source in (("queueAllocMs", "queue_alloc_ms"), ("runtimeSetupMs", "runtime_setup_ms"),
                        ("driveMountMs", "drive_mount_ms"), ("downloadMs", "download_ms"), ("releaseMs", "release_ms")):
        value = release_ms if key == "releaseMs" and release_ms is not None else meta.get(source)
        if type(value) is int and 0 <= value <= 9007199254740991:
            timings[key] = value
    evidence: dict[str, Any] = {}
    policy = task["request"].get("execution")
    if policy is not None:
        evidence["requestedGpu"] = policy["gpu_candidates"][0]
    gpu = meta.get("gpu")
    if gpu in CU_RATES_PER_HOUR:
        evidence["assignedGpu"] = gpu
    if meta.get("allocation_refusals"):
        evidence["refusals"] = meta["allocation_refusals"]
    if "driveMountMs" in timings:
        evidence["driveMounted"] = True
    if type(remote.get("warm_reuse")) is bool:
        evidence["warmReuse"] = remote["warm_reuse"]
    elif isinstance(remote.get("memory_reuse_evidence"), dict) and type(remote["memory_reuse_evidence"].get("proved_memory_reuse")) is bool:
        evidence["warmReuse"] = remote["memory_reuse_evidence"]["proved_memory_reuse"]
    elif remote.get("cache_source") == "warm_memory":
        evidence["warmReuse"] = True
    gpu_name = remote.get("gpu_name") or meta.get("gpu_name")
    if meta.get("sample_replay") or remote.get("mock_mode") is True or (gpu_name and re.search(r"mock|simulat", gpu_name, re.I)):
        evidence["measurementSource"] = "offline_fixture"
    elif (type(gpu_name) is str and gpu_name and remote.get("upstream_code_commit") == BENCHMARK_UPSTREAM_COMMIT
          and re.fullmatch(r"\d+\.\d+", str(remote.get("sm_capability")))):
        evidence["measurementSource"] = "remote_worker"
        if remote.get("failed") is not True:
            observed_vae = remote.get("vae_variant")
            if type(observed_vae) is str and observed_vae in OBSERVED_VAE_VARIANTS:
                evidence["vaeVariant"] = observed_vae
            observed_quant = remote.get("quantization")
            if type(observed_quant) is str and observed_quant in OBSERVED_QUANTIZATIONS:
                evidence["quantization"] = observed_quant
            # 远端 worker 的 vram_gb 实为 props.total_memory / 1024**3（二进制 GiB），直接映射不做二次换算。
            observed_vram_gib = _positive_finite_gib(remote.get("vram_gb"))
            if observed_vram_gib is not None:
                evidence["vramGiB"] = observed_vram_gib
            observed_host_ram_gib = _positive_finite_gib(remote.get("host_ram_total_gib"))
            if observed_host_ram_gib is not None:
                evidence["hostRamTotalGiB"] = observed_host_ram_gib
    if meta.get("batch_id"):
        evidence["batchSize"] = meta["batch_total_shots"]
    endpoint = meta.get("confirmed_endpoint")
    if endpoint and "runtime_cleaned" in meta and not meta.get("sample_replay"):
        evidence["runtimeReleased"] = meta["runtime_cleaned"]
    cache_source = remote.get("cache_source") or meta.get("cache_source")
    if (cache_source in ("drive_cache", "drive_download") and evidence.get("driveMounted") is True
            and evidence.get("measurementSource") == "remote_worker"):
        cache = drive_weight_cache_evidence(remote, policy)
        if cache is not None:
            evidence["driveWeightCache"] = cache
            if cache["downloadedFiles"] > 0:
                cache_source = "drive_download"
    usage: dict[str, Any] = {"externalUnit": "colab_cu"}
    if evidence:
        usage["colab"] = evidence
    if timings:
        usage["stageTimingsMs"] = timings
    for key, value in (
        ("accelerator", gpu_name),
        ("modelRevision", remote.get("model_revision") or meta.get("model_revision")),
        ("cacheSource", cache_source), ("providerReceiptId", endpoint), ("resolution", task["request"].get("preset")),
        ("mediaDurationMs", media.get("duration_ms")), ("width", media.get("width")), ("height", media.get("height")),
        ("observedBalanceDelta", observed_delta if observed_delta is not None else meta.get("observed_balance_delta_cu")),
    ):
        if value is not None:
            usage[key] = value
    if cache_source == "sample_replay":
        usage["estimatedExternalAmount"] = 0
    elif (task["status"] == "downloaded" and evidence.get("measurementSource") == "remote_worker"
          and gpu in CU_RATES_PER_HOUR and gpu_name and re.search(fr"\b{gpu}\b", gpu_name, re.I)):
        # 按已测阶段估算，不含拒卡前的等待及两镜之间的空闲；Drive 挂载已包含在远端准备。
        required = ("runtimeSetupMs", "envSetupMs", "weightFetchMs", "modelLoadMs", "inferenceMs", "encodeMs", "downloadMs")
        if all(key in timings for key in required):
            active_ms = sum(timings[key] for key in required)
            if "releaseMs" in timings:
                active_ms += timings["releaseMs"]
            usage["estimatedExternalAmount"] = round(active_ms * CU_RATES_PER_HOUR[gpu] / 3_600_000, 4)
    return usage


def read_batch_usage_before(db_path: pathlib.Path, batch_id: str | None) -> float | None:
    if not batch_id or not db_path.is_file():
        return None
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        row = conn.execute(
            "SELECT usage_before_cu FROM colab_batches WHERE batch_id = ?",
            (str(batch_id),),
        ).fetchone()
        if row and isinstance(row[0], (int, float)):
            return float(row[0])
    finally:
        conn.close()
    return None


def observe_delta_after_stop(
    driver: ColabCliDriver,
    *,
    runtime_cleaned: bool,
    usage_before: Any,
) -> float | None:
    if not runtime_cleaned or not isinstance(usage_before, (int, float)):
        return None
    usage_after = driver.query_usage_cu()
    if isinstance(usage_after, (int, float)):
        return round(float(usage_before) - float(usage_after), 4)
    return None


def build_partial_gpu_usage(
    task: dict[str, Any], *, release_ms: int | None = None, observed_delta: float | None = None,
) -> dict[str, Any] | None:
    meta = task["external_meta"]
    if not (meta.get("confirmed_endpoint") or meta.get("allocation_refusals")) or meta.get("sample_replay"):
        return None
    return build_usage_summary(task, release_ms=release_ms, observed_delta=observed_delta)


def mount_authorized_drive(driver: ColabCliDriver, session_name: str, staging: pathlib.Path) -> int:
    started = time.monotonic()
    try:
        proc = driver.run(["drivemount", "-s", session_name, "/content/drive"], timeout_s=55.0, check=False)
    except ColabCommandError as exc:
        raise ColabDriveMountError("无法在后台挂载 Drive；请先人工检查同一 Colab 账号的 Drive 授权。") from exc
    if "Google Drive Authorization needed" in proc.stdout or "Google Drive Authorization needed" in proc.stderr:
        raise ColabDriveMountError("Drive 尚需用户同意；后台不会请求确认或改用临时缓存。")
    if proc.returncode != 0:
        raise ColabDriveMountError("已启用 Drive，但官方 CLI 未能完成挂载。")
    probe = staging / "probe_drive.py"
    probe.write_text(
        "import os\n"
        "if os.path.ismount('/content/drive') and os.path.isdir('/content/drive/MyDrive'):\n"
        "    print('frame_drive_mounted')\n",
        encoding="utf-8",
    )
    check = driver.run(["exec", "-s", session_name, "--timeout", "10", "-f", str(probe)], timeout_s=20.0, check=False)
    if check.returncode != 0 or "frame_drive_mounted" not in check.stdout.splitlines():
        raise ColabDriveMountError("未确认 /content/drive 已挂载；不会把临时目录当作永久缓存。")
    return round((time.monotonic() - started) * 1000)


def launch_detached_single_job(
    driver: ColabCliDriver,
    *,
    session_name: str,
    confirmed_endpoint: str,
    attempt_id: str,
    local_first_frame: pathlib.Path,
    job_config: dict[str, Any],
    mount_drive: bool,
    staging: pathlib.Path,
) -> None:
    if driver.owned_session_info(session_name, expected_endpoint=confirmed_endpoint) is None:
        raise ColabOwnershipError("Confirmed Colab session is no longer active.")
    if mount_drive:
        driver.drive_mount_ms = mount_authorized_drive(driver, session_name, staging)

    remote_job_dir = str(job_config["remote_job_dir"])
    remote_worker_py = "/content/ltx25-bin/ltx25_remote_worker.py"
    prep_py = staging / "prep_single.py"
    prep_py.write_text(
        f"import os\nos.makedirs({remote_job_dir!r}, exist_ok=True)\nos.makedirs('/content/ltx25-bin', exist_ok=True)\nprint('prep_ok')\n",
        encoding="utf-8",
    )
    driver.run(["exec", "-s", session_name, "--timeout", "60", "-f", str(prep_py)], timeout_s=90.0)
    driver.run(
        ["upload", "-s", session_name, str(WORKER_SCRIPT), remote_worker_py],
        timeout_s=90.0,
        check=True,
    )
    driver.run(
        ["upload", "-s", session_name, str(local_first_frame), str(job_config["remote_first_frame"])],
        timeout_s=180.0,
        check=True,
    )

    local_cfg = staging / f"job_{attempt_id}.json"
    local_cfg.write_text(json.dumps(job_config, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(local_cfg, 0o600)
    remote_cfg = f"{remote_job_dir}/job_config.json"
    driver.run(["upload", "-s", session_name, str(local_cfg), remote_cfg], timeout_s=60.0, check=True)

    spawn_py = staging / "spawn_single.py"
    spawn_py.write_text(
        f"""import fcntl, json, pathlib, subprocess, sys
job_dir = pathlib.Path({remote_job_dir!r})
status_path = job_dir / "status.json"
# 监督进程只在 worker 已退出且未留下终态时补失败收据，不与 worker 抢写状态。
supervisor = '''import json, pathlib, subprocess, sys, time
worker, config, status_file = sys.argv[1:]
status = pathlib.Path(status_file)
result = subprocess.run([sys.executable, worker, "--job-config", config], stdin=subprocess.DEVNULL, check=False)
try:
    state = json.loads(status.read_text(encoding="utf-8")).get("state")
except (FileNotFoundError, json.JSONDecodeError):
    state = None
if state not in ("succeeded", "failed"):
    payload = dict(state="failed", error="Colab worker exited without a terminal receipt (exit %s)." % result.returncode,
                   updated_at=time.time())
    temp = status.with_suffix(".supervisor.tmp")
    temp.write_text(json.dumps(payload), encoding="utf-8")
    temp.replace(status)
'''
with (job_dir / "launch.lock").open("a") as launch_lock, (job_dir / "worker.log").open("ab") as log_f:
    try:
        fcntl.flock(launch_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("already_launched")
        raise SystemExit(0)
    if status_path.is_file() and json.loads(status_path.read_text(encoding="utf-8"))["state"] in ("running", "succeeded", "failed"):
        print("already_launched")
        raise SystemExit(0)
    proc = subprocess.Popen(
        [sys.executable, "-c", supervisor, {remote_worker_py!r}, {remote_cfg!r}, str(status_path)],
        stdin=subprocess.DEVNULL,
        stdout=log_f,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        pass_fds=(launch_lock.fileno(),),
    )
print(f"spawned:{{proc.pid}}")
""",
        encoding="utf-8",
    )
    response = driver.run(["exec", "-s", session_name, "--timeout", "60", "-f", str(spawn_py)], timeout_s=90.0)
    if not any(line.startswith("spawned:") or line == "already_launched" for line in response.stdout.splitlines()):
        raise ColabOwnershipError("Colab worker startup did not return a launch receipt.")


def ensure_batch_daemon_and_enqueue(
    driver: ColabCliDriver,
    db_path: pathlib.Path,
    *,
    batch_id: str,
    total_shots: int,
    shot_seq: int,
    attempt_id: str,
    gpu_candidates: list[str],
    high_mem: bool,
    mount_drive: bool,
    cache_dir: str,
    model_revision: str,
    vae_variant: str,
    quantization: str,
    offload: str,
    hf_token: str,
    local_first_frame: pathlib.Path,
    job_config: dict[str, Any],
    usage_before_cu: float | None,
    staging: pathlib.Path,
    on_refusal: Callable[[str, str], None],
    on_assigned: Callable[[str, str, str, int], None],
    on_enqueuing: Callable[[str], None],
) -> tuple[str, str, str, int, bool]:
    """Allocate or reuse a warm Colab session + in-memory daemon for `batch_id`.

    Returns `(session_name, confirmed_endpoint, gpu, queue_alloc_ms, reused_warm_batch)`.
    """
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute("SELECT * FROM colab_batches WHERE batch_id = ?", (batch_id,)).fetchone()
    finally:
        conn.close()

    daemon_dir = f"/content/batch_daemons/{re.sub(r'[^a-zA-Z0-9_-]+', '_', batch_id)}"
    remote_worker_py = "/content/ltx25-bin/ltx25_remote_worker.py"

    if row and (row["status"] != "active" or not row["confirmed_endpoint"]):
        raise ColabOwnershipError("Existing Colab batch is not confirmed active; will not allocate another GPU for it.")
    if row:
        if not batch_policy_matches(
            row,
            model_revision=model_revision,
            mount_drive=mount_drive,
            cache_dir=cache_dir,
            total_shots=total_shots,
            vae_variant=vae_variant,
            quantization=quantization,
            offload=offload,
        ):
            raise ColabOwnershipError("Cannot change the model, quality, or cache policy of a Colab batch.")
        s_name = str(row["session_name"])
        s_ep = str(row["confirmed_endpoint"])
        s_gpu = str(row["gpu"])
        on_assigned(s_name, s_ep, s_gpu, 0)
        live = driver.owned_session_info(s_name, expected_endpoint=s_ep)
        if live is not None:
            # Enqueue this shot onto the warm daemon!
            remote_job_dir = str(job_config["remote_job_dir"])
            prep_shot = staging / "prep_batch_shot.py"
            prep_shot.write_text(
                f"import os; os.makedirs({remote_job_dir!r}, exist_ok=True); os.makedirs({(daemon_dir + '/inbox')!r}, exist_ok=True); print('ok')\n",
                encoding="utf-8",
            )
            driver.run(["exec", "-s", s_name, "--timeout", "60", "-f", str(prep_shot)], timeout_s=90.0)
            driver.run(
                ["upload", "-s", s_name, str(local_first_frame), str(job_config["remote_first_frame"])],
                timeout_s=180.0,
                check=True,
            )
            shot_cfg = dict(job_config)
            shot_cfg.pop("hf_token", None)
            local_q = staging / f"{shot_seq:04d}_{attempt_id}.json"
            local_q.write_text(json.dumps(shot_cfg, ensure_ascii=False, indent=2), encoding="utf-8")
            enqueue_batch_shot(driver, s_name, daemon_dir, str(job_config["remote_job_dir"]), local_q, staging, on_enqueuing)
            return s_name, s_ep, s_gpu, 0, True
        raise ColabOwnershipError("The original Colab batch runtime is no longer available; will not allocate another one.")

    # Allocate dedicated session for this batch
    session_name = sanitize_session_slug(batch_id, "vf-batch")
    now = utc_now_iso()
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        conn.execute(
            """
            INSERT INTO colab_batches(
                batch_id, session_name, confirmed_endpoint, gpu, daemon_dir,
                model_revision, mount_drive, cache_dir, vae_variant, quantization, offload,
                status, total_shots, completed_shots, usage_before_cu, alloc_ms, created_at, updated_at
            ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'allocating', ?, 0, ?, 0, ?, ?)
            """,
            (
                batch_id,
                session_name,
                daemon_dir,
                model_revision,
                1 if mount_drive else 0,
                cache_dir,
                vae_variant,
                quantization,
                offload,
                max(1, total_shots),
                usage_before_cu,
                now,
                now,
            ),
        )
        conn.commit()
    finally:
        conn.close()

    t_alloc = time.monotonic()
    allocated_gpu, confirmed_ep = allocate_owned_session(
        driver, session_name=session_name, gpu_candidates=gpu_candidates, high_mem=high_mem, on_refusal=on_refusal
    )
    alloc_ms = int(round((time.monotonic() - t_alloc) * 1000))

    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        conn.execute(
            """
            UPDATE colab_batches
            SET confirmed_endpoint = ?, gpu = ?, status = 'active', alloc_ms = ?, updated_at = ?
            WHERE batch_id = ?
            """,
            (confirmed_ep, allocated_gpu, alloc_ms, utc_now_iso(), batch_id),
        )
        conn.commit()
    finally:
        conn.close()

    on_assigned(session_name, confirmed_ep, allocated_gpu, alloc_ms)
    if driver.owned_session_info(session_name, expected_endpoint=confirmed_ep) is None:
        raise ColabOwnershipError("Confirmed Colab batch session is no longer active.")
    if mount_drive:
        driver.drive_mount_ms = mount_authorized_drive(driver, session_name, staging)

    remote_job_dir = str(job_config["remote_job_dir"])
    init_py = staging / "init_batch.py"
    init_py.write_text(
        f"import os\nfor d in ['/content/ltx25-bin', {daemon_dir!r}, {(daemon_dir + '/inbox')!r}, {remote_job_dir!r}]:\n    os.makedirs(d, exist_ok=True)\nprint('batch_dirs_ready')\n",
        encoding="utf-8",
    )
    driver.run(["exec", "-s", session_name, "--timeout", "60", "-f", str(init_py)], timeout_s=90.0)
    driver.run(
        ["upload", "-s", session_name, str(WORKER_SCRIPT), remote_worker_py],
        timeout_s=90.0,
        check=True,
    )
    driver.run(
        ["upload", "-s", session_name, str(local_first_frame), str(job_config["remote_first_frame"])],
        timeout_s=180.0,
        check=True,
    )
    shot_cfg = dict(job_config)
    shot_cfg.pop("hf_token", None)
    local_q = staging / f"{shot_seq:04d}_{attempt_id}.json"
    local_q.write_text(json.dumps(shot_cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    ensure_daemon_running_remote(
        driver,
        session_name=session_name,
        daemon_dir=daemon_dir,
        remote_worker_py=remote_worker_py,
        daemon_cfg={
            "cache_dir": cache_dir,
            "vae_variant": vae_variant,
            "model_revision": model_revision,
            "quantization": quantization,
            "offload": offload,
            "idle_timeout_sec": 600.0,
            "hf_token": hf_token,
            "mock_inference_mp4": job_config.get("mock_inference_mp4"),
        },
        staging=staging,
    )
    enqueue_batch_shot(driver, session_name, daemon_dir, remote_job_dir, local_q, staging, on_enqueuing)
    return session_name, confirmed_ep, allocated_gpu, alloc_ms, False


def ensure_daemon_running_remote(
    driver: ColabCliDriver,
    *,
    session_name: str,
    daemon_dir: str,
    remote_worker_py: str,
    daemon_cfg: dict[str, Any],
    staging: pathlib.Path,
) -> None:
    local_dcfg = staging / "daemon_config.json"
    local_dcfg.write_text(json.dumps(daemon_cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(local_dcfg, 0o600)
    driver.run(
        ["upload", "-s", session_name, str(local_dcfg), f"{daemon_dir}/daemon_config.pending"],
        timeout_s=60.0,
        check=True,
    )
    boot_py = staging / "boot_daemon.py"
    boot_py.write_text(
        f"""import fcntl, pathlib, subprocess, sys
root = pathlib.Path({daemon_dir!r})
supervisor = '''import json, pathlib, subprocess, sys, time
worker, directory = sys.argv[1:]
root = pathlib.Path(directory)
result = subprocess.run([sys.executable, worker, "--batch-daemon", directory], stdin=subprocess.DEVNULL, check=False)
receipt = root / "daemon_exit.pending"
receipt.write_text(json.dumps(dict(exit_code=result.returncode, exited_at=time.time())), encoding="utf-8")
receipt.replace(root / "daemon_exit.json")
'''
with (root / "daemon.lock").open("a") as lock, (root / "daemon.log").open("ab") as log:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("frame_daemon_started")
        raise SystemExit(0)
    if (root / "daemon_started").is_file():
        print("frame_daemon_start_already_recorded")
        raise SystemExit(0)
    (root / "daemon_config.pending").replace(root / "daemon_config.json")
    (root / "daemon_started").touch()
    subprocess.Popen([sys.executable, "-c", supervisor, {remote_worker_py!r}, str(root)], stdin=subprocess.DEVNULL,
                     stdout=log, stderr=subprocess.STDOUT, start_new_session=True, pass_fds=(lock.fileno(),))
print("frame_daemon_started")
""",
        encoding="utf-8",
    )
    proc = driver.run(["exec", "-s", session_name, "--timeout", "60", "-f", str(boot_py)], timeout_s=90.0)
    if "frame_daemon_started" not in proc.stdout.splitlines():
        raise ColabOwnershipError("Colab batch daemon startup was not confirmed; will not start another daemon.")


def enqueue_batch_shot(
    driver: ColabCliDriver, session_name: str, daemon_dir: str, remote_job_dir: str,
    local_q: pathlib.Path, staging: pathlib.Path, on_enqueuing: Callable[[str], None],
) -> None:
    entry = local_q.name
    remote_staged = f"{daemon_dir}/{entry}.pending"
    driver.run(["upload", "-s", session_name, str(local_q), remote_staged], timeout_s=60.0)
    enqueue = staging / "enqueue.py"
    enqueue.write_text(f"""import fcntl, pathlib
root = pathlib.Path({daemon_dir!r})
entry = {entry!r}
queue = root / "inbox" / entry
with (root / "queue.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if (root / "daemon_exit.json").is_file():
        print("frame_batch_daemon_exited")
    else:
        published = root / (entry + ".published")
        if not any(p.is_file() for p in (published, queue, root / "processed" / entry,
                root / "processed" / (entry + ".running"), pathlib.Path({remote_job_dir!r}) / "status.json")):
            pathlib.Path({remote_staged!r}).replace(queue)
            published.touch()
        print("frame_batch_published")
""", encoding="utf-8")
    on_enqueuing(entry)
    proc = driver.run(["exec", "-s", session_name, "--timeout", "30", "-f", str(enqueue)], timeout_s=45.0)
    if "frame_batch_daemon_exited" in proc.stdout.splitlines():
        raise ColabBatchDaemonExited("Colab 批次进程已退出，未重复提交该镜头。")
    if "frame_batch_published" not in proc.stdout.splitlines():
        raise ColabOwnershipError("Colab 批次入队回执未确认；只核对原队列。")


def release_batch_if_owned(
    driver: ColabCliDriver,
    db_path: pathlib.Path,
    batch_id: str,
    *, expected_endpoint: str | None = None,
) -> dict[str, Any]:
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute("SELECT * FROM colab_batches WHERE batch_id = ?", (batch_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        return {"batch_id": batch_id, "released": False, "reason": "not_found"}
    s_name = row["session_name"]
    s_ep = row["confirmed_endpoint"]
    if not s_ep:
        local_entry = driver.local_store_entry(s_name)
        if local_entry and local_entry.get("endpoint"):
            s_ep = str(local_entry["endpoint"])
    if not s_ep:
        conn = sqlite3.connect(str(db_path), timeout=30.0)
        try:
            conn.execute(
                "UPDATE colab_batches SET status = 'allocation_unconfirmed', updated_at = ? WHERE batch_id = ?",
                (utc_now_iso(), batch_id),
            )
            conn.commit()
        finally:
            conn.close()
        return {"batch_id": batch_id, "released": False, "reason": "unconfirmed_endpoint"}

    if expected_endpoint is not None and s_ep != expected_endpoint:
        raise ColabOwnershipError("Saved batch endpoint differs from the attempt's confirmed endpoint.")
    stop_res = driver.stop_owned_session(s_name, s_ep)
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    try:
        conn.execute(
            "UPDATE colab_batches SET status = ?, updated_at = ? WHERE batch_id = ?",
            ("released" if stop_res["runtime_cleaned"] else "release_failed", utc_now_iso(), batch_id),
        )
        conn.commit()
    finally:
        conn.close()
    return {"batch_id": batch_id, "released": stop_res["runtime_cleaned"], **stop_res}


def allocate_owned_session(
    driver: ColabCliDriver,
    *,
    session_name: str,
    gpu_candidates: list[str],
    high_mem: bool,
    on_refusal: Callable[[str, str], None] | None = None,
) -> tuple[str, str]:
    """Return the tier and endpoint from the exact isolated CLI receipt, never an anonymous assignment."""
    if driver.local_store_entry(session_name):
        raise ColabOwnershipError(f"Session {session_name!r} already exists before allocation.")
    refusals: list[str] = []
    for gpu in gpu_candidates:
        new_args = ["new", "-s", session_name, "--gpu", gpu]
        # L4、G4 与 H100 在 Colab 后端仅有单一高内存机型，附带 --high-mem（shape=hm）会被 /tun/m/assign 400 拒卡。
        if high_mem and gpu not in ("L4", "G4", "H100"):
            new_args.append("--high-mem")
        try:
            driver.run(
                new_args,
                timeout_s=95.0,
                extra_env={"COLAB_CLI_REQUEST_TIMEOUT": "40", "COLAB_CLI_ASSIGN_RETRIES": "0"},
            )
        except ColabCommandError as exc:
            receipt = driver.local_store_entry(session_name)
            if receipt is not None:
                return receipt.get("accelerator", gpu), receipt["endpoint"]
            # 固定版 CLI 只在分配请求返回 400/412 时打印这两种回执。退出码、卡型和行首都必须匹配。
            reason = None
            if not exc.timed_out and exc.returncode == 1:
                lines = exc.stderr.splitlines()
                if any(line.casefold().startswith(f"[colab] Backend rejected accelerator '{gpu}'.".casefold()) for line in lines):
                    reason = "accelerator_rejected"
                elif any(line.startswith("[colab] Allocation refused (precondition failed).") for line in lines):
                    reason = "allocation_precondition_failed"
            if reason is None:
                exc.allocation_diagnostic = extract_allocation_boundary_diagnostic(exc, gpu=gpu)
                raise
            refusals.append(f"{gpu}: {reason}")
            if on_refusal is not None:
                on_refusal(gpu, reason)
            continue

        receipt = driver.local_store_entry(session_name)
        if receipt is not None:
            return receipt.get("accelerator", gpu), receipt["endpoint"]
        # 成功退出后也可核验隔离会话列表中的准确名称，兼容不落本地 store 的 CLI 包装器。
        info = driver.owned_session_info(session_name)
        if info is None:
            raise ColabOwnershipError(f"`colab new -s {session_name}` returned no exact session receipt.")
        return info["hw"], info["endpoint"]

    raise ColabAllocationRefused("Colab did not allocate any requested GPU: " + "; ".join(refusals))


# --- Web Native Lifecycle Commands (`submit`, `query`, `cancel`, `release-batch`, `preflight`) ---


def cmd_preflight(args: argparse.Namespace) -> dict[str, Any]:
    _, _, driver = resolve_web_driver_and_ledger(args)
    hf_token = read_hf_token_secure(args)
    return precheck_colab_ready(driver, hf_token=hf_token, mount_drive=bool(args.mount_drive))


def cmd_submit(args: argparse.Namespace) -> dict[str, Any]:
    state_root, ledger, driver = resolve_web_driver_and_ledger(args)
    db_path = state_root / "tasks.db"

    preset_cfg = PRESETS[args.preset]
    dims = preset_cfg[args.aspect]
    gpu_candidates = gpu_candidates_for(args, ["A100", "L4"])
    cache_dir = web_cache_dir(args)
    num_frames = snap_frames(args.duration_sec, args.fps)

    first_frame_path = pathlib.Path(args.first_frame).expanduser().resolve()
    verify_media_file(first_frame_path, "image")
    first_frame_sha = sha256_file(first_frame_path)

    attempt_id = args.attempt_id.strip()
    request_identity = (args.request_identity or attempt_id).strip()
    out_dir = (
        pathlib.Path(args.out_dir).expanduser().resolve()
        if args.out_dir
        else (state_root / "outputs" / "colab-ltx")
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    final_local_mp4 = out_dir / f"{attempt_id}.mp4"

    request_spec = {
        "attempt_id": attempt_id,
        "request_identity": request_identity,
        "run_id": args.run_id,
        "batch_id": args.batch_id,
        "batch_total_shots": args.batch_total_shots,
        "shot_seq": args.shot_seq,
        "model": "Lightricks/LTX-2.5-distilled",
        "model_revision": args.model_revision,
        "prompt": args.prompt.strip(),
        "first_frame_sha256": first_frame_sha,
        "preset": args.preset,
        "aspect": args.aspect,
        "duration_sec": args.duration_sec,
        "num_frames": num_frames,
        "fps": args.fps,
        "seed": args.seed,
        "mute_audio": bool(args.mute_audio),
        "vae_variant": args.vae_variant,
        "quantization": args.quantization,
        "offload": args.offload,
        "execution": {"gpu_candidates": gpu_candidates, "high_mem": args.high_mem,
                      "mount_drive": args.mount_drive, "cache_dir": cache_dir},
    }

    session_name = (
        sanitize_session_slug(args.batch_id, "vf-batch")
        if (args.batch_id and args.batch_total_shots > 1)
        else sanitize_session_slug(attempt_id, "vf-att")
    )
    remote_job_dir = f"/content/jobs/{attempt_id}"
    remote_first_frame = f"{remote_job_dir}/first_frame{first_frame_path.suffix.lower()}"

    task, created = ledger.create_or_get(
        task_id=attempt_id,
        kind="colab_ltx_web",
        idempotency_key=request_identity,
        request=request_spec,
        external_meta={
            "session_name": session_name,
            "confirmed_endpoint": None,
            "remote_job_dir": remote_job_dir,
            "batch_id": args.batch_id if (args.batch_id and args.batch_total_shots > 1) else None,
            "batch_total_shots": args.batch_total_shots,
            "model_revision": f"Lightricks/LTX-2.5@{args.model_revision}",
            "runtime_cleaned": False,
        },
    )

    # Idempotent replay / recovery if `submit` was already called for this `attempt_id`
    if not created:
        if task["task_id"] != attempt_id or task["idempotency_key"] != request_identity:
            raise ColabOwnershipError("Colab attempt ID and request identity disagree with the original attempt.")
        saved_request = task["request"]
        if (any(request_spec.get(key) != value for key, value in saved_request.items())
                or any(request_spec[key] != saved_request.get(key, default)
                       for key, default in HISTORICAL_REQUEST_QUALITY_DEFAULTS.items())):
            raise ColabOwnershipError("Cannot change a frozen Colab attempt.")
        status = task["status"]
        existing_meta = dict(task.get("external_meta") or {})
        if status == "downloaded" and not final_local_mp4.is_file():
            return {"ok": False, "state": "failed", "attemptId": attempt_id, "message": "本地 Colab 成品已缺失；没有重新分配。"}
        if status == "downloaded" and final_local_mp4.is_file():
            facts = verify_media_file(final_local_mp4, "video")
            is_sample = bool(
                existing_meta.get("cache_source") == "sample_replay"
                or existing_meta.get("sample_replay")
            )
            return {
                "ok": True,
                "state": "succeeded",
                "sampleReplay": is_sample,
                "attemptId": attempt_id,
                "providerTaskId": task.get("external_id")
                or f"colab:{session_name}:local:{attempt_id}",
                "outputMp4Path": str(final_local_mp4),
                "mediaFacts": facts,
                "usage": build_usage_summary(task, facts=facts),
            }
        if status in ("allocating", "allocation_unconfirmed"):
            task = reconcile_interrupted_allocation(driver, ledger, task)
            status = task["status"]
            existing_meta = dict(task.get("external_meta") or {})
        if status == "allocation_unconfirmed":
            return _allocation_unconfirmed_response(task)
        if status == "batch_enqueuing":
            return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": task["external_id"],
                    "message": "Colab 批次入队回执未确认，只核对原队列。", "usage": build_usage_summary(task)}
        if status in ("submitted", "allocated_unlaunched"):
            return {
                "ok": True,
                "state": "running",
                "attemptId": attempt_id,
                "providerTaskId": task.get("external_id"),
            }
        if status == "precheck_failed":
            return {
                "ok": False,
                "state": "failed",
                "preSubmitRefusal": True,
                "attemptId": attempt_id,
                "errorCode": existing_meta.get("error_code") or "PRECHECK_FAILED",
                "message": task.get("error") or "Colab precheck failed.",
            }
        if status in ("failed", "cancelled"):
            partial_usage = build_partial_gpu_usage(task)
            return {
                "ok": False,
                "state": "cancelled" if status == "cancelled" else "failed",
                "preSubmitRefusal": bool(existing_meta.get("pre_submit_refusal")),
                "notAllocated": bool(existing_meta.get("not_allocated")),
                "sampleReplay": bool(
                    existing_meta.get("sample_replay")
                    or existing_meta.get("session_name") == "sample-replay"
                ),
                "attemptId": attempt_id,
                "providerTaskId": task.get("external_id"),
                "message": task.get("error") or f"Attempt already {status}.",
                **({"usage": partial_usage} if partial_usage else {}),
            }

    # Test-only zero-quota sample clip replay (NEVER used unless `--replay-sample-mp4` is explicitly passed)
    if args.replay_sample_mp4:
        sample_path = pathlib.Path(args.replay_sample_mp4).expanduser().resolve()
        facts = verify_media_file(sample_path, "video")
        shutil.copyfile(sample_path, final_local_mp4)
        facts = verify_media_file(final_local_mp4, "video")
        provider_tid = make_provider_task_id("sample-replay", "zero-cu-sample", attempt_id)
        task = ledger.update(
            attempt_id,
            status="downloaded",
            external_id=provider_tid,
            local_file=final_local_mp4,
            file_sha256=facts["sha256"],
            meta_patch={
                "session_name": "sample-replay",
                "confirmed_endpoint": "zero-cu-sample",
                "sample_replay": True,
                "cache_source": "sample_replay",
                "runtime_cleaned": True,
                "media_facts": facts,
            },
            error=None,
        )
        return {
            "ok": True,
            "state": "running",
            "sampleReplay": True,
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
        }

    # Real runtime preflight BEFORE touching Colab quota (0 CU on refusal)
    hf_token = read_hf_token_secure(args)
    batch_row = None
    if args.batch_id and args.batch_total_shots > 1:
        with closing(sqlite3.connect(db_path, timeout=30.0)) as conn:
            conn.row_factory = sqlite3.Row
            batch_row = conn.execute("SELECT * FROM colab_batches WHERE batch_id=?", (args.batch_id,)).fetchone()
        if batch_row is not None and not batch_policy_matches(
            batch_row,
            model_revision=args.model_revision,
            mount_drive=bool(args.mount_drive),
            cache_dir=cache_dir,
            total_shots=args.batch_total_shots,
            vae_variant=args.vae_variant,
            quantization=args.quantization,
            offload=args.offload,
        ):
            # 在进入 allocating 之前拦截质量/缓存不一致的后续镜，绝不触碰或误回收同批已有活跃实例。
            ledger.update(
                attempt_id,
                status="precheck_failed",
                meta_patch={
                    "error_code": "BATCH_POLICY_MISMATCH",
                    "pre_submit_refusal": True,
                    "runtime_cleaned": True,
                },
                error="Cannot change the model, quality, or cache policy of a Colab batch.",
            )
            raise ColabOwnershipError("Cannot change the model, quality, or cache policy of a Colab batch.")
    batch_known = batch_row is not None
    precheck = ({"ready": True, "usage_before_cu": None} if batch_known
                else precheck_colab_ready(driver, hf_token=hf_token, mount_drive=args.mount_drive))
    if precheck["ready"] and not batch_known and driver.local_store_entry(session_name) is not None:
        precheck = {"ready": False, "error_code": "SESSION_NAME_IN_USE", "message": "同名会话已存在，未能证明归属；不接管或分配。"}
    if not precheck["ready"]:
        ledger.update(
            attempt_id,
            status="precheck_failed",
            meta_patch={
                "error_code": precheck["error_code"],
                "pre_submit_refusal": True,
                "runtime_cleaned": True,
            },
            error=precheck["message"],
        )
        return {
            "ok": False,
            "state": "failed",
            "preSubmitRefusal": True,
            "attemptId": attempt_id,
            "errorCode": precheck["error_code"],
            "message": precheck["message"],
        }

    job_config: dict[str, Any] = {
        "task_id": attempt_id,
        "backend": args.backend,
        "model_revision": args.model_revision,
        "remote_job_dir": remote_job_dir,
        "remote_first_frame": remote_first_frame,
        "prompt": args.prompt.strip(),
        "gen_width": dims["gen_w"],
        "gen_height": dims["gen_h"],
        "target_width": dims["out_w"],
        "target_height": dims["out_h"],
        "exact_16_9_crop": not args.no_exact_crop,
        "duration_sec": args.duration_sec,
        "num_frames": num_frames,
        "fps": args.fps,
        "seed": args.seed,
        "mute_audio": bool(args.mute_audio),
        "cache_dir": cache_dir,
        "vae_variant": args.vae_variant,
        "quantization": args.quantization,
        "offload": args.offload,
        "enhance_prompt": bool(args.enhance_prompt),
        "hf_token": hf_token,
    }
    if args.mock_remote_mp4:
        job_config["mock_inference_mp4"] = args.mock_remote_mp4

    # Persist `allocating` BEFORE calling `colab new`!
    ledger.update(
        attempt_id,
        status="allocating",
        meta_patch={
            "session_name": session_name,
            "allocation_started_at": utc_now_iso(),
            "usage_before_cu": precheck.get("usage_before_cu"),
            "job_launched": False,
        },
    )

    refusals: list[dict[str, str]] = []

    def record_refusal(gpu: str, reason: str) -> None:
        refusals.append({"gpu": gpu, "reason": reason})
        ledger.update(attempt_id, meta_patch={"allocation_refusals": refusals})

    def record_batch_allocation(name: str, endpoint: str, gpu: str, alloc_ms: int) -> None:
        ledger.update(attempt_id, status="allocated_unlaunched", external_id=make_provider_task_id(name, endpoint, attempt_id),
                      meta_patch={"confirmed_endpoint": endpoint, "session_name": name, "gpu": gpu, "queue_alloc_ms": alloc_ms})

    def record_batch_enqueue(entry: str) -> None:
        ledger.update(attempt_id, status="batch_enqueuing", meta_patch={"batch_queue_entry": entry})

    with tempfile.TemporaryDirectory(prefix="colab-submit-") as staging_str:
        staging = pathlib.Path(staging_str)
        try:
            t_setup = time.monotonic()
            if args.batch_id and args.batch_total_shots > 1:
                s_name, confirmed_ep, allocated_gpu, alloc_ms, reused_batch = (
                    ensure_batch_daemon_and_enqueue(
                        driver,
                        db_path,
                        batch_id=args.batch_id,
                        total_shots=args.batch_total_shots,
                        shot_seq=args.shot_seq,
                        attempt_id=attempt_id,
                        gpu_candidates=gpu_candidates,
                        high_mem=bool(args.high_mem),
                        mount_drive=bool(args.mount_drive),
                        cache_dir=cache_dir,
                        model_revision=args.model_revision,
                        vae_variant=args.vae_variant,
                        quantization=args.quantization,
                        offload=args.offload,
                        hf_token=hf_token,
                        local_first_frame=first_frame_path,
                        job_config=job_config,
                        usage_before_cu=precheck.get("usage_before_cu"),
                        staging=staging,
                        on_refusal=record_refusal,
                        on_assigned=record_batch_allocation,
                        on_enqueuing=record_batch_enqueue,
                    )
                )
                provider_tid = make_provider_task_id(s_name, confirmed_ep, attempt_id)
                submitted = ledger.update(
                    attempt_id,
                    status="submitted",
                    external_id=provider_tid,
                    meta_patch={
                        "session_name": s_name,
                        "confirmed_endpoint": confirmed_ep,
                        "gpu": allocated_gpu,
                        "queue_alloc_ms": alloc_ms,
                        "reused_warm_batch": reused_batch,
                        "runtime_setup_ms": max(0, round((time.monotonic() - t_setup) * 1000) - alloc_ms),
                        "drive_mount_ms": driver.drive_mount_ms,
                        "job_launched": True,
                        "runtime_cleaned": False,
                    },
                    error=None,
                )
                return {
                    "ok": True,
                    "state": "running",
                    "attemptId": attempt_id,
                    "providerTaskId": provider_tid,
                    "accelerator": allocated_gpu,
                    "warmBatchReused": reused_batch,
                    "usage": build_usage_summary(submitted),
                }

            # Single-shot dedicated session
            existing_ep = (ledger.get(attempt_id) or {}).get("external_meta", {}).get("confirmed_endpoint")
            if existing_ep:
                allocated_gpu = ledger.get(attempt_id)["external_meta"]["gpu"]
                confirmed_ep = str(existing_ep)
                alloc_ms = 0
            else:
                t_alloc = time.monotonic()
                allocated_gpu, confirmed_ep = allocate_owned_session(
                    driver,
                    session_name=session_name,
                    gpu_candidates=gpu_candidates,
                    high_mem=bool(args.high_mem),
                    on_refusal=record_refusal,
                )
                alloc_ms = int(round((time.monotonic() - t_alloc) * 1000))

            provider_tid = make_provider_task_id(session_name, confirmed_ep, attempt_id)
            ledger.update(
                attempt_id,
                status="allocated_unlaunched",
                external_id=provider_tid,
                meta_patch={
                    "session_name": session_name,
                    "confirmed_endpoint": confirmed_ep,
                    "gpu": allocated_gpu,
                    "queue_alloc_ms": alloc_ms,
                    "runtime_cleaned": False,
                },
            )

            t_setup = time.monotonic()
            try:
                launch_detached_single_job(
                    driver,
                    session_name=session_name,
                    confirmed_endpoint=confirmed_ep,
                    attempt_id=attempt_id,
                    local_first_frame=first_frame_path,
                    job_config=job_config,
                    mount_drive=bool(args.mount_drive),
                    staging=staging,
                )
            except BaseException as launch_exc:
                stop_res = driver.stop_owned_session(session_name, confirmed_ep)
                obs_delta = observe_delta_after_stop(
                    driver,
                    runtime_cleaned=bool(stop_res.get("runtime_cleaned")),
                    usage_before=precheck.get("usage_before_cu"),
                )
                updated_fail = ledger.update(
                    attempt_id,
                    status="failed",
                    meta_patch={**stop_res, "observed_balance_delta_cu": obs_delta},
                    error=f"Remote worker launch failed: {launch_exc}",
                )
                partial_usage = build_partial_gpu_usage(
                    updated_fail,
                    release_ms=stop_res.get("release_ms"),
                    observed_delta=obs_delta,
                )
                return {
                    "ok": False,
                    "state": "failed",
                    "preSubmitRefusal": False,
                    "attemptId": attempt_id,
                    "providerTaskId": provider_tid,
                    "message": f"Colab 远端作业启动失败：{launch_exc}",
                    **({"usage": partial_usage} if partial_usage else {}),
                }

            submitted = ledger.update(
                attempt_id,
                status="submitted",
                external_id=provider_tid,
                meta_patch={"job_launched": True, "drive_mount_ms": driver.drive_mount_ms,
                            "runtime_setup_ms": round((time.monotonic() - t_setup) * 1000)},
                error=None,
            )
            return {
                "ok": True,
                "state": "running",
                "attemptId": attempt_id,
                "providerTaskId": provider_tid,
                "accelerator": allocated_gpu,
                "usage": build_usage_summary(submitted),
            }
        except ColabAllocationRefused as exc:
            if args.batch_id:
                with closing(sqlite3.connect(db_path)) as conn, conn:
                    conn.execute("UPDATE colab_batches SET status='refused' WHERE batch_id=? AND confirmed_endpoint IS NULL", (args.batch_id,))
            refused = ledger.update(attempt_id, status="failed", meta_patch={"runtime_cleaned": True, "pre_submit_refusal": True}, error=str(exc))
            return {"ok": False, "state": "failed", "preSubmitRefusal": True, "attemptId": attempt_id,
                    "message": str(exc), "usage": build_usage_summary(refused)}
        except ColabCommandError as exc:
            cur = ledger.get(attempt_id) or task
            if cur["status"] == "batch_enqueuing":
                return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": cur["external_id"],
                        "message": "Colab 批次入队回执未确认，只核对原队列。", "usage": build_usage_summary(cur)}
            reconciled = reconcile_interrupted_allocation(
                driver,
                ledger,
                cur,
                allocation_error=exc.allocation_diagnostic,
            )
            if reconciled["status"] == "allocation_unconfirmed":
                return _allocation_unconfirmed_response(reconciled)
            ep = (reconciled.get("external_meta") or {}).get("confirmed_endpoint")
            if ep:
                ledger.update(attempt_id, status="allocated_unlaunched", error=str(exc))
                stop_res = release_batch_if_owned(driver, db_path, args.batch_id, expected_endpoint=str(ep)) if args.batch_id else driver.stop_owned_session(session_name, str(ep))
                obs_delta = observe_delta_after_stop(
                    driver,
                    runtime_cleaned=bool(stop_res.get("runtime_cleaned")),
                    usage_before=read_batch_usage_before(db_path, args.batch_id) if args.batch_id else precheck["usage_before_cu"],
                )
                updated_fail = ledger.update(
                    attempt_id,
                    status="failed",
                    meta_patch={**stop_res, "observed_balance_delta_cu": obs_delta},
                    error=str(exc),
                )
                partial_usage = build_partial_gpu_usage(
                    updated_fail,
                    release_ms=stop_res.get("release_ms"),
                    observed_delta=obs_delta,
                )
                return {
                    "ok": False,
                    "state": "failed",
                    "preSubmitRefusal": False,
                    "attemptId": attempt_id,
                    "providerTaskId": reconciled.get("external_id"),
                    "message": str(exc),
                    **({"usage": partial_usage} if partial_usage else {}),
                }
            ledger.update(
                attempt_id,
                status="failed",
                meta_patch={"runtime_cleaned": True, "pre_submit_refusal": True},
                error=str(exc),
            )
            return {
                "ok": False,
                "state": "failed",
                "preSubmitRefusal": True,
                "attemptId": attempt_id,
                "message": str(exc),
            }
        except (ColabBatchDaemonExited, ColabOwnershipError, ColabDriveMountError, OSError) as exc:
            cur = ledger.get(attempt_id) or task
            if cur["status"] == "batch_enqueuing" and not isinstance(exc, ColabBatchDaemonExited):
                return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": cur["external_id"],
                        "message": str(exc), "usage": build_usage_summary(cur)}
            ep = (cur.get("external_meta") or {}).get("confirmed_endpoint")
            if ep:
                ledger.update(attempt_id, status="allocated_unlaunched", error=str(exc))
                stop_res = release_batch_if_owned(driver, db_path, args.batch_id, expected_endpoint=str(ep)) if args.batch_id else driver.stop_owned_session(session_name, str(ep))
                obs_delta = observe_delta_after_stop(
                    driver,
                    runtime_cleaned=bool(stop_res.get("runtime_cleaned")),
                    usage_before=read_batch_usage_before(db_path, args.batch_id) if args.batch_id else precheck["usage_before_cu"],
                )
                updated_fail = ledger.update(
                    attempt_id,
                    status="failed",
                    meta_patch={**stop_res, "observed_balance_delta_cu": obs_delta},
                    error=str(exc),
                )
                partial_usage = build_partial_gpu_usage(
                    updated_fail,
                    release_ms=stop_res.get("release_ms"),
                    observed_delta=obs_delta,
                )
                return {
                    "ok": False,
                    "state": "failed",
                    "preSubmitRefusal": False,
                    "attemptId": attempt_id,
                    "providerTaskId": cur.get("external_id"),
                    "message": f"{type(exc).__name__}: {exc}",
                    **({"usage": partial_usage} if partial_usage else {}),
                }
            reconciled = reconcile_interrupted_allocation(driver, ledger, cur or task)
            if reconciled["status"] == "allocation_unconfirmed":
                return _allocation_unconfirmed_response(reconciled)
            return {
                "ok": True,
                "state": "unknown",
                "attemptId": attempt_id,
                "stableUnknown": True,
                "message": reconciled.get("error") or f"{type(exc).__name__}: {exc}",
            }


def cmd_query(args: argparse.Namespace) -> dict[str, Any]:
    state_root, ledger, driver = resolve_web_driver_and_ledger(args)
    db_path = state_root / "tasks.db"
    attempt_id = args.attempt_id.strip()
    out_dir = (
        pathlib.Path(args.out_dir).expanduser().resolve()
        if args.out_dir
        else (state_root / "outputs" / "colab-ltx")
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    final_local_mp4 = out_dir / f"{attempt_id}.mp4"

    task = ledger.get(attempt_id)
    if task is not None and (task["kind"] != "colab_ltx_web" or (args.request_identity is not None and args.request_identity != task["idempotency_key"])):
        raise ColabOwnershipError("Colab attempt identity does not match the saved request.")
    if not task:
        return {
            "ok": True,
            "state": "unknown",
            "attemptId": attempt_id,
            "stableUnknown": True,
            "message": f"本地 Colab 执行账本中不存在 attempt {attempt_id}；不猜测接管任何远端实例。",
        }

    if task["status"] in ("allocating", "allocation_unconfirmed"):
        task = reconcile_interrupted_allocation(driver, ledger, task)

    status = task["status"]
    meta = dict(task.get("external_meta") or {})
    provider_tid = task.get("external_id")

    if status == "downloaded":
        local_f = pathlib.Path(task["local_file"]) if task.get("local_file") else final_local_mp4
        if local_f.is_file():
            facts = verify_media_file(local_f, "video")
            is_sample = bool(
                meta.get("cache_source") == "sample_replay" or meta.get("sample_replay")
            )
            rel_ms = meta.get("release_ms")
            obs_delta: float | None = None
            batch_id = meta.get("batch_id")
            if not is_sample and not meta.get("runtime_cleaned") and (
                not batch_id or args.release_policy == "release_now" or meta.get("release_pending")
            ):
                release = release_batch_if_owned(driver, db_path, batch_id, expected_endpoint=meta["confirmed_endpoint"]) if batch_id else driver.stop_owned_session(meta["session_name"], meta["confirmed_endpoint"])
                if not release.get("runtime_cleaned"):
                    return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": provider_tid,
                            "message": "Colab 成片已取回；GPU 释放尚未确认。"}
                rel_ms = release.get("release_ms")
                obs_delta = observe_delta_after_stop(driver, runtime_cleaned=True,
                    usage_before=read_batch_usage_before(db_path, batch_id) if batch_id else meta.get("usage_before_cu"))
                task = ledger.update(attempt_id, meta_patch={"runtime_cleaned": True, "release_ms": rel_ms,
                                     "observed_balance_delta_cu": obs_delta})
            return {
                "ok": True,
                "state": "succeeded",
                "sampleReplay": is_sample,
                "attemptId": attempt_id,
                "providerTaskId": provider_tid,
                "outputMp4Path": str(local_f),
                "mediaFacts": facts,
                "usage": build_usage_summary(
                    task, facts=facts, release_ms=rel_ms, observed_delta=obs_delta
                ),
            }

    if status == "allocation_unconfirmed":
        return _allocation_unconfirmed_response(task)

    if status == "allocated_unlaunched":
        s_name = str(meta.get("session_name") or "")
        s_ep = str(meta.get("confirmed_endpoint") or "")
        partial_usage = None
        if s_name and s_ep:
            batch_id = meta.get("batch_id")
            stop_res = release_batch_if_owned(driver, db_path, batch_id, expected_endpoint=s_ep) if batch_id else driver.stop_owned_session(s_name, s_ep)
            if not stop_res.get("runtime_cleaned"):
                return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": provider_tid,
                        "message": "已分配的 Colab 实例仍待释放确认。"}
            obs_delta = observe_delta_after_stop(
                driver,
                runtime_cleaned=bool(stop_res.get("runtime_cleaned")),
                usage_before=read_batch_usage_before(db_path, batch_id) if batch_id else meta.get("usage_before_cu"),
            )
            updated_fail = ledger.update(
                attempt_id,
                status="failed",
                meta_patch={**stop_res, "observed_balance_delta_cu": obs_delta},
                error=task["error"] or "进程在分配 GPU 后、上传作业前中断；已安全释放该实例。",
            )
            partial_usage = build_partial_gpu_usage(
                updated_fail,
                release_ms=stop_res.get("release_ms"),
                observed_delta=obs_delta,
            )
        return {
            "ok": False,
            "state": "failed",
            "preSubmitRefusal": False,
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "message": task["error"] or "进程在分配 GPU 后、启动生成前中断；已安全释放本单 GPU。",
            **({"usage": partial_usage} if partial_usage else {}),
        }

    if status in ("failed", "precheck_failed"):
        partial_usage = build_partial_gpu_usage(task)
        return {
            "ok": False,
            "state": "failed",
            "preSubmitRefusal": bool(
                status == "precheck_failed" or meta.get("pre_submit_refusal")
            ),
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "message": task.get("error") or "Colab 视频生成失败。",
            **({"usage": partial_usage} if partial_usage else {}),
        }

    if status == "cancelled":
        partial_usage = build_partial_gpu_usage(task)
        return {
            "ok": True,
            "state": "cancelled",
            "notAllocated": bool(meta.get("not_allocated")),
            "sampleReplay": bool(
                meta.get("sample_replay") or meta.get("session_name") == "sample-replay"
            ),
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "message": task.get("error") or "已取消并释放本单 Colab GPU。",
            **({"usage": partial_usage} if partial_usage else {}),
        }

    s_name = str(meta.get("session_name") or "")
    s_ep = str(meta.get("confirmed_endpoint") or "")
    remote_job_dir = str(meta.get("remote_job_dir") or f"/content/jobs/{attempt_id}")

    if not s_name or not s_ep:
        return {
            "ok": True,
            "state": "unknown",
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "stableUnknown": True,
            "message": "缺少可证明归属的 Colab 会话与端点记录。",
        }

    live = driver.owned_session_info(s_name, expected_endpoint=s_ep)
    if live is None:
        u_before = read_batch_usage_before(db_path, meta.get("batch_id"))
        obs_delta = observe_delta_after_stop(
            driver,
            runtime_cleaned=True,
            usage_before=u_before if meta.get("batch_id") else meta.get("usage_before_cu"),
        )
        updated_fail = ledger.update(
            attempt_id,
            status="failed",
            meta_patch={"runtime_cleaned": True, "observed_balance_delta_cu": obs_delta},
            error=f"Colab 实例 {s_name} ({s_ep}) 已不在活跃会话列表中，无法取回未落盘产物。",
        )
        partial_usage = build_partial_gpu_usage(updated_fail, observed_delta=obs_delta)
        return {
            "ok": False,
            "state": "failed",
            "preSubmitRefusal": False,
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "message": f"Colab 实例 {s_name} 已结束或被回收。",
            **({"usage": partial_usage} if partial_usage else {}),
        }

    with tempfile.TemporaryDirectory(prefix="colab-query-") as tmp_str:
        tmp = pathlib.Path(tmp_str)
        status_local = tmp / "status.json"
        st_proc = driver.run(
            ["download", "-s", s_name, f"{remote_job_dir}/status.json", str(status_local)],
            timeout_s=45.0,
            check=False,
        )
        remote_status: dict[str, Any] = {}
        if st_proc.returncode == 0 and status_local.is_file():
            try:
                remote_status = json.loads(status_local.read_text(encoding="utf-8"))
            except ValueError:
                remote_status = {}

        batch_id = meta.get("batch_id")
        if batch_id and remote_status.get("state") not in ("succeeded", "failed"):
            with closing(sqlite3.connect(db_path)) as conn, conn:
                row = conn.execute("SELECT daemon_dir FROM colab_batches WHERE batch_id=? AND confirmed_endpoint=?",
                                   (batch_id, s_ep)).fetchone()
            if row is None:
                raise ColabOwnershipError("No matching daemon directory for the confirmed batch endpoint.")
            daemon_dir = row[0]
            exit_file = tmp / "daemon_exit.json"
            try:
                result = driver.run(["download", "-s", s_name, f"{daemon_dir}/daemon_exit.json", str(exit_file)], timeout_s=30.0, check=False)
            except ColabCommandError as exc:
                # 守护进程运行时退出文件尚不存在。辅助探测超时不能覆盖已读取的运行收据。
                if not exc.timed_out or remote_status.get("state") != "running":
                    raise
                return {
                    "ok": True, "state": "running", "attemptId": attempt_id, "providerTaskId": provider_tid,
                    "message": "已读取运行状态，退出收据查询超时，下次继续核对原实例。",
                    "usage": build_usage_summary(task, remote_meta=remote_status.get("meta")),
                }
            if result.returncode == 0:
                exit_code = json.loads(exit_file.read_text(encoding="utf-8"))["exit_code"]
                # 作业可能在第一次查询后、守护进程退出前刚完成；退出回执不能覆盖已写成片。
                st_proc = driver.run(["download", "-s", s_name, f"{remote_job_dir}/status.json", str(status_local)], timeout_s=45.0, check=False)
                remote_status = json.loads(status_local.read_text(encoding="utf-8")) if st_proc.returncode == 0 else {}
                if remote_status.get("state") not in ("succeeded", "failed"):
                    remote_status = {"state": "failed", "error": f"Colab 批次守护进程已退出（exit {exit_code}）；该镜头没有终态收据。"}
            elif status == "batch_enqueuing" and not remote_status:
                receipt = tmp / "enqueue_check.py"
                receipt.write_text(f"""from pathlib import Path
root = Path({daemon_dir!r})
entry = {meta["batch_queue_entry"]!r}
if any(p.is_file() for p in (root / (entry + '.published'), root / 'inbox' / entry,
                            root / 'processed' / entry, root / 'processed' / (entry + '.running'))):
    print('frame_batch_published')
""", encoding="utf-8")
                observed = driver.run(["exec", "-s", s_name, "--timeout", "15", "-f", str(receipt)], timeout_s=25.0, check=False)
                if "frame_batch_published" not in observed.stdout.splitlines():
                    return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": provider_tid,
                            "message": "尚未确认原批次入队，不重复提交。", "usage": build_usage_summary(task)}
        if status == "batch_enqueuing" and remote_status.get("state") != "failed":
            task = ledger.update(attempt_id, status="submitted", meta_patch={"job_launched": True}, error=None)

        r_state = str(remote_status.get("state") or "running")
        if r_state == "failed":
            err_msg = str(remote_status.get("error") or "远端 LTX-2.5 生成失败。")
            batch_id = meta.get("batch_id")
            u_before = read_batch_usage_before(db_path, str(batch_id)) if batch_id else None
            if batch_id:
                stop_res = release_batch_if_owned(driver, db_path, str(batch_id), expected_endpoint=s_ep)
                cleaned = bool(stop_res.get("released"))
            else:
                stop_res = driver.stop_owned_session(s_name, s_ep)
                cleaned = bool(stop_res.get("runtime_cleaned"))
            obs_delta = observe_delta_after_stop(
                driver,
                runtime_cleaned=cleaned,
                usage_before=u_before if meta.get("batch_id") else meta.get("usage_before_cu"),
            )
            rmeta_fail = remote_status.get("meta") if isinstance(remote_status.get("meta"), dict) else {}
            updated_fail = ledger.update(
                attempt_id,
                status="failed",
                meta_patch={
                    **stop_res,
                    "observed_balance_delta_cu": obs_delta,
                    **({"stage_timings_ms": rmeta_fail.get("stage_timings_ms")} if rmeta_fail.get("stage_timings_ms") else {}),
                    **({"gpu_name": rmeta_fail.get("gpu_name")} if rmeta_fail.get("gpu_name") else {}),
                },
                error=err_msg,
            )
            partial_usage = build_partial_gpu_usage(
                updated_fail,
                release_ms=stop_res.get("release_ms"),
                observed_delta=obs_delta,
            )
            return {
                "ok": False,
                "state": "failed",
                "preSubmitRefusal": False,
                "attemptId": attempt_id,
                "providerTaskId": provider_tid,
                "message": err_msg,
                **({"usage": partial_usage} if partial_usage else {}),
            }

        if r_state != "succeeded":
            return {
                "ok": True,
                "state": "running",
                "attemptId": attempt_id,
                "providerTaskId": provider_tid,
                "usage": build_usage_summary(task, remote_meta=remote_status.get("meta")),
            }

        # Download output.mp4 + meta.json BEFORE releasing GPU
        t_dl = time.monotonic()
        part_mp4 = final_local_mp4.with_suffix(".part.mp4")
        part_mp4.unlink(missing_ok=True)
        driver.run(
            ["download", "-s", s_name, f"{remote_job_dir}/output.mp4", str(part_mp4)],
            timeout_s=300.0,
            check=True,
        )
        facts = verify_media_file(part_mp4, "video")
        part_mp4.replace(final_local_mp4)
        facts["path"] = str(final_local_mp4)

        remote_meta: dict[str, Any] = (
            remote_status.get("meta") if isinstance(remote_status.get("meta"), dict) else {}
        )
        if not remote_meta:
            meta_local = tmp / "meta.json"
            m_proc = driver.run(
                ["download", "-s", s_name, f"{remote_job_dir}/meta.json", str(meta_local)],
                timeout_s=45.0,
                check=False,
            )
            if m_proc.returncode == 0 and meta_local.is_file():
                try:
                    remote_meta = json.loads(meta_local.read_text(encoding="utf-8"))
                except ValueError:
                    remote_meta = {}
        dl_ms = int(round((time.monotonic() - t_dl) * 1000))

        task = ledger.update(attempt_id, status="downloaded", local_file=final_local_mp4,
                             file_sha256=facts["sha256"], meta_patch={"media_facts": facts, "remote_meta": remote_meta,
                             "download_ms": dl_ms}, error=None)
        # Release policy: single-shot releases immediately; batch releases on last shot or explicit request
        batch_id = meta.get("batch_id")
        release_ms = None
        runtime_cleaned = False
        observed_delta: float | None = None
        batch_usage_before: float | None = None

        if batch_id:
            conn = sqlite3.connect(str(db_path), timeout=30.0)
            conn.row_factory = sqlite3.Row
            try:
                conn.execute(
                    """UPDATE colab_batches SET completed_shots = (SELECT count(DISTINCT json_extract(request_json,'$.shot_seq'))
                       FROM external_tasks WHERE kind='colab_ltx_web' AND status='downloaded' AND json_extract(external_meta_json,'$.batch_id')=?),
                       updated_at = ? WHERE batch_id = ?""",
                    (str(batch_id), utc_now_iso(), str(batch_id)),
                )
                conn.commit()
                b_row = conn.execute(
                    "SELECT * FROM colab_batches WHERE batch_id = ?", (str(batch_id),)
                ).fetchone()
                if b_row is not None and isinstance(b_row["usage_before_cu"], (int, float)):
                    batch_usage_before = float(b_row["usage_before_cu"])
            finally:
                conn.close()
            should_release = args.release_policy == "release_now" or (
                b_row is not None and int(b_row["completed_shots"]) >= int(b_row["total_shots"])
            )
            if should_release:
                ledger.update(attempt_id, meta_patch={"release_pending": True})
                b_stop = release_batch_if_owned(driver, db_path, str(batch_id), expected_endpoint=s_ep)
                release_ms = b_stop.get("release_ms")
                runtime_cleaned = bool(b_stop.get("released"))
        else:
            stop_res = driver.stop_owned_session(s_name, s_ep)
            release_ms = stop_res.get("release_ms")
            runtime_cleaned = bool(stop_res.get("runtime_cleaned"))

        effective_before = (
            batch_usage_before if batch_id else meta.get("usage_before_cu")
        )
        observed_delta = observe_delta_after_stop(
            driver,
            runtime_cleaned=runtime_cleaned,
            usage_before=effective_before,
        )

        updated_task = ledger.update(
            attempt_id,
            status="downloaded",
            local_file=final_local_mp4,
            file_sha256=facts["sha256"],
            meta_patch={
                "media_facts": facts,
                "remote_meta": remote_meta,
                "cache_source": remote_meta.get("cache_source"),
                "gpu_name": remote_meta.get("gpu_name"),
                "stage_timings_ms": remote_meta.get("stage_timings_ms"),
                "download_ms": dl_ms,
                "release_ms": release_ms,
                "runtime_cleaned": runtime_cleaned,
                "observed_balance_delta_cu": observed_delta,
            },
            error=None,
        )
        if (not batch_id or should_release) and not runtime_cleaned:
            return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": provider_tid,
                    "message": "Colab 成片已取回；GPU 释放尚未确认。"}
        return {
            "ok": True,
            "state": "succeeded",
            "sampleReplay": False,
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "outputMp4Path": str(final_local_mp4),
            "mediaFacts": facts,
            "usage": build_usage_summary(
                updated_task,
                facts=facts,
                remote_meta=remote_meta,
                release_ms=release_ms,
                observed_delta=observed_delta,
            ),
        }


def cmd_cancel(args: argparse.Namespace) -> dict[str, Any]:
    state_root, ledger, driver = resolve_web_driver_and_ledger(args)
    db_path = state_root / "tasks.db"
    attempt_id = args.attempt_id.strip()

    task = ledger.get(attempt_id)
    if task is not None and (task["kind"] != "colab_ltx_web" or (args.request_identity is not None and args.request_identity != task["idempotency_key"])):
        raise ColabOwnershipError("Colab attempt identity does not match the saved request.")
    if not task:
        # Never allocated in local ledger -> 0-CU safe cancelled
        return {
            "ok": True,
            "state": "cancelled",
            "notAllocated": True,
            "attemptId": attempt_id,
            "message": "任务尚未向 Colab 发起分配，已直接取消。",
        }

    if task["status"] in ("allocating", "allocation_unconfirmed"):
        task = reconcile_interrupted_allocation(driver, ledger, task)

    status = task["status"]
    meta = dict(task.get("external_meta") or {})
    provider_tid = task.get("external_id")

    if status == "cancelled":
        partial_usage = build_partial_gpu_usage(task)
        return {
            "ok": True,
            "state": "cancelled",
            "notAllocated": bool(meta.get("not_allocated")),
            "sampleReplay": bool(
                meta.get("sample_replay") or meta.get("session_name") == "sample-replay"
            ),
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "message": "已取消（幂等重放）。",
            **({"usage": partial_usage} if partial_usage else {}),
        }

    if status == "downloaded":
        local_f = pathlib.Path(task["local_file"]) if task.get("local_file") else None
        if local_f and local_f.is_file():
            # Ensure any warm batch session is still cleaned up if cancel happened mid-batch!
            if meta.get("batch_id") and not meta.get("runtime_cleaned"):
                release = release_batch_if_owned(driver, db_path, str(meta["batch_id"]), expected_endpoint=meta.get("confirmed_endpoint"))
                if not release["released"]:
                    return {"ok": True, "state": "unknown", "attemptId": attempt_id, "providerTaskId": provider_tid,
                            "message": "本批次已取回成片，但 GPU 释放仍待确认。"}
                observed = observe_delta_after_stop(driver, runtime_cleaned=True,
                    usage_before=read_batch_usage_before(db_path, meta["batch_id"]))
                task = ledger.update(attempt_id, meta_patch={"runtime_cleaned": True, "release_ms": release["release_ms"],
                                     "observed_balance_delta_cu": observed})
            elif not meta.get("runtime_cleaned") and str(meta.get("session_name") or "") != "sample-replay":
                # 单镜任务下载后在释放前触发取消或崩溃：必须确认停掉归属 GPU 实例，避免泄露计费。
                s_name = str(meta.get("session_name") or "")
                s_ep = str(meta.get("confirmed_endpoint") or "")
                if s_name and s_ep:
                    stop_res = driver.stop_owned_session(s_name, s_ep)
                    if not stop_res["runtime_cleaned"]:
                        ledger.update(attempt_id, meta_patch=stop_res)
                        return {
                            "ok": True,
                            "state": "unknown",
                            "attemptId": attempt_id,
                            "providerTaskId": provider_tid,
                            "stableUnknown": True,
                            "message": str(stop_res.get("error") or "本单已取回成片，但 GPU 释放仍待确认。"),
                        }
                    observed = observe_delta_after_stop(
                        driver,
                        runtime_cleaned=True,
                        usage_before=meta.get("usage_before_cu"),
                    )
                    task = ledger.update(
                        attempt_id,
                        meta_patch={**stop_res, "observed_balance_delta_cu": observed},
                    )
            facts = verify_media_file(local_f, "video")
            return {
                "ok": True,
                "state": "succeeded",
                "sampleReplay": bool(
                    meta.get("cache_source") == "sample_replay" or meta.get("sample_replay")
                ),
                "attemptId": attempt_id,
                "providerTaskId": provider_tid,
                "outputMp4Path": str(local_f),
                "mediaFacts": facts,
                "usage": build_usage_summary(task, facts=facts),
            }

    if status == "allocation_unconfirmed":
        return _allocation_unconfirmed_response(task)

    if status in ("prepared", "precheck_failed"):
        ledger.update(
            attempt_id,
            status="cancelled",
            meta_patch={"not_allocated": True, "runtime_cleaned": True},
            error="取消于分配前。",
        )
        return {
            "ok": True,
            "state": "cancelled",
            "notAllocated": True,
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
        }

    s_name = str(meta.get("session_name") or "")
    s_ep = str(meta.get("confirmed_endpoint") or "")

    if s_name == "sample-replay":
        ledger.update(
            attempt_id,
            status="cancelled",
            meta_patch={"sample_replay": True, "runtime_cleaned": True},
        )
        return {
            "ok": True,
            "state": "cancelled",
            "sampleReplay": True,
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
        }

    if meta.get("batch_id"):
        u_before = read_batch_usage_before(db_path, str(meta["batch_id"]))
        b_res = release_batch_if_owned(driver, db_path, str(meta["batch_id"]), expected_endpoint=s_ep if s_ep else None)
        cleaned = bool(b_res.get("released"))
        if not cleaned:
            return {
                "ok": True,
                "state": "unknown",
                "attemptId": attempt_id,
                "providerTaskId": provider_tid,
                "stableUnknown": True,
                "message": str(b_res.get("error") or "批次实例释放未确认"),
            }
        rel_ms = b_res.get("release_ms")
        obs_delta = observe_delta_after_stop(
            driver,
            runtime_cleaned=bool(b_res.get("released")),
            usage_before=u_before if meta.get("batch_id") else meta.get("usage_before_cu"),
        )
        updated_cancel = ledger.update(
            attempt_id,
            status="cancelled",
            meta_patch={
                "runtime_cleaned": True,
                "release_ms": rel_ms,
                "observed_balance_delta_cu": obs_delta,
            },
            error="用户取消并已释放批次 Colab GPU。",
        )
        partial_usage = build_partial_gpu_usage(
            updated_cancel, release_ms=rel_ms, observed_delta=obs_delta
        )
        return {
            "ok": True,
            "state": "cancelled",
            "notAllocated": False,
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            **({"usage": partial_usage} if partial_usage else {}),
        }

    if not s_name or not s_ep:
        return {
            "ok": True,
            "state": "unknown",
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "stableUnknown": True,
            "message": "无已确认会话归属信息，拒绝盲停其他会话。",
        }

    stop_res = driver.stop_owned_session(s_name, s_ep)
    if not stop_res["runtime_cleaned"]:
        ledger.update(attempt_id, meta_patch=stop_res)
        return {
            "ok": True,
            "state": "unknown",
            "attemptId": attempt_id,
            "providerTaskId": provider_tid,
            "stableUnknown": True,
            "message": str(stop_res.get("error") or "停止本单 Colab GPU 未获确认"),
        }

    rel_ms = stop_res.get("release_ms")
    obs_delta = observe_delta_after_stop(
        driver,
        runtime_cleaned=True,
        usage_before=meta.get("usage_before_cu"),
    )
    updated_cancel = ledger.update(
        attempt_id,
        status="cancelled",
        meta_patch={**stop_res, "observed_balance_delta_cu": obs_delta},
        error="用户取消并已释放本单 Colab GPU。",
    )
    partial_usage = build_partial_gpu_usage(
        updated_cancel, release_ms=rel_ms, observed_delta=obs_delta
    )
    return {
        "ok": True,
        "state": "cancelled",
        "notAllocated": False,
        "attemptId": attempt_id,
        "providerTaskId": provider_tid,
        **({"usage": partial_usage} if partial_usage else {}),
    }


def cmd_release_batch(args: argparse.Namespace) -> dict[str, Any]:
    state_root, ledger, driver = resolve_web_driver_and_ledger(args)
    db_path = state_root / "tasks.db"
    if not args.attempt_id:
        return release_batch_if_owned(driver, db_path, args.batch_id.strip())
    task = ledger.get(args.attempt_id)
    if task is None or task["kind"] != "colab_ltx_web":
        raise ColabOwnershipError("Could not find the saved Colab attempt for release.")
    meta = task["external_meta"]
    batch_id = meta.get("batch_id")
    if batch_id != args.batch_id or not meta.get("confirmed_endpoint"):
        raise ColabOwnershipError("The request does not match the saved Colab release receipt.")
    if meta.get("runtime_cleaned"):
        return {"released": True, "usage": build_usage_summary(task)}
    result = (release_batch_if_owned(driver, db_path, batch_id, expected_endpoint=meta["confirmed_endpoint"]) if batch_id
              else driver.stop_owned_session(meta["session_name"], meta["confirmed_endpoint"]))
    if not result.get("runtime_cleaned"):
        return {"released": False}
    observed = observe_delta_after_stop(driver, runtime_cleaned=True,
        usage_before=read_batch_usage_before(db_path, batch_id) if batch_id else meta.get("usage_before_cu"))
    task = ledger.update(args.attempt_id, meta_patch={"runtime_cleaned": True, "release_ms": result["release_ms"],
                         "observed_balance_delta_cu": observed})
    return {"released": True, "usage": build_usage_summary(task)}


# --- Manual CLI Commands (`run`, `recover`, `cleanup`, `plan-cu`, `benchmark-compare`) --------


def prepare_first_frame(
    *,
    first_frame: str | None,
    frame_blob_id: str | None,
    frame_client: FrameClient,
    staging_dir: pathlib.Path,
) -> pathlib.Path:
    if first_frame:
        path = pathlib.Path(first_frame).expanduser().resolve()
        verify_media_file(path, "image")
        return path
    if frame_blob_id:
        downloaded = frame_client.download_blob(frame_blob_id, staging_dir / f"{frame_blob_id}.img")
        facts = verify_media_file(downloaded, "image")
        ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}[facts["mime_type"]]
        renamed = downloaded.with_suffix(ext)
        downloaded.rename(renamed)
        return renamed
    raise ValueError("Provide either --first-frame PATH or --frame-blob-id BLOB_ID.")


def try_recover_existing_colab_task(
    driver: ColabCliDriver,
    ledger: TaskLedger,
    task: dict[str, Any],
    output_path: pathlib.Path,
    *,
    stop_after_check: bool = True,
) -> dict[str, Any] | None:
    meta = task.get("external_meta") or {}
    parsed_s, parsed_ep, _ = parse_provider_task_id(task.get("external_id"))
    session_name = str(meta.get("session_name") or meta.get("colab_session") or parsed_s or task.get("external_id") or "")
    confirmed_ep = str(meta.get("confirmed_endpoint") or meta.get("colab_endpoint") or parsed_ep or "")
    remote_job_dir = meta.get("remote_job_dir")
    if not session_name or session_name == "?" or not remote_job_dir:
        return None

    info = driver.owned_session_info(session_name, expected_endpoint=confirmed_ep or None)
    if not info:
        ledger.update(
            task["task_id"],
            status="failed",
            meta_patch={"runtime_cleaned": True},
            error="Previous Colab session is no longer active on server; GPU already released.",
        )
        return None
    confirmed_ep = confirmed_ep or info["endpoint"]

    remote_mp4 = f"{remote_job_dir}/output.mp4"
    remote_status = f"{remote_job_dir}/status.json"
    with tempfile.TemporaryDirectory(prefix="colab-recover-") as tmp:
        status_local = pathlib.Path(tmp) / "status.json"
        st_proc = driver.run(
            ["download", "-s", session_name, remote_status, str(status_local)],
            timeout_s=60.0,
            check=False,
        )
        remote_state = None
        if st_proc.returncode == 0 and status_local.is_file():
            try:
                remote_state = json.loads(status_local.read_text(encoding="utf-8"))
            except ValueError:
                remote_state = None

        output_path.parent.mkdir(parents=True, exist_ok=True)
        dl_proc = driver.run(
            ["download", "-s", session_name, remote_mp4, str(output_path)],
            timeout_s=180.0,
            check=False,
        )
        if dl_proc.returncode == 0 and output_path.is_file():
            try:
                facts = verify_media_file(output_path, "video")
                cleanup = driver.stop_owned_session(session_name, confirmed_ep)
                return ledger.update(
                    task["task_id"],
                    status="downloaded",
                    local_file=output_path,
                    file_sha256=facts["sha256"],
                    meta_patch={
                        "recovered_from_timeout": True,
                        "media_facts": facts,
                        **cleanup,
                    },
                    error=None,
                )
            except MediaValidationError:
                output_path.unlink(missing_ok=True)

        if remote_state and remote_state.get("state") == "running" and not stop_after_check:
            return task

        cleanup = driver.stop_owned_session(session_name, confirmed_ep)
        err_detail = (
            remote_state.get("error")
            if isinstance(remote_state, dict) and remote_state.get("error")
            else "Remote output.mp4 was not ready; owned runtime stopped to prevent CU leak."
        )
        ledger.update(task["task_id"], status="failed", meta_patch=cleanup, error=str(err_detail))
        return None


def cmd_run(args: argparse.Namespace) -> dict[str, Any]:
    preset_cfg = PRESETS[args.preset]
    dims = preset_cfg[args.aspect]
    gpu = (args.gpu or preset_cfg["default_gpu"]).upper()
    num_frames = snap_frames(args.duration_sec, args.fps)

    state_root, ledger, driver = resolve_web_driver_and_ledger(args)
    frame_client = FrameClient(base_url=args.frame_url)

    with tempfile.TemporaryDirectory(prefix="ltx-input-") as staging_str:
        staging = pathlib.Path(staging_str)
        local_first_frame = prepare_first_frame(
            first_frame=args.first_frame,
            frame_blob_id=args.frame_blob_id,
            frame_client=frame_client,
            staging_dir=staging,
        )
        first_frame_sha = sha256_file(local_first_frame)
        request_spec = {
            "model": "Lightricks/LTX-2.5-distilled",
            "model_revision": args.model_revision,
            "backend": args.backend,
            "prompt": args.prompt.strip(),
            "first_frame_sha256": first_frame_sha,
            "preset": args.preset,
            "aspect": args.aspect,
            "num_frames": num_frames,
            "fps": args.fps,
            "seed": args.seed,
            "exact_16_9_crop": not args.no_exact_crop,
        }
        # 仅在质量参数偏离历史默认值（conv/fp8-cast/auto）时纳入幂等键，保持旧本地账本命中同时隔离新设置。
        idem_spec = dict(request_spec)
        for key, default in HISTORICAL_REQUEST_QUALITY_DEFAULTS.items():
            val = getattr(args, key)
            if val != default:
                idem_spec[key] = val
        idem_key = args.task_id or make_idempotency_key("colab_ltx", idem_spec)
        task_id = args.task_id or make_task_id("ltx", idem_key)

        out_dir = (
            pathlib.Path(args.out_dir).expanduser().resolve()
            if args.out_dir
            else (state_root / "outputs" / "colab-ltx")
        )
        out_dir.mkdir(parents=True, exist_ok=True)
        final_local_mp4 = out_dir / f"{task_id}.mp4"
        session_name = sanitize_session_slug(task_id, "vf-ltx")
        remote_job_dir = f"/content/jobs/{task_id}"

        task, created = ledger.create_or_get(
            task_id=task_id,
            kind="colab_ltx",
            idempotency_key=idem_key,
            request={
                **request_spec,
                "vae_variant": args.vae_variant,
                "quantization": args.quantization,
                "offload": args.offload,
                "gpu": gpu,
                "conversation_id": args.conversation_id,
            },
            external_meta={"session_name": session_name, "remote_job_dir": remote_job_dir},
        )

        if not created:
            saved_request = task["request"]
            mismatched = [
                f"{key}: saved={saved_request.get(key, default)!r} != requested={getattr(args, key)!r}"
                for key, default in HISTORICAL_REQUEST_QUALITY_DEFAULTS.items()
                if getattr(args, key) != saved_request.get(key, default)
            ]
            if mismatched:
                raise ColabOwnershipError(
                    f"Cannot reuse Colab task {task_id!r} with different quality settings ({', '.join(mismatched)}); "
                    "use a new --task-id."
                )

        if not created and not args.force_new:
            existing_file = pathlib.Path(task["local_file"]) if task.get("local_file") else final_local_mp4
            if task["status"] in ("downloaded", "ingested") and existing_file.is_file():
                facts = verify_media_file(existing_file, "video")
                if args.conversation_id and not task.get("frame_receipt"):
                    receipt = frame_client.ingest_media(args.conversation_id, existing_file)
                    task = ledger.update(task_id, status="ingested", frame_receipt=receipt)
                return {**task, "replayed": True, "media_facts": facts}

            if task["status"] in ("submitted", "timeout_unknown"):
                recovered = try_recover_existing_colab_task(
                    driver, ledger, task, final_local_mp4, stop_after_check=not args.keep_on_timeout
                )
                if recovered and recovered["status"] == "downloaded":
                    if args.conversation_id:
                        receipt = frame_client.ingest_media(args.conversation_id, final_local_mp4)
                        recovered = ledger.update(task_id, status="ingested", frame_receipt=receipt)
                    return {**recovered, "replayed": True}
                if recovered and recovered["status"] in ("submitted", "timeout_unknown"):
                    raise RuntimeError(
                        f"Task {task_id} is still running on owned Colab session {session_name}."
                    )

        gpu_candidates = [gpu]
        if args.gpu_fallbacks:
            for cand in args.gpu_fallbacks.split(","):
                c = cand.strip().upper()
                if c and c not in gpu_candidates:
                    gpu_candidates.append(c)

        ledger.update(task_id, status="allocating", meta_patch={"session_name": session_name})
        started_wall = time.monotonic()
        t_alloc = time.monotonic()
        allocated_gpu, confirmed_ep = allocate_owned_session(
            driver, session_name=session_name, gpu_candidates=gpu_candidates, high_mem=bool(args.high_mem)
        )
        alloc_ms = int(round((time.monotonic() - t_alloc) * 1000))
        preserve_runtime = False
        cleanup_report: dict[str, Any] = {
            "session_name": session_name,
            "confirmed_endpoint": confirmed_ep,
            "runtime_cleaned": False,
        }

        try:
            ledger.update(
                task_id,
                status="submitted",
                external_id=session_name,
                meta_patch={
                    "session_name": session_name,
                    "colab_session": session_name,
                    "confirmed_endpoint": confirmed_ep,
                    "colab_endpoint": confirmed_ep,
                    "gpu": allocated_gpu,
                    "queue_alloc_ms": alloc_ms,
                    "remote_job_dir": remote_job_dir,
                    "runtime_cleaned": False,
                },
                error=None,
            )

            cache_dir = "/content/models/ltx-2.5"
            if args.mount_drive:
                driver.run(["drivemount", "-s", session_name, "/content/drive"], timeout_s=180.0, check=True)
                cache_dir = args.drive_cache_dir

            remote_first_frame = f"{remote_job_dir}/first_frame{local_first_frame.suffix.lower()}"
            init_py = staging / "init_job_dir.py"
            init_py.write_text(
                f"import os; os.makedirs({remote_job_dir!r}, exist_ok=True); print('job_dir_ready')\n",
                encoding="utf-8",
            )
            driver.run(["exec", "-s", session_name, "--timeout", "60", "-f", str(init_py)], timeout_s=90.0)
            driver.run(
                ["upload", "-s", session_name, str(local_first_frame), remote_first_frame],
                timeout_s=180.0,
                check=True,
            )

            hf_token = read_hf_token_secure(args)
            job_config = {
                "task_id": task_id,
                "backend": args.backend,
                "model_revision": args.model_revision,
                "remote_job_dir": remote_job_dir,
                "remote_first_frame": remote_first_frame,
                "prompt": args.prompt.strip(),
                "gen_width": dims["gen_w"],
                "gen_height": dims["gen_h"],
                "target_width": dims["out_w"],
                "target_height": dims["out_h"],
                "exact_16_9_crop": not args.no_exact_crop,
                "duration_sec": args.duration_sec,
                "num_frames": num_frames,
                "fps": args.fps,
                "seed": args.seed,
                "mute_audio": bool(args.mute_audio),
                "cache_dir": cache_dir,
                "vae_variant": args.vae_variant,
                "quantization": args.quantization,
                "offload": args.offload,
                "enhance_prompt": args.enhance_prompt,
                "hf_token": hf_token,
            }
            local_job_cfg = staging / "job_config.json"
            local_job_cfg.write_text(json.dumps(job_config, ensure_ascii=False, indent=2), encoding="utf-8")
            os.chmod(local_job_cfg, 0o600)
            remote_job_cfg = f"{remote_job_dir}/job_config.json"
            driver.run(
                ["upload", "-s", session_name, str(local_job_cfg), remote_job_cfg],
                timeout_s=60.0,
                check=True,
            )
            exec_args = [
                "exec",
                "-s",
                session_name,
                "--timeout",
                str(args.idle_timeout_sec),
                "--env",
                f"LTX_JOB_CONFIG_FILE={remote_job_cfg}",
                "-f",
                str(WORKER_SCRIPT),
            ]
            driver.run(exec_args, timeout_s=args.wall_timeout_sec, check=True, stream=True)

            tmp_mp4 = final_local_mp4.with_suffix(".part.mp4")
            tmp_mp4.unlink(missing_ok=True)
            driver.run(
                ["download", "-s", session_name, f"{remote_job_dir}/output.mp4", str(tmp_mp4)],
                timeout_s=300.0,
                check=True,
            )
            facts = verify_media_file(tmp_mp4, "video")
            tmp_mp4.replace(final_local_mp4)
            facts["path"] = str(final_local_mp4)

            remote_meta: dict[str, Any] = {}
            meta_local = staging / "meta.json"
            meta_proc = driver.run(
                ["download", "-s", session_name, f"{remote_job_dir}/meta.json", str(meta_local)],
                timeout_s=60.0,
                check=False,
            )
            if meta_proc.returncode == 0 and meta_local.is_file():
                try:
                    remote_meta = json.loads(meta_local.read_text(encoding="utf-8"))
                except ValueError:
                    remote_meta = {}

            elapsed_hr = (time.monotonic() - started_wall) / 3600.0
            est_cu = round(elapsed_hr * CU_RATES_PER_HOUR.get(allocated_gpu, 10.0), 3)
            task = ledger.update(
                task_id,
                status="downloaded",
                local_file=final_local_mp4,
                file_sha256=facts["sha256"],
                meta_patch={
                    "media_facts": facts,
                    "remote_meta": remote_meta,
                    "cu_estimated": est_cu,
                },
                error=None,
            )
        except ColabCommandError as exc:
            if exc.timed_out:
                current_task = ledger.get(task_id)
                assert current_task is not None
                probed = try_recover_existing_colab_task(
                    driver, ledger, current_task, final_local_mp4, stop_after_check=not args.keep_on_timeout
                )
                if probed and probed["status"] == "downloaded":
                    preserve_runtime = True  # already stopped inside try_recover
                    task = probed
                else:
                    preserve_runtime = bool(args.keep_on_timeout)
                    ledger.update(
                        task_id,
                        status="timeout_unknown" if preserve_runtime else "failed",
                        error=str(exc),
                    )
                    raise
            else:
                ledger.update(task_id, status="failed", error=str(exc))
                raise
        except BaseException as exc:
            ledger.update(task_id, status="failed", error=f"{type(exc).__name__}: {exc}")
            raise
        finally:
            if not preserve_runtime:
                cleanup_report = driver.stop_owned_session(session_name, confirmed_ep)
                ledger.update(task_id, meta_patch=cleanup_report)

    target_conv_id = args.conversation_id
    if not target_conv_id and args.auto_create_conversation and task["status"] == "downloaded":
        created_conv = frame_client.create_conversation(args.auto_create_conversation)
        target_conv_id = str(created_conv.get("conversationId") or created_conv.get("id"))
    if target_conv_id and task["status"] == "downloaded":
        receipt = frame_client.ingest_media(target_conv_id, final_local_mp4)
        task = ledger.update(
            task_id,
            status="ingested",
            frame_receipt=receipt,
            meta_patch={"conversation_id": target_conv_id},
        )

    latest = ledger.get(task_id)
    assert latest is not None
    return {**latest, "replayed": False, "cleanup": cleanup_report}


def cmd_recover(args: argparse.Namespace) -> dict[str, Any]:
    state_root, ledger, driver = resolve_web_driver_and_ledger(args)
    task = ledger.get(args.task_id)
    if not task:
        raise KeyError(f"Unknown task_id: {args.task_id}")
    out_dir = state_root / "outputs" / "colab-ltx"
    out_path = pathlib.Path(task["local_file"]) if task.get("local_file") else (out_dir / f"{args.task_id}.mp4")
    recovered = try_recover_existing_colab_task(
        driver, ledger, task, out_path, stop_after_check=not args.keep_alive
    )
    if recovered and recovered["status"] == "downloaded":
        conv_id = args.conversation_id or (recovered["request"] or {}).get("conversation_id")
        if conv_id and not recovered.get("frame_receipt"):
            receipt = FrameClient(base_url=args.frame_url).ingest_media(conv_id, out_path)
            recovered = ledger.update(args.task_id, status="ingested", frame_receipt=receipt)
        return recovered
    latest = ledger.get(args.task_id)
    assert latest is not None
    return latest


def cmd_cleanup(args: argparse.Namespace) -> dict[str, Any]:
    """Explicit developer CLI cleanup ONLY (never called by web native port)."""
    _, _, driver = resolve_web_driver_and_ledger(args)
    sessions = driver.list_sessions()
    stopped: list[dict[str, Any]] = []
    for item in sessions:
        name = item["name"]
        if name == "?":
            continue
        if args.session and name == args.session:
            stopped.append(driver.stop_owned_session(name, item["endpoint"]))
        elif args.all:
            stopped.append(driver.stop_owned_session(name, item["endpoint"]))
    return {"inspected": len(sessions), "stopped": stopped}


def cmd_plan_cu(args: argparse.Namespace) -> dict[str, Any]:
    monthly_cu = args.monthly_cu
    reserve_cu = round(monthly_cu * args.reserve_ratio, 1)
    usable_cu = round(monthly_cu - reserve_cu, 1)

    profiles = [
        {
            "tier": "720p Baseline Fallback (1280x704 -> 1280x720, 5s, 121f)",
            "gpu": "T4 (15GB SM75, scaled-FP16 shim + disk/cpu offload)",
            "cu_per_hour": CU_RATES_PER_HOUR["T4"],
            "cold_start_min": 55.1,
            "drive_cached_single_shot_min": 28.0,
            "warm_session_per_shot_min": 22.0,
        },
        {
            "tier": "720p Recommended Ampere/Ada (1280x704 -> 1280x720, 5s, 121f)",
            "gpu": "L4 (24GB SM89, native bf16/fp8-cast + cpu offload)",
            "cu_per_hour": CU_RATES_PER_HOUR["L4"],
            "cold_start_min": 14.0,
            "drive_cached_single_shot_min": 3.2,
            "warm_session_per_shot_min": 1.8,
        },
        {
            "tier": "1080p Production Fast (1920x1088 -> 1920x1080, 5s, 121f)",
            "gpu": "A100 (40GB/80GB SM80, native bf16)",
            "cu_per_hour": CU_RATES_PER_HOUR["A100"],
            "cold_start_min": 11.0,
            "drive_cached_single_shot_min": 2.4,
            "warm_session_per_shot_min": 1.1,
        },
    ]

    estimates = []
    for p in profiles:
        rate = p["cu_per_hour"]
        cu_cold = round(rate * (p["cold_start_min"] / 60.0), 3)
        cu_cached = round(rate * (p["drive_cached_single_shot_min"] / 60.0), 3)
        batch_n = max(1, args.batch_shots)
        cu_batch_per_shot = round(
            rate * ((2.0 + batch_n * p["warm_session_per_shot_min"]) / 60.0) / batch_n, 3
        )
        estimates.append(
            {
                **p,
                "cu_per_shot_cold_no_cache": cu_cold,
                "cu_per_shot_drive_cached_ephemeral": cu_cached,
                f"cu_per_shot_batch_of_{batch_n}": cu_batch_per_shot,
                "monthly_shots_ephemeral_cached": math.floor(usable_cu / max(cu_cached, 0.001)),
                f"monthly_shots_batch_of_{batch_n}": math.floor(usable_cu / max(cu_batch_per_shot, 0.001)),
            }
        )

    live_usage: str | None = None
    if args.query_live:
        _, _, driver = resolve_web_driver_and_ledger(args)
        proc = driver.run(["usage"], timeout_s=30.0, check=False)
        live_usage = (proc.stdout or proc.stderr).strip()

    return {
        "assumptions_only": True,
        "monthly_budget_cu": monthly_cu,
        "safety_reserve_cu": reserve_cu,
        "usable_production_cu": usable_cu,
        "batch_shots_assumed": args.batch_shots,
        "live_account_usage": live_usage,
        "profiles": estimates,
    }


def cmd_benchmark_compare(args: argparse.Namespace) -> dict[str, Any]:
    """Compare saved Frame Run responses; never call a provider or treat an offline fixture as a measurement."""
    results = []
    cases = {"uncached", "empty-drive", "persistent-first", "warm-three"}
    for spec in args.run_json:
        case, sep, file = spec.partition("=")
        if not sep or case not in cases or not file:
            raise ValueError("Use --run-json <uncached|empty-drive|persistent-first|warm-three>=<Run.json>")
        run = json.loads(pathlib.Path(file).read_text(encoding="utf-8"))
        shots = [op for op in run["operations"] if op.get("usage", {}).get("externalUnit") == "colab_cu"]
        usage = [op["usage"] for op in shots]
        timing = run.get("colabTiming", {})
        playable = bool(usage) and all(
            op["state"] == "succeeded" and op["media"] is not None
            and item.get("resolution") == "720p" and (item.get("width"), item.get("height")) in ((1280, 720), (720, 1280))
            and isinstance(item.get("mediaDurationMs"), int) and 4900 <= item["mediaDurationMs"] <= 5100
            and item.get("accelerator") and item.get("modelRevision", "").endswith("@" + DEFAULT_WEB_MODEL_REVISION)
            for op, item in zip(shots, usage)
        )
        measured = args.evidence == "frame-web" and run["state"] == "succeeded" and playable and all(
            item.get("colab", {}).get("measurementSource") == "remote_worker"
            and item.get("cacheSource") != "sample_replay" and not re.search(r"mock|simulat", item["accelerator"], re.I)
            for item in usage
        )
        first = usage[0] if usage else {}
        drive = first.get("colab", {})
        cache = drive.get("driveWeightCache", {})
        if case == "persistent-first":
            measured = (measured and len(usage) == 1 and first.get("cacheSource") == "drive_cache"
                        and drive.get("driveMounted") is True and cache.get("resolvedRevision") == DEFAULT_WEB_MODEL_REVISION
                        and type(cache.get("reusedFiles")) is int and cache["reusedFiles"] == LTX_WEIGHT_FILE_COUNT
                        and type(cache.get("downloadedFiles")) is int and cache["downloadedFiles"] == 0)
        warm = [item for item in usage if item.get("cacheSource") == "warm_memory" and item.get("colab", {}).get("warmReuse") is True]
        released = [item for item in usage if item.get("colab", {}).get("runtimeReleased") is True]
        estimate = [item["estimatedExternalAmount"] for item in usage if "estimatedExternalAmount" in item]
        observed = [item["observedBalanceDelta"] for item in usage if "observedBalanceDelta" in item]
        result: dict[str, Any] = {
            "case": case, "run_state": run["state"], "measurements_eligible": measured,
            "playable_ms": timing, "shots": usage, "confirmed_releases": len(released),
            **({"estimated_stage_cu": round(sum(estimate), 4)} if usage and len(estimate) == len(usage) else {}),
            **({"observed_account_balance_deltas_cu": observed} if observed else {}),
        }
        if measured and len(released) == 1:
            if case == "persistent-first" and "firstPlayableMs" in timing:
                result["target_met"] = timing["firstPlayableMs"] <= 300_000
            if (case == "warm-three" and len(usage) == 3 and usage[1:] == warm
                    and all(item["colab"].get("batchSize") == 3 for item in usage)
                    and len({item["accelerator"] for item in usage}) == 1 and "allShotsPlayableMs" in timing):
                result["target_met"] = timing.get("finalOutputPlayableMs", timing["allShotsPlayableMs"]) <= 540_000
        results.append(result)
    return {
        "provider_calls": 0,
        "evidence_source": args.evidence,
        "targets_ms": {"persistent_first_playable": 300_000, "warm_three_complete": 540_000},
        "required_controls": ["same first-frame bytes and prompts", "720p / 5s / 24fps", "same aspect and audio",
                              "same model and actual GPU for cache comparisons"],
        "stage_labels": {"modelLoadMs": "管线构造", "inferenceMs": "生成（含按需权重加载）"},
        "notes": ["首次空缓存单列，不能用于缓存命中门槛。", "账户余额差不是逐笔耗费；缺失不记 0。",
                  "未提供合格网页证据时留空，不用历史样例、费率或离线测试推断实际速度。"],
        "runs": results,
    }


def add_generation_flags(p: argparse.ArgumentParser) -> None:
    p.add_argument("--preset", choices=["720p", "1080p"], default="720p")
    p.add_argument("--aspect", choices=["16:9", "9:16"], default="16:9")
    p.add_argument("--duration-sec", type=float, default=5.0)
    p.add_argument("--fps", type=float, default=24.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--gpu", choices=["T4", "L4", "G4", "A100", "H100"])
    p.add_argument("--gpu-fallbacks", help="Comma-separated alternatives after an explicitly refused allocation.")
    p.add_argument("--high-mem", action="store_true", default=False)
    p.add_argument("--backend", choices=["ltx-pipelines", "diffusers"], default="ltx-pipelines")
    p.add_argument("--model-revision", default="main", help="Pinned HF branch/tag/40-char commit SHA.")
    p.add_argument("--vae-variant", choices=["conv", "diff"], default="conv")
    p.add_argument("--quantization", choices=["fp8-cast", "fp8-scaled-mm", "none"], default="fp8-cast")
    p.add_argument("--offload", choices=["auto", "cpu", "disk", "none"], default="auto")
    p.add_argument("--enhance-prompt", action="store_true")
    p.add_argument("--mute-audio", action="store_true")
    p.add_argument("--no-exact-crop", action="store_true")
    p.add_argument("--mount-drive", action="store_true")
    p.add_argument(
        "--drive-cache-dir",
        default=DEFAULT_DRIVE_CACHE_ROOT,
    )
    p.add_argument("--hf-token", help="HuggingFace Read token (prefer --hf-token-stdin for server calls).")
    p.add_argument("--hf-token-stdin", action="store_true", help="Read HF token from stdin (avoids argv exposure).")
    p.add_argument("--out-dir", help="Local directory for retrieved MP4.")


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--state-dir", help="Override task ledger directory.")
    common.add_argument("--colab-bin", help="Override `colab` executable.")
    common.add_argument("--colab-auth", choices=["oauth2", "adc"], help="Colab CLI auth strategy.")
    common.add_argument("--colab-config", help="Isolated sessions.json path.")
    common.add_argument("--frame-url", help="Frame server URL.")

    parser = argparse.ArgumentParser(description="Colab LTX-2.5 Distilled executor & CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    # Web Native Port Subcommands
    pre_p = sub.add_parser("preflight", parents=[common], help="Zero-CU Colab readiness check")
    pre_p.add_argument("--mount-drive", action="store_true")
    pre_p.add_argument("--hf-token")
    pre_p.add_argument("--hf-token-stdin", action="store_true")

    sub_p = sub.add_parser("submit", parents=[common], help="Submit non-blocking Colab LTX attempt")
    sub_p.add_argument("--attempt-id", required=True)
    sub_p.add_argument("--request-identity")
    sub_p.add_argument("--run-id")
    sub_p.add_argument("--batch-id", help="Optional batch identifier for multi-shot warm reuse.")
    sub_p.add_argument("--batch-total-shots", type=int, default=1)
    sub_p.add_argument("--shot-seq", type=int, default=1)
    sub_p.add_argument("--first-frame", required=True)
    sub_p.add_argument("--prompt", required=True)
    sub_p.add_argument("--replay-sample-mp4", help="Test-only zero-quota sample MP4 injection.")
    sub_p.add_argument("--mock-remote-mp4", help="Test-only remote worker mock MP4 path.")
    add_generation_flags(sub_p)
    sub_p.add_argument("--legacy-drive-cache-path", action="store_true", help=argparse.SUPPRESS)
    sub_p.add_argument("--no-high-mem", dest="high_mem", action="store_false", help=argparse.SUPPRESS)
    sub_p.set_defaults(model_revision=DEFAULT_WEB_MODEL_REVISION, high_mem=True)

    qry_p = sub.add_parser("query", parents=[common], help="Query in-flight Colab LTX attempt")
    qry_p.add_argument("--attempt-id", required=True)
    qry_p.add_argument("--request-identity")
    qry_p.add_argument("--provider-task-id")
    qry_p.add_argument("--out-dir")
    qry_p.add_argument(
        "--release-policy",
        choices=["auto", "keep_batch_warm", "release_now"],
        default="auto",
    )

    can_p = sub.add_parser("cancel", parents=[common], help="Cancel and release owned Colab GPU")
    can_p.add_argument("--attempt-id", required=True)
    can_p.add_argument("--request-identity")
    can_p.add_argument("--provider-task-id")

    rel_p = sub.add_parser("release-batch", parents=[common], help="Release owned warm batch session")
    rel_p.add_argument("--batch-id", required=True)
    rel_p.add_argument("--attempt-id")
    release_p = sub.add_parser("release-attempt", parents=[common], help="Release an owned single-shot runtime")
    release_p.add_argument("--attempt-id", required=True)
    release_p.set_defaults(batch_id=None)

    # Developer CLI Subcommands
    run_p = sub.add_parser("run", parents=[common], help="Generate ~5s LTX-2.5 clip synchronously")
    run_p.add_argument("--first-frame", help="Local path to first-frame image.")
    run_p.add_argument("--frame-blob-id", help="Fetch first-frame blob from Frame.")
    run_p.add_argument("--prompt", required=True)
    add_generation_flags(run_p)
    run_p.set_defaults(gpu_fallbacks="L4,T4,A100")
    run_p.add_argument("--idle-timeout-sec", type=float, default=180.0)
    run_p.add_argument("--wall-timeout-sec", type=float, default=2400.0)
    run_p.add_argument("--keep-on-timeout", action="store_true")
    run_p.add_argument("--conversation-id")
    run_p.add_argument("--auto-create-conversation")
    run_p.add_argument("--task-id")
    run_p.add_argument("--force-new", action="store_true")

    rec_p = sub.add_parser("recover", parents=[common], help="Recover timed-out CLI task")
    rec_p.add_argument("--task-id", required=True)
    rec_p.add_argument("--conversation-id")
    rec_p.add_argument("--keep-alive", action="store_true")

    clean_p = sub.add_parser("cleanup", parents=[common], help="Explicit CLI stop of locally tracked sessions")
    clean_p.add_argument("--session", help="Specific locally tracked session name.")
    clean_p.add_argument("--all", action="store_true", help="Stop all locally tracked sessions.")

    plan_p = sub.add_parser("plan-cu", parents=[common], help="Calculate monthly CU capacity plan")
    plan_p.add_argument("--monthly-cu", type=float, default=2000.0)
    plan_p.add_argument("--reserve-ratio", type=float, default=0.10)
    plan_p.add_argument("--batch-shots", type=int, default=8)
    plan_p.add_argument("--query-live", action="store_true")

    bench_p = sub.add_parser("benchmark-compare", help="Compare saved Frame Run evidence offline")
    bench_p.add_argument("--run-json", action="append", default=[], metavar="CASE=FILE")
    bench_p.add_argument("--evidence", choices=["offline", "frame-web"], default="offline")
    return parser


@contextmanager
def web_lifecycle_lock(args: argparse.Namespace) -> Iterator[None]:
    state_root = pathlib.Path(args.state_dir).expanduser().resolve() if args.state_dir else DEFAULT_STATE_DIR
    lock_dir = state_root / "web-locks"
    lock_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    if args.command == "release-batch" or (args.command == "submit" and args.batch_id):
        scope = f"batch:{args.batch_id}"
    else:
        scope = f"attempt:{args.attempt_id}"
        if args.command != "submit" and (state_root / "tasks.db").is_file():
            task = TaskLedger(state_root / "tasks.db").get(args.attempt_id)
            if task is not None and task["external_meta"].get("batch_id"):
                scope = f"batch:{task['external_meta']['batch_id']}"
    lock_name = make_idempotency_key("lock", {"scope": scope}).split(":", 1)[1]
    # Colab CLI 自己锁 sessions.json；这里序列化同镜/同批的提交与清理，不串行其他 run。
    with (lock_dir / lock_name).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        dispatch = {
            "preflight": cmd_preflight,
            "submit": cmd_submit,
            "query": cmd_query,
            "cancel": cmd_cancel,
            "release-batch": cmd_release_batch,
            "release-attempt": cmd_release_batch,
            "run": cmd_run,
            "recover": cmd_recover,
            "cleanup": cmd_cleanup,
            "plan-cu": cmd_plan_cu,
            "benchmark-compare": cmd_benchmark_compare,
        }
        if args.command in ("submit", "query", "cancel", "release-batch", "release-attempt"):
            with web_lifecycle_lock(args):
                result = dispatch[args.command](args)
        else:
            result = dispatch[args.command](args)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
